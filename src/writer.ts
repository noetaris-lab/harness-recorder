import type { GapRecord, RecorderErrorInfo, TraceRecord, TraceStore } from './types.js'

/** Records missing at one point of a session's queue. */
interface GapMarker {
  readonly gap: true
  bufferFull: number
  storeError: number
}

type Entry = TraceRecord | GapMarker

const isMarker = (entry: Entry | undefined): entry is GapMarker => entry !== undefined && 'gap' in entry

interface Session {
  readonly agentId: string
  readonly sessionId: string
  queue: Entry[]
  inFlight: boolean
  scheduled: boolean
  /** Appends started / settled so far; batch `n` is the n-th append. */
  started: number
  settled: number
  /** `flush()` calls waiting until batch `target` has settled; `extended` once moved to a gap's batch. */
  waiters: { target: number; extended: boolean; resolve: () => void }[]
}

export interface Writer {
  push(record: TraceRecord): void
  flush(): Promise<void>
}

/**
 * Hands records to `store` without ever making the caller wait: one append in flight per session,
 * taking everything queued for it; at most `maxBuffered` records held (queued or in flight) over all
 * sessions. A record that does not fit, and a batch the store fails, leave a gap marker where the
 * hole is, written as a {@link GapRecord}. No retries.
 */
export function createWriter(
  store: TraceStore,
  maxBuffered: number,
  report: (error: unknown, info: RecorderErrorInfo) => void,
): Writer {
  const sessions = new Map<string, Map<string, Session>>()
  let buffered = 0

  function sessionOf(agentId: string, sessionId: string): Session {
    let agent = sessions.get(agentId)
    if (agent === undefined) {
      agent = new Map()
      sessions.set(agentId, agent)
    }
    let session = agent.get(sessionId)
    if (session === undefined) {
      session = { agentId, sessionId, queue: [], inFlight: false, scheduled: false, started: 0, settled: 0, waiters: [] }
      agent.set(sessionId, session)
    }
    return session
  }

  function forget(session: Session): void {
    if (session.queue.length > 0 || session.inFlight || session.scheduled || session.waiters.length > 0) return
    const agent = sessions.get(session.agentId)
    agent?.delete(session.sessionId)
    if (agent?.size === 0) sessions.delete(session.agentId)
  }

  function wake(session: Session): void {
    const done = session.waiters.filter(w => w.target <= session.settled)
    session.waiters = session.waiters.filter(w => w.target > session.settled)
    for (const w of done) w.resolve()
  }

  function schedule(session: Session): void {
    if (session.inFlight || session.scheduled || session.queue.length === 0) return
    session.scheduled = true
    queueMicrotask(() => {
      session.scheduled = false
      drain(session)
    })
  }

  function toRecord(session: Session, entry: Entry): TraceRecord {
    if (!isMarker(entry)) return entry
    const gap: GapRecord = {
      kind: 'gap',
      agentId: session.agentId,
      sessionId: session.sessionId,
      at: Date.now(),
      dropped: { bufferFull: entry.bufferFull, storeError: entry.storeError },
    }
    return gap
  }

  function drain(session: Session): void {
    if (session.inFlight || session.queue.length === 0) {
      forget(session)
      return
    }
    const batch = session.queue
    session.queue = []
    session.inFlight = true
    session.started++
    const recordCount = batch.filter(e => !isMarker(e)).length

    let written: Promise<void>
    try {
      written = Promise.resolve(store.append(session.agentId, session.sessionId, batch.map(e => toRecord(session, e))))
    } catch (err) {
      written = Promise.reject(err)
    }

    void written.then(
      () => settle(session, batch, recordCount, false),
      (err: unknown) => {
        report(err, { kind: 'store', sessionId: session.sessionId })
        settle(session, batch, recordCount, true)
      },
    )
  }

  function settle(session: Session, batch: Entry[], recordCount: number, failed: boolean): void {
    session.inFlight = false
    session.settled++
    buffered -= recordCount
    if (failed) {
      // The lost batch is older than everything queued since, so its hole goes first.
      let bufferFull = 0
      let storeError = recordCount
      for (const e of batch) if (isMarker(e)) { bufferFull += e.bufferFull; storeError += e.storeError }
      const head = session.queue[0]
      if (isMarker(head)) {
        head.bufferFull += bufferFull
        head.storeError += storeError
      } else {
        session.queue.unshift({ gap: true, bufferFull, storeError })
      }
    }
    // A failed batch of gaps alone is not retried by itself: the next record or a waiting flush() sends it.
    const onlyGapsLeft = session.queue.every(isMarker)
    const flushWaiting = session.waiters.some(w => w.target > session.settled)
    if (!(failed && recordCount === 0 && onlyGapsLeft) || flushWaiting) {
      schedule(session)
      // A flush waiting for a lost batch of records also waits, once, for the batch carrying its gap.
      if (failed && recordCount > 0) {
        for (const w of session.waiters) if (w.target === session.settled && !w.extended) { w.target++; w.extended = true }
      }
    }
    wake(session)
    forget(session)
  }

  return {
    push(record) {
      const session = sessionOf(record.agentId, record.sessionId)
      if (buffered >= maxBuffered) {
        // The dropped record is newer than everything queued, so its hole goes last.
        const tail = session.queue.at(-1)
        if (isMarker(tail)) tail.bufferFull++
        else session.queue.push({ gap: true, bufferFull: 1, storeError: 0 })
      } else {
        session.queue.push(record)
        buffered++
      }
      schedule(session)
    },

    flush() {
      const pending: Promise<void>[] = []
      for (const agent of sessions.values()) {
        for (const session of agent.values()) {
          if (session.queue.length === 0 && !session.inFlight && !session.scheduled) continue
          schedule(session)
          // What is queued now goes out in the batch after the one in flight, if any.
          const target = session.started + (session.queue.length > 0 ? 1 : 0)
          if (target <= session.settled) continue
          pending.push(new Promise<void>(resolve => { session.waiters.push({ target, extended: false, resolve }) }))
        }
      }
      return Promise.all(pending).then(() => {})
    },
  }
}
