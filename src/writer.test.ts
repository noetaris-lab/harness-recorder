import { describe, it, expect, vi, afterEach } from 'vitest'
import { createAgent, createHarness, type RunContext, type StepSettledEvent } from '@noetaris/harness'
import { createRecorder, type GapRecord, type Recorder, type TraceRecord, type TraceStore } from './index.js'

// -----------------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------------

interface Call {
  readonly sessionId: string
  readonly records: TraceRecord[]
  settled: boolean
  resolve(): void
  reject(error: unknown): void
}

/**
 * A TraceStore whose appends the test settles by hand (`mode: 'hold'`), or settles at once
 * (`'ok'`, `'reject'`, `'throw'` — the last throws synchronously). Every call is logged; `written`
 * holds the records of the calls that succeeded, per session, in order.
 */
function fakeStore(mode: 'hold' | 'ok' | 'reject' | 'throw' = 'hold') {
  const calls: Call[] = []
  const written = new Map<string, TraceRecord[]>()
  let inFlight = 0
  let maxInFlight = 0
  const store: TraceStore & {
    calls: Call[]
    mode: typeof mode
    maxInFlight: () => number
    written: (sessionId?: string) => TraceRecord[]
  } = {
    calls,
    mode,
    maxInFlight: () => maxInFlight,
    written: (sessionId = 's') => written.get(sessionId) ?? [],
    append(_agentId, sessionId, records) {
      if (store.mode === 'throw') throw new Error('store threw')
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      return new Promise<void>((resolve, reject) => {
        const call: Call = {
          sessionId,
          records: [...records],
          settled: false,
          resolve: () => {
            call.settled = true
            inFlight--
            written.set(sessionId, [...(written.get(sessionId) ?? []), ...records])
            resolve()
          },
          reject: (error) => { call.settled = true; inFlight--; reject(error) },
        }
        calls.push(call)
        if (store.mode === 'ok') call.resolve()
        if (store.mode === 'reject') call.reject(new Error('store rejected'))
      })
    },
    load: async (_agentId, sessionId) => written.get(sessionId) ?? [],
  }
  return store
}

const runCtx = (sessionId = 's', runId = 'r'): RunContext => ({ agentId: 'ag', sessionId, runId })
const stepCtx = (stepName: string, sessionId = 's') => ({ agentId: 'ag', sessionId, runId: 'r', stepName })
const settledOk: StepSettledEvent = { outcome: 'ok', durationMs: 1, next: { kind: 'end' } }

/** One run-start record for `sessionId`. */
const start = (rec: Recorder, sessionId = 's'): void => { rec.onRunStart!(runCtx(sessionId)) }
/** One step record named `name`. */
const settle = (rec: Recorder, name: string, sessionId = 's'): void => { rec.onStepSettled!(stepCtx(name, sessionId), settledOk) }

const tick = async (turns = 3): Promise<void> => { for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve)) }

/** A short label per record: `start`, the step name, or `gap:<bufferFull>/<storeError>`. */
const labels = (records: readonly TraceRecord[]): string[] => records.map(r =>
  r.kind === 'run-start' ? 'start'
  : r.kind === 'step' ? r.step
  : r.kind === 'gap' ? `gap:${(r as GapRecord).dropped.bufferFull}/${(r as GapRecord).dropped.storeError}` // as: narrowed by kind
  : r.kind)

const quiet = () => vi.fn()

