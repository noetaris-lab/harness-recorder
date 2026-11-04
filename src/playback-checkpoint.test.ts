import { describe, it, expect } from 'vitest'
import { createAgent, createHarness, field, type Lease, type SessionStore, type StoredRun } from '@noetaris/harness'
import { InMemorySessionStore } from '@noetaris/harness-store'
import { createRecorder, InMemoryTraceStore, loadPlayback, type Playback, type TraceRecord } from './index.js'

// -----------------------------------------------------------------------
// Real agents, one recorder per instance, as separate processes would have
// -----------------------------------------------------------------------

type State = Record<string, unknown>
type Interrupt = (prompt: unknown, id?: string) => Promise<unknown>
type Build = (store: SessionStore) => any // any: the harness type differs per fixture

const schema = { log: field<string[]>({ reduce: (a, b) => [...(a ?? []), ...b] }) }
const harness = (store: SessionStore) => createHarness<Record<string, never>>()(schema).store({ session: store })

/** A promise that never settles: the step or save awaiting it is a process that died. */
const NEVER = new Promise<never>(() => {})

interface StepsOptions {
  /** This step never settles; `entered` fires when it is reached. */
  readonly hang?: 'b' | 'c'
  readonly entered?: () => void
  readonly inB?: () => void
}

/** a → b → c: `log` grows by reducer, `n` is overwritten. */
function steps(store: SessionStore, opts: StepsOptions = {}) {
  const enter = async (name: 'b' | 'c'): Promise<void> => {
    if (opts.hang !== name) return
    opts.entered?.()
    await NEVER
  }
  return harness(store).loop((l: any) => { // any: loop builder inferred per harness
    l.start()
      .step('a', { run: async () => ({ log: ['a'], n: 1 }) })
      .step('b', { run: async () => { await enter('b'); opts.inB?.(); return { log: ['b'], n: 2 } } })
      .step('c', { run: async () => { await enter('c'); return { log: ['c'], n: 3 } }, route: () => 'done' })
      .on('done').end()
  })
}

/** a → fan [x: x1 → x2, y: y1] → c. Branches write their own keys. */
function forked(store: SessionStore, opts: { hang?: boolean; entered?: () => void } = {}) {
  return harness(store).loop((l: any) => { // any: loop builder inferred per harness
    l.start()
      .step('a', { run: async () => ({ log: ['a'] }) })
      .fork('fan')
      .branch('x', (b: any) => b.start() // any: branch builder
        .step('x1', { run: async () => ({ x: 1 }) })
        .step('x2', { run: async () => { if (opts.hang === true) { opts.entered?.(); await NEVER } return { x: 2 } }, route: () => 'done' })
        .on('done').end())
      .branch('y', (b: any) => b.start().step('y1', { run: async () => ({ y: 1 }), route: () => 'done' }).on('done').end()) // any: branch builder
      .step('c', { run: async () => ({ log: ['c'] }), route: () => 'done' })
      .on('done').end()
  })
}

/** a → q (asks q1) → d → q2 (asks q2) → e. */
function asking(store: SessionStore) {
  const ask = (id: string) => async (_s: State, ctx: { interrupt: Interrupt }) => ({ log: [`${id}:${String(await ctx.interrupt('?', id))}`] })
  return harness(store).loop((l: any) => { // any: loop builder inferred per harness
    l.start()
      .step('a', { run: async () => ({ log: ['a'] }) })
      .step('q', { run: ask('q1') })
      .step('d', { run: async () => ({ log: ['d'] }) })
      .step('q2', { run: ask('q2') })
      .step('e', { run: async () => ({ log: ['e'] }), route: () => 'done' })
      .on('done').end()
  })
}

/** p → fan [x: x1, y: y1 (asks qy)] → m. */
function askingInFork(store: SessionStore) {
  return harness(store).loop((l: any) => { // any: loop builder inferred per harness
    l.start()
      .step('p', { run: async () => ({ log: ['p'] }) })
      .fork('fan')
      .branch('x', (b: any) => b.start().step('x1', { run: async () => ({ x: 1 }), route: () => 'done' }).on('done').end()) // any: branch builder
      .branch('y', (b: any) => b.start() // any: branch builder
        .step('y1', { run: async (_s: State, ctx: { interrupt: Interrupt }) => ({ y: await ctx.interrupt('?', 'qy') }), route: () => 'done' })
        .on('done').end())
      .step('m', { run: async () => ({ log: ['m'] }), route: () => 'done' })
      .on('done').end()
  })
}