function linear() {
  return createHarness<Record<string, never>>()({}).loop((l: any) => { // any: loop builder inferred per harness
    l.start()
      .step('a', { run: async () => ({ n: 1 }) })
      .step('b', { run: async () => ({}), route: () => 'done' })
      .on('done').end()
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

// -----------------------------------------------------------------------
// The run is never affected
// -----------------------------------------------------------------------

describe('writer — store faults never reach the run', () => {
  it('a run ends normally while every append hangs, and the hooks return at once', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store, { level: 'record' })
    const expected = await createAgent('ag', linear(), {}).run({}, {})

    // act
    const outcome = await createAgent('ag', linear(), {}, { observer: rec }).run({}, { sessionId: 's' })

    // assert
    expect(outcome).toEqual(expected)
    expect(rec.onStepSettled!(stepCtx('x'), settledOk)).toBeUndefined()
    expect(store.calls.length).toBeGreaterThan(0)
  })

  it.each([['throws synchronously', 'throw'], ['rejects', 'reject']] as const)('a run ends normally when append %s, and each failure is reported', async (_label, mode) => {
    // arrange
    const store = fakeStore(mode)
    const onError = vi.fn()
    const rec = createRecorder(store, { onError })
    const expected = await createAgent('ag', linear(), {}).run({}, {})

    // act
    const outcome = await createAgent('ag', linear(), {}, { observer: rec }).run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    expect(outcome).toEqual(expected)
    expect(onError).toHaveBeenCalled()
    for (const [, info] of onError.mock.calls) expect(info).toEqual({ kind: 'store', sessionId: 's' })
  })
})

// -----------------------------------------------------------------------
// Batching and order
// -----------------------------------------------------------------------

describe('writer — one append in flight per session', () => {
  it('sends the records queued during an append as the next batch, in order', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store)
    start(rec)
    await tick()

    // act
    settle(rec, 's1')
    settle(rec, 's2')
    settle(rec, 's3')
    await tick()
    const callsWhileHeld = store.calls.length
    store.calls[0]!.resolve()
    await tick()

    // assert
    expect(callsWhileHeld).toBe(1)
    expect(labels(store.calls[0]!.records)).toEqual(['start'])
    expect(labels(store.calls[1]!.records)).toEqual(['s1', 's2', 's3'])
    expect(store.maxInFlight()).toBe(1)
  })

  it('writes another session while one session\'s append is held', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store)
    start(rec, 'A')
    await tick()

    // act
    start(rec, 'B')
    await tick()

    // assert
    expect(store.calls.map(c => c.sessionId)).toEqual(['A', 'B'])
    expect(store.calls[0]!.settled).toBe(false)
  })
})

// -----------------------------------------------------------------------
// Bound and gaps
// -----------------------------------------------------------------------

describe('writer — bound and gaps', () => {
  it('counts records of every session against one bound', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store, { maxBuffered: 2 })
    start(rec, 'A')
    start(rec, 'B')
    await tick()

    // act
    settle(rec, 's1', 'A')
    for (const call of store.calls) call.resolve()
    await tick()

    // assert
    const next = store.calls.filter(c => c.sessionId === 'A')[1]!
    expect(labels(next.records)).toEqual(['gap:1/0'])
  })

  it('puts a buffer-full gap after the records queued before the drop', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store, { maxBuffered: 2 })
    start(rec)
    await tick()
    settle(rec, 's1')

    // act
    settle(rec, 's2')
    settle(rec, 's3')
    store.calls[0]!.resolve()
    await tick()
    store.calls[1]!.resolve()
    await tick()
    settle(rec, 's4')
    await tick()
    store.calls[2]!.resolve()
    await tick()

    // assert
    expect(labels(store.calls[1]!.records)).toEqual(['s1', 'gap:2/0'])
    expect(labels(store.written())).toEqual(['start', 's1', 'gap:2/0', 's4'])
  })

  it('puts a store-error gap before the records queued while the lost batch was in flight', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store, { onError: quiet() })
    start(rec)
    settle(rec, 's1')
    await tick()
    settle(rec, 's2')

    // act
    store.calls[0]!.reject(new Error('lost'))
    await tick()

    // assert
    expect(labels(store.calls[0]!.records)).toEqual(['start', 's1'])
    expect(labels(store.calls[1]!.records)).toEqual(['gap:0/2', 's2'])
  })

  it('carries the counts of a gap that was in a lost batch into the new gap', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store, { maxBuffered: 2, onError: quiet() })
    start(rec)
    await tick()
    settle(rec, 's1')
    settle(rec, 's2')
    settle(rec, 's3')
    store.calls[0]!.resolve()
    await tick()

    // act
    store.calls[1]!.reject(new Error('lost'))
    await tick()

    // assert
    expect(labels(store.calls[1]!.records)).toEqual(['s1', 'gap:2/0'])
    expect(labels(store.calls[2]!.records)).toEqual(['gap:2/1'])
  })

  it('adds a store error to a buffer-full gap already at the head of the queue', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store, { maxBuffered: 1, onError: quiet() })
    start(rec)
    await tick()
    settle(rec, 's1')
    settle(rec, 's2')

    // act
    store.calls[0]!.reject(new Error('lost'))
    await tick()

    // assert
    expect(store.calls).toHaveLength(2)
    expect(labels(store.calls[1]!.records)).toEqual(['gap:2/1'])
  })

  it('writes a gap for a hole at the end of the session', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store, { onError: quiet() })
    start(rec)
    await tick()

    // act
    store.calls[0]!.reject(new Error('lost'))
    store.mode = 'ok'
    await rec.flush()

    // assert
    expect(labels(store.written())).toEqual(['gap:0/1'])
  })

  it('does not retry against a dead store, and keeps the gap for the next record', async () => {
    // arrange
    const store = fakeStore('reject')
    const rec = createRecorder(store, { onError: quiet() })
    start(rec)
    await rec.flush()
    await tick(10)
    const callsWhileDead = store.calls.map(c => labels(c.records))

    // act
    store.mode = 'ok'
    settle(rec, 's1')
    await rec.flush()

    // assert
    expect(callsWhileDead).toEqual([['start'], ['gap:0/1']])
    expect(labels(store.written())).toEqual(['gap:0/1', 's1'])
  })

  it('writes the kept gap on flush() alone once the store recovers', async () => {
    // arrange
    const store = fakeStore('reject')
    const rec = createRecorder(store, { onError: quiet() })
    start(rec)
    await rec.flush()
    await tick(10)

    // act
    store.mode = 'ok'
    await rec.flush()

    // assert
    expect(store.calls).toHaveLength(3)
    expect(labels(store.written())).toEqual(['gap:0/1'])
  })

  it('merges drops in a row into one gap, even while the buffer is full', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store, { maxBuffered: 1 })
    start(rec)
    await tick()

    // act
    for (let i = 1; i <= 5; i++) settle(rec, `s${i}`)
    store.calls[0]!.resolve()
    await tick()

    // assert
    expect(labels(store.calls[1]!.records)).toEqual(['gap:5/0'])
  })
})