function session() {
  const sessions = new InMemorySessionStore()
  const traces = new InMemoryTraceStore()
  const recorders: ReturnType<typeof createRecorder>[] = []
  return {
    sessions,
    traces,
    instance(build: Build, store: SessionStore = sessions) {
      const recorder = createRecorder(traces, { level: 'record' })
      recorders.push(recorder)
      return createAgent('ag', build(store), {}, { observer: recorder, checkpoint: 'step' })
    },
    async play(): Promise<Playback> {
      await Promise.all(recorders.map(r => r.flush()))
      return loadPlayback({ traceStore: traces, sessionStore: sessions, agentId: 'ag', sessionId: 's', schema })
    },
  }
}

/** Starts a run that dies inside `step`; resolves with its id once that step is reached. */
async function crashAt(s: ReturnType<typeof session>, step: 'b' | 'c'): Promise<string> {
  let runId = ''
  await new Promise<void>(entered => {
    runId = s.instance(store => steps(store, { hang: step, entered })).run({}, { sessionId: 's' }).runId
  })
  return runId
}

/** The in-memory store with `save` replaced; rows it lets through are written. */
function withSave(inner: InMemorySessionStore, save: (row: StoredRun, write: () => Promise<void>) => Promise<void>): SessionStore {
  return {
    load: (agentId, sessionId) => inner.load(agentId, sessionId),
    save: (agentId, sessionId, row) => save(row, () => inner.save(agentId, sessionId, row)),
  }
}

/** A save whose row matches `when` throws an error named `name`, and writes nothing. */
function failing(inner: InMemorySessionStore, when: (row: StoredRun) => boolean, name: string): SessionStore {
  return withSave(inner, async (row, write) => {
    if (!when(row)) return write()
    const error = new Error(name)
    error.name = name
    throw error
  })
}

const known = (values: State) => ({ known: true, values })

// -----------------------------------------------------------------------
// Hand-built sources
// -----------------------------------------------------------------------

const base = { agentId: 'ag', sessionId: 's' }
let clock = 1_000

const runStart = (runId: string, extra: Record<string, unknown> = {}): TraceRecord =>
  ({ ...base, at: clock++, kind: 'run-start', runId, level: 'record', ...extra }) as TraceRecord // as: test builder; extra holds valid optional fields
const step = (runId: string, seq: number, name: string, update: Record<string, unknown>): TraceRecord =>
  ({ ...base, at: clock++, kind: 'step', runId, seq, step: name, outcome: 'ok', durationMs: 1, next: { kind: 'end' }, update }) as TraceRecord // as: test builder
const runEnd = (runId: string, signal = 'done'): TraceRecord => ({ ...base, at: clock++, kind: 'run-end', runId, signal, durationMs: 1 })

function row(runId: string, version: number, initialState: State, finalState: State, extra: Partial<StoredRun> = {}): StoredRun {
  const t = new Date(clock++).toISOString()
  return { ...base, runId, version, startedAt: t, settledAt: t, phase: 'completed', initialState, finalState, ...extra }
}
const checkpointRow = (runId: string, version: number, initialState: State, finalState: State, next: string): StoredRun =>
  row(runId, version, initialState, finalState, { phase: 'running', step: next })

async function play(records: TraceRecord[], rows: StoredRun[]): Promise<Playback> {
  return loadPlayback({
    traceStore: { append: async () => {}, load: async () => records },
    sessionStore: { load: async () => rows.at(-1) ?? null, save: async () => {}, loadHistory: async () => rows },
    agentId: 'ag',
    sessionId: 's',
  })
}

// -----------------------------------------------------------------------
// Crashed and continued
// -----------------------------------------------------------------------

describe('loadPlayback — a run that crashed and was continued', () => {
  it('shows the crashed run at its last checkpoint and the next run from there', async () => {
    // arrange
    const s = session()
    const crashed = await crashAt(s, 'c')
    const continued = s.instance(steps).run({}, { sessionId: 's' })
    await continued

    // act
    const pb = await s.play()

    // assert
    expect(pb.runs.map(r => r.runId)).toEqual([crashed, continued.runId])
    const [first, second] = pb.runs
    expect(first!.stored).toMatchObject({ phase: 'running', step: 'c', rows: 2, finalState: { log: ['a', 'b'], n: 2 } })
    expect(first!.end).toBeUndefined()
    expect(second!.resumedFrom).toBe(crashed)
    expect(second!.stored).toMatchObject({ phase: 'completed', rows: 1, initialState: { log: ['a', 'b'], n: 2 } })
    expect(second!.end?.signal).toBe('done')
    expect(pb.steps.map(st => [st.step, st.runIndex])).toEqual([['a', 0], ['b', 0], ['c', 1]])
    expect(pb.stateAt(0).after).toEqual(known({ log: ['a'], n: 1 }))
    expect(pb.stateAt(1).before).toEqual(known({ log: ['a'], n: 1 }))
    expect(pb.stateAt(1).after).toEqual(known({ log: ['a', 'b'], n: 2 }))
    expect(pb.stateAt(2).before).toEqual(known({ log: ['a', 'b'], n: 2 }))
    expect(pb.stateAt(2).after).toEqual(known({ log: ['a', 'b', 'c'], n: 3 }))
    expect(pb.warnings).toEqual([])
    const records = await s.traces.load('ag', 's')
    expect(new Set(records.map(r => r.kind))).toEqual(new Set(['run-start', 'step', 'run-end']))
  })

  it('shows a step in both runs when it settled but its checkpoint was never saved, with no link between them', async () => {
    // arrange
    const s = session()
    await new Promise<void>(saving => {
      let saves = 0
      const dying = withSave(s.sessions, async (_row, write) => {
        if (++saves === 2) { saving(); await NEVER }
        return write()
      })
      void s.instance(steps, dying).run({}, { sessionId: 's' })
    })
    await s.instance(steps).run({}, { sessionId: 's' })

    // act
    const pb = await s.play()

    // assert
    expect(pb.runs[0]!.stored).toMatchObject({ phase: 'running', step: 'b', rows: 1 })
    const bs = pb.steps.filter(st => st.step === 'b')
    expect(bs.map(st => st.runIndex)).toEqual([0, 1])
    expect(bs[1]!.attemptOf).toBeUndefined()
    expect(pb.stateAt(bs[1]!.index).before).toEqual(known({ log: ['a'], n: 1 }))
    expect(pb.warnings).toEqual([])
  })

  it('shows a crash inside a fork: branch steps in their own state, then the whole fork again', async () => {
    // arrange
    const s = session()
    await new Promise<void>(entered => {
      void s.instance(store => forked(store, { hang: true, entered })).run({}, { sessionId: 's' })
    })
    await s.instance(forked).run({}, { sessionId: 's' })

    // act
    const pb = await s.play()

    // assert
    expect(pb.runs[0]!.stored).toMatchObject({ phase: 'running', step: 'fan' })
    const inFirst = pb.steps.filter(st => st.runIndex === 0)
    expect(inFirst.map(st => st.step).sort()).toEqual(['a', 'x1', 'y1'])
    const firstX1 = inFirst.find(st => st.step === 'x1')!
    expect(pb.stateAt(firstX1.index)).toEqual({ scope: ['x'], before: known({ log: ['a'] }), after: known({ log: ['a'], x: 1 }) })
    const again = pb.steps.filter(st => st.runIndex === 1)
    const x1 = again.find(st => st.step === 'x1')!
    expect(x1.attemptOf).toBeUndefined()
    expect(pb.stateAt(x1.index).before).toEqual(known({ log: ['a'] }))
    expect(pb.steps.filter(st => st.step === 'fan').map(st => st.runIndex)).toEqual([1])
    const fan = again.find(st => st.step === 'fan')!
    expect(pb.stateAt(fan.index).before).toEqual(known({ log: ['a'] }))
    expect(pb.stateAt(fan.index).after).toEqual(known({ log: ['a'], x: 2, y: 1 }))
    expect(pb.warnings).toEqual([])
  })

  it('chains the runs through two crashes in a row', async () => {
    // arrange
    const s = session()
    const one = await crashAt(s, 'b')
    const two = await crashAt(s, 'c')
    const three = s.instance(steps).run({}, { sessionId: 's' })
    await three

    // act
    const pb = await s.play()

    // assert
    expect(pb.runs.map(r => r.runId)).toEqual([one, two, three.runId])
    expect(pb.runs.map(r => r.stored?.phase)).toEqual(['running', 'running', 'completed'])
    expect(pb.runs[1]!.resumedFrom).toBe(one)
    expect(pb.runs[2]!.resumedFrom).toBe(two)
    expect(pb.steps.map(st => [st.step, st.runIndex])).toEqual([['a', 0], ['b', 1], ['c', 2]])
    expect(pb.stateAt(1).before).toEqual(known({ log: ['a'], n: 1 }))
    expect(pb.stateAt(2).before).toEqual(known({ log: ['a', 'b'], n: 2 }))
    expect(pb.stateAt(2).after).toEqual(known({ log: ['a', 'b', 'c'], n: 3 }))
    expect(pb.warnings).toEqual([])
  })

  it('starts a run that merged new input from its own row, not from the crashed run', async () => {
    // arrange
    const s = session()
    await crashAt(s, 'c')
    await s.instance(steps).run({ log: ['in'], extra: 1 }, { sessionId: 's' })

    // act
    const pb = await s.play()

    // assert
    expect(pb.runs[1]!.stored!.initialState).toMatchObject({ log: ['a', 'b', 'in'], n: 2, extra: 1 })
    expect(pb.stateAt(2).before).toEqual(known({ log: ['a', 'b', 'in'], n: 2, extra: 1 }))
    expect(pb.stateAt(2).after).toEqual(known({ log: ['a', 'b', 'in', 'c'], n: 3, extra: 1 }))
    expect(pb.warnings).toEqual([])
  })
})