// -----------------------------------------------------------------------
// flush() and error reporting
// -----------------------------------------------------------------------

describe('writer — flush()', () => {
  it('resolves at once when nothing is buffered', async () => {
    const rec = createRecorder(fakeStore('hold'))
    await expect(rec.flush()).resolves.toBeUndefined()
  })

  it('waits for the records in flight and queued', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store)
    start(rec)
    await tick()
    settle(rec, 's1')
    let flushed = false

    // act
    void rec.flush().then(() => { flushed = true })
    await tick()
    const beforeRelease = flushed
    store.calls[0]!.resolve()
    await tick()
    const afterFirst = flushed
    store.calls[1]!.resolve()
    await tick()

    // assert
    expect(beforeRelease).toBe(false)
    expect(afterFirst).toBe(false)
    expect(flushed).toBe(true)
  })

  it('does not wait for sessions or records that arrive after the call', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store)
    start(rec, 'A')
    await tick()
    let flushed = false

    // act
    void rec.flush().then(() => { flushed = true })
    start(rec, 'B')
    settle(rec, 's1', 'A')
    await tick()
    store.calls[0]!.resolve()
    await tick()

    // assert
    expect(store.calls.filter(c => !c.settled).map(c => c.sessionId).sort()).toEqual(['A', 'B'])
    expect(flushed).toBe(true)
  })

  it('resolves when a batch of gaps in flight fails while another gap is queued', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store, { maxBuffered: 1, onError: quiet() })
    start(rec, 'A')
    await tick()
    settle(rec, 'x1', 'X')
    await tick()
    settle(rec, 'x2', 'X')
    store.mode = 'reject'

    // act
    const flushed = rec.flush()
    store.calls[1]!.reject(new Error('lost'))
    store.calls[0]!.resolve()

    // assert
    await expect(flushed).resolves.toBeUndefined()
    expect(labels(store.calls[1]!.records)).toEqual(['gap:1/0'])
  })

  it('waits for at most one more batch when the store keeps failing while records keep coming', async () => {
    // arrange
    const store = fakeStore('hold')
    const rec = createRecorder(store, { onError: quiet() })
    start(rec)
    await tick()
    let flushed = false
    void rec.flush().then(() => { flushed = true })

    // act
    settle(rec, 's1')
    store.calls[0]!.reject(new Error('lost'))
    await tick()
    settle(rec, 's2')
    store.calls[1]!.reject(new Error('lost'))
    await tick()

    // assert
    expect(labels(store.calls[1]!.records)).toEqual(['gap:0/1', 's1'])
    expect(store.calls).toHaveLength(3)
    expect(store.calls[2]!.settled).toBe(false)
    expect(flushed).toBe(true)
  })

  it('resolves, not rejects, when the store fails', async () => {
    const store = fakeStore('reject')
    const rec = createRecorder(store, { onError: quiet() })
    start(rec)
    await expect(rec.flush()).resolves.toBeUndefined()
  })
})

describe('writer — error reporting', () => {
  it('keeps recording when onError throws', async () => {
    // arrange
    const store = fakeStore('reject')
    const rec = createRecorder(store, { onError: () => { throw new Error('sink failed') } })
    start(rec)
    await rec.flush()

    // act
    store.mode = 'ok'
    settle(rec, 's1')
    await rec.flush()

    // assert
    expect(labels(store.written())).toContain('s1')
  })

  it('reports a store failure on console.warn when no onError is given', async () => {
    // arrange
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rec = createRecorder(fakeStore('reject'))

    // act
    start(rec)
    await rec.flush()

    // assert
    expect(warn).toHaveBeenCalled()
  })
})