// -----------------------------------------------------------------------
// Interrupts in a run with checkpoints
// -----------------------------------------------------------------------

describe('loadPlayback — interrupts with checkpoints', () => {
  it('finds each answer and links each re-run when the first row of a run is a checkpoint', async () => {
    // arrange
    const s = session()
    const agent = s.instance(asking)
    const first = agent.run({}, { sessionId: 's' })
    await first
    const second = first.resume('yes', 'q1')
    await second
    await second.resume('no', 'q2')

    // act
    const pb = await s.play()

    // assert
    expect(pb.runs.map(r => r.stored?.rows)).toEqual([3, 4, 2])
    expect(pb.runs[0]!.answers).toEqual([{ interruptId: 'q1', response: 'yes' }])
    expect(pb.runs[1]!.answers).toEqual([{ interruptId: 'q2', response: 'no' }])
    expect(pb.runs[2]!.answers).toEqual([])
    const q = pb.steps.filter(st => st.step === 'q')
    expect(q[0]!.answer).toEqual({ response: 'yes' })
    expect(q[1]!.attemptOf).toBe(q[0]!.index)
    const q2 = pb.steps.filter(st => st.step === 'q2')
    expect(q2[0]!.answer).toEqual({ response: 'no' })
    expect(q2[1]!.attemptOf).toBe(q2[0]!.index)
    expect(pb.warnings).toEqual([])
  })

  it('reads the resume cursor from the last row when the first is a checkpoint, for an interrupt in a fork', async () => {
    // arrange
    const s = session()
    const agent = s.instance(askingInFork)
    const first = agent.run({}, { sessionId: 's' })
    await first
    await first.resume('yes', 'qy')

    // act
    const pb = await s.play()

    // assert
    const rows = (await s.sessions.loadHistory('ag', 's')).filter(r => r.runId === first.runId)
    expect(rows[0]).toMatchObject({ phase: 'running', step: 'fan' })
    expect(rows.at(-1)).toMatchObject({ phase: 'paused', step: { kind: 'fork', fork: 'fan' } })
    expect(pb.runs[0]!.answers).toEqual([{ interruptId: 'qy', response: 'yes' }])
    const y1 = pb.steps.filter(st => st.step === 'y1')
    expect(y1[0]!.answer).toEqual({ response: 'yes' })
    expect(y1[1]!.attemptOf).toBe(y1[0]!.index)
    const fan = pb.steps.filter(st => st.step === 'fan')
    expect(fan[1]!.attemptOf).toBe(fan[0]!.index)
    expect(pb.stateAt(fan[1]!.index).after).toEqual(known({ log: ['p'], x: 1, y: 'yes' }))
    expect(pb.warnings).toEqual([])
  })
})

// -----------------------------------------------------------------------
// A last row that is a checkpoint is older than the run's end
// -----------------------------------------------------------------------

describe('loadPlayback — a run that ended after its last saved checkpoint', () => {
  const secondCheckpoint = (r: StoredRun): boolean => r.phase === 'running' && r.version === 1
  const terminal = (r: StoredRun): boolean => r.phase !== 'running'

  it.each([
    { title: 'a conflict on a checkpoint', when: secondCheckpoint, name: 'ConcurrentModificationError', signal: '$error', next: 'b', saved: { log: ['a'], n: 1 }, lastAfter: { log: ['a', 'b'], n: 2 } },
    { title: 'a lost lease on a checkpoint', when: secondCheckpoint, name: 'LeaseLostError', signal: '$error', next: 'b', saved: { log: ['a'], n: 1 }, lastAfter: { log: ['a', 'b'], n: 2 } },
    { title: 'a terminal save that failed', when: terminal, name: 'Error', signal: 'done', next: 'c', saved: { log: ['a', 'b'], n: 2 }, lastAfter: { log: ['a', 'b', 'c'], n: 3 } },
    { title: 'a terminal save that lost the lease', when: terminal, name: 'LeaseLostError', signal: 'done', next: 'c', saved: { log: ['a', 'b'], n: 2 }, lastAfter: { log: ['a', 'b', 'c'], n: 3 } },
  ])('reports no state mismatch after $title', async ({ when, name, signal, next, saved, lastAfter }) => {
    // arrange
    const s = session()
    await s.instance(steps, failing(s.sessions, when, name)).run({}, { sessionId: 's' })

    // act
    const pb = await s.play()

    // assert
    expect(pb.warnings).toEqual([])
    const run = pb.runs[0]!
    expect(run.stored).toMatchObject({ phase: 'running', step: next, finalState: saved })
    expect(run.end?.signal).toBe(signal)
    expect(pb.stateAt(pb.steps.length - 1).after).toEqual(known(lastAfter))
  })

  it('reports no state mismatch after a lease expired locally, through a real claim', async () => {
    // arrange
    const s = session()
    const lease = { agentId: 'ag', sessionId: 's', expiresAt: Number.MAX_SAFE_INTEGER, token: {} }
    const claiming: SessionStore = {
      ...withSave(s.sessions, (_row, write) => write()),
      claim: async () => lease as unknown as Lease, // as: the fixture's token stands in for the store's own
      release: async () => {},
    }

    // act
    const outcome = await s.instance(store => steps(store, { inB: () => { lease.expiresAt = 0 } }), claiming).run({}, { sessionId: 's' })
    const pb = await s.play()

    // assert
    expect((outcome.state['$error'] as Error).name).toBe('LeaseExpiredError') // as: $error holds the thrown error
    expect(pb.warnings).toEqual([])
    const run = pb.runs[0]!
    expect(run.stored).toMatchObject({ phase: 'running', step: 'b', rows: 1, finalState: { log: ['a'], n: 1 } })
    expect(run.end?.signal).toBe('$stopped')
    expect(pb.stateAt(1).after).toEqual(known({ log: ['a', 'b'], n: 2 }))
  })
})

describe('loadPlayback — the state check with earlier checkpoint rows', () => {
  const records = (): TraceRecord[] => [runStart('r1'), step('r1', 0, 'a', { n: 1 }), step('r1', 1, 'b', { n: 2 }), runEnd('r1')]

  it('still reports a mismatch when the last row is completed', async () => {
    const pb = await play(records(), [
      checkpointRow('r1', 0, {}, { n: 1 }, 'b'),
      row('r1', 1, {}, { n: 99 }),
    ])

    expect(pb.warnings).toMatchObject([{ kind: 'final-state-mismatch', runIndex: 0, keys: ['n'] }])
  })

  it('still reports a mismatch when the last row is paused', async () => {
    const pb = await play(records(), [
      checkpointRow('r1', 0, {}, { n: 1 }, 'b'),
      row('r1', 1, {}, { n: 99 }, { phase: 'paused', step: 'c' }),
    ])

    expect(pb.warnings).toMatchObject([{ kind: 'final-state-mismatch', runIndex: 0, keys: ['n'] }])
  })
})

// -----------------------------------------------------------------------
// One source is missing part of the crashed run
// -----------------------------------------------------------------------

describe('loadPlayback — a crashed run with a source missing', () => {
  it('lists a crashed run with rows but no trace, and the next run from its own row', async () => {
    const pb = await play(
      [runStart('r2', { resumedFrom: 'r1' }), step('r2', 0, 'b', { n: 2 }), runEnd('r2')],
      [checkpointRow('r1', 0, {}, { n: 1 }, 'b'), row('r2', 1, { n: 1, seed: 7 }, { n: 2, seed: 7 })],
    )

    expect(pb.runs.map(r => r.runId)).toEqual(['r1', 'r2'])
    expect(pb.runs[0]!.level).toBeUndefined()
    expect(pb.runs[0]!.stored?.phase).toBe('running')
    expect(pb.runs[0]!.steps.from).toBe(pb.runs[0]!.steps.to)
    expect(pb.stateAt(0).before).toEqual(known({ n: 1, seed: 7 }))
    expect(pb.warnings).toEqual([])
  })

  it('keeps no-initial-state for a run that crashed before its first row', async () => {
    const pb = await play(
      [runStart('r1'), step('r1', 0, 'a', { n: 1 }), runStart('r2'), step('r2', 0, 'a', { n: 1 }), runEnd('r2')],
      [row('r2', 0, { seed: 7 }, { seed: 7, n: 1 })],
    )

    expect(pb.runs.map(r => r.runId)).toEqual(['r1', 'r2'])
    expect(pb.runs[0]!.stored).toBeUndefined()
    expect(pb.stateAt(0).before).toEqual({ known: false, reason: 'no-initial-state' })
    expect(pb.stateAt(1).before).toEqual(known({ seed: 7 }))
    expect(pb.warnings).toEqual([])
  })

  it('gives no warning when the crash lost trace records, and starts the next run from its own row', async () => {
    const pb = await play(
      [runStart('r1'), step('r1', 0, 'a', { n: 1 }), runStart('r2', { resumedFrom: 'r1' }), step('r2', 0, 'c', { n: 3 }), runEnd('r2')],
      [checkpointRow('r1', 0, {}, { n: 1 }, 'b'), checkpointRow('r1', 1, {}, { n: 2 }, 'c'), row('r2', 2, { n: 2 }, { n: 3 })],
    )

    expect(pb.runs[0]!.stored).toMatchObject({ phase: 'running', step: 'c', rows: 2 })
    expect(pb.steps.map(st => st.step)).toEqual(['a', 'c'])
    expect(pb.stateAt(1).before).toEqual(known({ n: 2 }))
    expect(pb.warnings).toEqual([])
  })

  it('keeps trace-level states for a trace-level run whose last row is a checkpoint', async () => {
    const pb = await play(
      [runStart('r1', { level: 'trace' }), step('r1', 0, 'a', { n: 1 }), step('r1', 1, 'b', { n: 2 }), runEnd('r1')],
      [checkpointRow('r1', 0, { seed: 7 }, { seed: 7, n: 2 }, 'c')],
    )

    expect(pb.stateAt(0).before).toEqual(known({ seed: 7 }))
    expect(pb.stateAt(0).after).toEqual({ known: false, reason: 'trace-level' })
    expect(pb.stateAt(1).before).toEqual({ known: false, reason: 'trace-level' })
    expect(pb.warnings).toEqual([])
  })
})
