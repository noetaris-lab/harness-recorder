import { describe, it, expect } from 'vitest'
import { createAgent, createHarness, field, type SessionStore, type StoredRun } from '@noetaris/harness'
import { InMemorySessionStore } from '@noetaris/harness-store'
import {
  createRecorder,
  InMemoryTraceStore,
  loadPlayback,
  PlaybackUnsupportedStoreError,
  type Level,
  type Playback,
  type TraceStore,
} from './index.js'

// -----------------------------------------------------------------------
// Oracle: every fixture step logs the state it receives on entry
// -----------------------------------------------------------------------

type State = Record<string, unknown>
type Interrupt = (prompt: unknown, id?: string) => Promise<unknown>
type Ctx = { interrupt: Interrupt; signal?: AbortSignal }
type Run = (s: State, ctx: Ctx) => Promise<State>

interface Entry { readonly step: string; readonly state: State }

/** The state without framework keys, as JSON. */
function domain(state: State): State {
  const out: State = {}
  for (const [k, v] of Object.entries(state)) if (!k.startsWith('$')) out[k] = v
  return JSON.parse(JSON.stringify(out)) as State // as: a JSON copy of a plain object is a plain object
}

/** Wraps `run` so each call first logs the state the step received. */
function probe(log: Entry[], step: string, run: Run): Run {
  return async (s, ctx) => {
    log.push({ step, state: domain(s) })
    return run(s, ctx)
  }
}

const concat = field<string[]>({ reduce: (a, b) => [...(a ?? []), ...b] })
const schema = { log: concat, shared: concat }

const sameScope = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean =>
  (a ?? []).join('/') === (b ?? []).join('/')
const isStrictPrefix = (p: readonly string[] | undefined, of: readonly string[] | undefined): boolean => {
  const pp = p ?? []
  const oo = of ?? []
  return pp.length < oo.length && pp.every((x, i) => x === oo[i])
}

/** The last stored row of each run, by runId. */
async function finals(sessions: SessionStore, agentId: string, sessionId: string): Promise<Map<string, StoredRun>> {
  const rows = await sessions.loadHistory!(agentId, sessionId)
  return new Map(rows.map(r => [r.runId, r]))
}

/**
 * Checks every step of `pb` against what really happened: its `scope`, its `before` (the logged
 * entry state), its `after` (the next step of the same scope, with that step's patches applied,
 * or the run's final state for the last top-level step), and that there are no warnings.
 */
async function expectMatchesReality(pb: Playback, log: Entry[], sessions: SessionStore, agentId = 'ag', sessionId = 's'): Promise<void> {
  const lastRows = await finals(sessions, agentId, sessionId)
  const probed = new Set(log.map(e => e.step))

  // The real `before` of each step: its log entry; for a fork node (never probed), the entry of a
  // branch's first step when that branch started fresh from the fork's state with no patch.
  const real = new Map<number, State>()
  const seen = new Map<string, number>()
  for (const st of pb.steps) {
    if (!probed.has(st.step)) continue
    const n = seen.get(st.step) ?? 0
    seen.set(st.step, n + 1)
    const entry = log.filter(e => e.step === st.step)[n]
    expect(entry, `log entry for ${st.step} #${n}`).toBeDefined()
    real.set(st.index, entry!.state)
  }
  for (const st of pb.steps) {
    if (probed.has(st.step)) continue
    const run = pb.runs[st.runIndex]!
    let windowStart = run.steps.from
    for (let j = st.index - 1; j >= run.steps.from; j--) {
      if (sameScope(pb.steps[j]!.branchPath, st.branchPath)) { windowStart = j + 1; break }
    }
    const window = pb.steps.slice(windowStart, st.index)
    const depth = (st.branchPath ?? []).length + 1
    const resumed = window.some(w => w.attemptOf !== undefined) || window.length === 0
    const first = window.find(w => (w.branchPath ?? []).length === depth && isStrictPrefix(st.branchPath, w.branchPath))
    if (!resumed && first !== undefined && first.patchesBefore.length === 0 && real.has(first.index)) real.set(st.index, real.get(first.index)!)
  }

  for (const st of pb.steps) {
    const view = pb.stateAt(st.index)
    expect(view.scope, `scope of ${st.step}`).toEqual(st.branchPath ?? [])
    if (real.has(st.index)) expect(view.before, `before of ${st.step}`).toEqual({ known: true, values: real.get(st.index) })

    const run = pb.runs[st.runIndex]!
    let next: (typeof pb.steps)[number] | undefined
    for (let j = st.index + 1; j < run.steps.to; j++) {
      const other = pb.steps[j]!
      if (isStrictPrefix(other.branchPath, st.branchPath)) break
      if (sameScope(other.branchPath, st.branchPath)) { next = other; break }
    }
    if (next !== undefined) {
      if (!real.has(next.index)) continue
      expect(view.after.known, `after of ${st.step} known`).toBe(true)
      const patched = { ...(view.after as { values: State }).values } // as: known checked above
      for (const p of next.patchesBefore) Object.assign(patched, p.patch)
      expect(patched, `after of ${st.step} (+ patches) = before of ${next.step}`).toEqual(real.get(next.index))
    } else if (st.branchPath === undefined) {
      const row = lastRows.get(run.runId)!
      expect(view.after, `after of last step ${st.step}`).toEqual({ known: true, values: domain(row.finalState) })
    }
  }
  expect(pb.warnings).toEqual([])
}

// -----------------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------------

interface Rig {
  readonly traces: InMemoryTraceStore
  readonly sessions: InMemorySessionStore
  readonly log: Entry[]
  readonly agent: ReturnType<typeof createAgent>
  readonly rec: ReturnType<typeof createRecorder>
  playback(extra?: Partial<Parameters<typeof loadPlayback>[0]>): Promise<Playback>
}

/** An agent on `build(log)` recorded at `level` into an in-memory trace store, persisted in an in-memory session store. */
function rig(build: (log: Entry[], store: SessionStore) => any, opts: { level?: Level | (() => Level); sessions?: InMemorySessionStore } = {}): Rig { // any: the harness type differs per fixture
  const traces = new InMemoryTraceStore()
  const sessions = opts.sessions ?? new InMemorySessionStore()
  const log: Entry[] = []
  const rec = createRecorder(traces, { level: opts.level ?? 'record' })
  const agent = createAgent('ag', build(log, sessions), {}, { observer: rec })
  return {
    traces, sessions, log, agent, rec,
    async playback(extra = {}) {
      await rec.flush()
      return loadPlayback({ traceStore: traces, sessionStore: sessions, agentId: 'ag', sessionId: 's', schema, ...extra })
    },
  }
}

const harness = (store: SessionStore) => createHarness<Record<string, never>>()(schema).store({ session: store })

/** a → b → c: `log` grows by reducer, `n` is overwritten. */
function linear(log: Entry[], store: SessionStore, a: Run = async () => ({ log: ['a'], n: 1 })) {
  return harness(store).loop((l: any) => { // any: loop builder inferred per harness
    l.start()
      .step('a', { run: probe(log, 'a', a) })
      .step('b', { run: probe(log, 'b', async () => ({ log: ['b'], n: 2 })) })
      .step('c', { run: probe(log, 'c', async () => ({ log: ['c'] })), route: () => 'done' })
      .on('done').end()
  })
}

/** A branch step appending `name` to `key` and to `shared`. */
const branchRun = (key: string, name: string): Run => async (s) => ({ [key]: [...((s[key] as string[] | undefined) ?? []), name], shared: [name] }) // as: key only ever holds a string array

/** prep → fan [x: sx1 → sx2, y: sy1 → sy2] → merge. Overrides replace a step's run. */
function twoBranch(log: Entry[], store: SessionStore, over: Partial<Record<'sx1' | 'sx2' | 'sy1' | 'sy2', Run>> = {}) {
  const st = (name: 'sx1' | 'sx2' | 'sy1' | 'sy2', key: string) => probe(log, name, over[name] ?? branchRun(key, name))
  return harness(store).loop((l: any) => { // any: loop builder inferred per harness
    l.start()
      .step('prep', { run: probe(log, 'prep', async () => ({ log: ['prep'] })) })
      .fork('fan')
      .branch('x', (b: any) => b.start().step('sx1', { run: st('sx1', 'xs') }).step('sx2', { run: st('sx2', 'xs'), route: () => 'done' }).on('done').end()) // any: branch builder
      .branch('y', (b: any) => b.start().step('sy1', { run: st('sy1', 'ys') }).step('sy2', { run: st('sy2', 'ys'), route: () => 'done' }).on('done').end()) // any: branch builder
      .step('merge', { run: probe(log, 'merge', async () => ({ log: ['merge'] })), route: () => 'done' })
      .on('done').end()
  })
}

/** prep → outer [x: inner [i1: si1, i2: si2] → sx, y: sy] → merge. */
function nested(log: Entry[], store: SessionStore, si2: Run = branchRun('i2s', 'si2')) {
  return harness(store).loop((l: any) => { // any: loop builder inferred per harness
    l.start()
      .step('prep', { run: probe(log, 'prep', async () => ({ log: ['prep'] })) })
      .fork('outer')
      .branch('x', (bx: any) => bx.start() // any: branch builder
        .fork('inner')
        .branch('i1', (b: any) => b.start().step('si1', { run: probe(log, 'si1', branchRun('i1s', 'si1')), route: () => 'done' }).on('done').end()) // any: branch builder
        .branch('i2', (b: any) => b.start().step('si2', { run: probe(log, 'si2', si2), route: () => 'done' }).on('done').end()) // any: branch builder
        .step('sx', { run: probe(log, 'sx', branchRun('xs', 'sx')), route: () => 'done' })
        .on('done').end())
      .branch('y', (by: any) => by.start().step('sy', { run: probe(log, 'sy', branchRun('ys', 'sy')), route: () => 'done' }).on('done').end()) // any: branch builder
      .step('merge', { run: probe(log, 'merge', async () => ({ log: ['merge'] })), route: () => 'done' })
      .on('done').end()
  })
}

/** prep → fan [x: sx, y: sy] → check (back to fan once) → end. */
function forkLoop(log: Entry[], store: SessionStore) {
  return harness(store).loop((l: any) => { // any: loop builder inferred per harness
    l.start()
      .step('prep', { run: probe(log, 'prep', async () => ({ round: 0 })) })
      .fork('fan')
      .branch('x', (b: any) => b.start().step('sx', { run: probe(log, 'sx', branchRun('xs', 'sx')), route: () => 'done' }).on('done').end()) // any: branch builder
      .branch('y', (b: any) => b.start().step('sy', { run: probe(log, 'sy', branchRun('ys', 'sy')), route: () => 'done' }).on('done').end()) // any: branch builder
      .step('check', { run: probe(log, 'check', async (s) => ({ round: (s['round'] as number) + 1 })), route: (s: State) => ((s['round'] as number) < 2 ? 'again' : 'done') }) // as: prep wrote a number
      .on('again').to('fan')
      .on('done').end()
  })
}

/** ask (interrupts as q1) → done. */
function asking(log: Entry[], store: SessionStore) {
  return harness(store).loop((l: any) => { // any: loop builder inferred per harness
    l.start()
      .step('ask', { run: probe(log, 'ask', async (_s, ctx) => ({ answer: await ctx.interrupt('ok?', 'q1') })) })
      .step('done', { run: probe(log, 'done', async () => ({ log: ['done'] })), route: () => 'end' })
      .on('end').end()
  })
}

const interruptingRun = (id: string): Run => async (_s, ctx) => ({ answer: await ctx.interrupt(`${id}?`, id) })

/** On its first call, calls `entered` and waits until the run is stopped, then throws the abort; later calls run `ok`. */
function stoppedOnce(entered: () => void, ok: Run): Run {
  let calls = 0
  return async (s, ctx) => {
    if (calls++ > 0) return ok(s, ctx)
    entered()
    return new Promise<State>((_resolve, reject) => {
      ctx.signal!.addEventListener('abort', () => reject(ctx.signal!.reason), { once: true })
    })
  }
}

/** Throws on its first call only. */
function failsOnce(ok: Run): Run {
  let calls = 0
  return async (s, ctx) => {
    if (calls++ === 0) throw new Error('first call fails')
    return ok(s, ctx)
  }
}

// -----------------------------------------------------------------------
// Entry, inputs, errors
// -----------------------------------------------------------------------

describe('loadPlayback — inputs and errors', () => {
  it('rejects a session store without loadHistory before reading the trace', async () => {
    // arrange
    let traceLoads = 0
    const traceStore: TraceStore = { append: async () => {}, load: async () => { traceLoads++; return [] } }
    const sessionStore: SessionStore = { load: async () => null, save: async () => {} }

    // act / assert
    await expect(loadPlayback({ traceStore, sessionStore, agentId: 'ag', sessionId: 's' })).rejects.toBeInstanceOf(PlaybackUnsupportedStoreError)
    expect(traceLoads).toBe(0)
  })

  it('returns an empty playback for a session neither store knows', async () => {
    const pb = await loadPlayback({ traceStore: new InMemoryTraceStore(), sessionStore: new InMemorySessionStore(), agentId: 'ag', sessionId: 'none' })
    expect(pb.runs).toEqual([])
    expect(pb.steps).toEqual([])
    expect(pb.warnings).toEqual([])
  })

  it('rejects with the store\'s own error when a load fails', async () => {
    // arrange
    const traceError = new Error('trace down')
    const historyError = new Error('history down')
    const okSessions = new InMemorySessionStore()
    const badTrace: TraceStore = { append: async () => {}, load: async () => { throw traceError } }
    const badSessions: SessionStore = { load: async () => null, save: async () => {}, loadHistory: async () => { throw historyError } }

    // act / assert
    await expect(loadPlayback({ traceStore: badTrace, sessionStore: okSessions, agentId: 'ag', sessionId: 's' })).rejects.toBe(traceError)
    await expect(loadPlayback({ traceStore: new InMemoryTraceStore(), sessionStore: badSessions, agentId: 'ag', sessionId: 's' })).rejects.toBe(historyError)
  })

  it('throws RangeError for an index that is not a step', async () => {
    // arrange
    const r = rig(linear)
    await r.agent.run({}, { sessionId: 's' })
    const pb = await r.playback()

    // act / assert
    expect(() => pb.stateAt(-1)).toThrow(RangeError)
    expect(() => pb.stateAt(pb.steps.length)).toThrow(RangeError)
    expect(() => pb.stateAt(0.5)).toThrow(RangeError)
  })

  it('returns copies, and gives the same result twice even with a reducer that mutates in place', async () => {
    // arrange
    const r = rig(linear)
    await r.agent.run({ log: [] }, { sessionId: 's' })
    const mutating = { log: field<string[]>({ reduce: (a, b) => { a.push(...b); return a } }), shared: concat }
    const pb = await r.playback({ schema: mutating })

    // act
    const first = pb.stateAt(2)
    ;((first.after as { values: State }).values['log'] as string[]).push('tampered') // as: known in this session
    const second = pb.stateAt(2)
    const third = pb.stateAt(2)

    // assert
    expect(second).toEqual(third)
    expect((second.after as { values: State }).values['log']).toEqual(['a', 'b', 'c']) // as: known in this session
  })
})

// -----------------------------------------------------------------------
// Rebuilt state equals real state
// -----------------------------------------------------------------------

describe('loadPlayback — rebuilt state equals real state', () => {
  it('linear run with a reducer and an overwritten key', async () => {
    const r = rig(linear)
    await r.agent.run({ log: [] }, { sessionId: 's' })
    await expectMatchesReality(await r.playback(), r.log, r.sessions)
  })

  it('two runs of one session', async () => {
    const r = rig(linear)
    await r.agent.run({ log: [] }, { sessionId: 's' })
    await r.agent.run({ n: 10 }, { sessionId: 's' })
    const pb = await r.playback()
    expect(pb.runs).toHaveLength(2)
    await expectMatchesReality(pb, r.log, r.sessions)
  })

  it('fork with a key written by both branches', async () => {
    const r = rig(twoBranch)
    await r.agent.run({ shared: ['start'] }, { sessionId: 's' })
    await expectMatchesReality(await r.playback(), r.log, r.sessions)
  })

  it('fork whose branches write a key that is not empty in several steps, one branch after an interrupt', async () => {
    const r = rig((log, store) => twoBranch(log, store, {
      sy2: async (_s, ctx) => ({ answer: await ctx.interrupt('qy?', 'qy'), shared: ['sy2'] }),
    }))
    const first = r.agent.run({ shared: ['start'] }, { sessionId: 's' })
    await first
    const outcome = await first.resume('yes', 'qy')

    expect(outcome.state['shared']).toEqual(['start', 'sx1', 'sx2', 'sy1', 'sy2'])
    await expectMatchesReality(await r.playback(), r.log, r.sessions)
  })

  it('nested fork whose inner branches and outer sibling write a key that is not empty', async () => {
    const r = rig(nested)
    const outcome = await r.agent.run({ shared: ['start'] }, { sessionId: 's' })

    expect(outcome.state['shared']).toEqual(['start', 'si1', 'si2', 'sx', 'sy'])
    await expectMatchesReality(await r.playback(), r.log, r.sessions)
  })

  it('a debug patch in a branch on a key its sibling also writes', async () => {
    const r = rig(twoBranch)
    const dbg = r.agent.debug({ shared: ['start'] }, { sessionId: 's' })
    await dbg.current
    await dbg.next()
    await dbg.stepInto()
    await dbg.next()
    dbg.setState({ shared: ['edited'] })
    await dbg.continueAll()
    const outcome = await dbg.done

    expect(outcome.state['shared']).toEqual(['start', 'edited', 'sx2', 'sy1', 'sy2'])
    await expectMatchesReality(await r.playback(), r.log, r.sessions)
  })

  it('a branch update that is not plain JSON data: the join folds that branch\'s whole value', async () => {
    const r = rig((log, store) => twoBranch(log, store, {
      sx1: async () => ({ xs: ['sx1'], shared: ['sx1', undefined] }),
    }))
    const outcome = await r.agent.run({ shared: ['start'] }, { sessionId: 's' })

    // x's whole value as one update (it holds the start value again), then y's updates
    expect(outcome.state['shared']).toEqual(['start', 'start', 'sx1', undefined, 'sx2', 'sy1', 'sy2'])
    await expectMatchesReality(await r.playback(), r.log, r.sessions)
  })

  it('a fork resumed from a row saved without the branches\' writes', async () => {
    /** Saves fork cursors the way a core version that did not record writes did. */
    class NoWritesStore extends InMemorySessionStore {
      override async save(...args: Parameters<InMemorySessionStore['save']>): Promise<void> {
        const [agentId, sessionId, run, ...rest] = args
        const step = run.step
        const stripped = typeof step === 'object' && step !== null
          ? { ...run, step: { ...step, branches: step.branches.map(({ writes: _writes, ...branch }) => branch) } }
          : run
        return super.save(agentId, sessionId, stripped as StoredRun, ...rest) // as: a fork cursor without the optional writes is still a cursor
      }
    }
    const r = rig((log, store) => twoBranch(log, store, {
      sy2: async (_s, ctx) => ({ answer: await ctx.interrupt('qy?', 'qy'), shared: ['sy2'] }),
    }), { sessions: new NoWritesStore() })
    await r.agent.run({ shared: ['start'] }, { sessionId: 's' })
    const outcome = await createAgent('ag', twoBranch(r.log, r.sessions, {
      sy2: async (_s, ctx) => ({ answer: await ctx.interrupt('qy?', 'qy'), shared: ['sy2'] }),
    }), {}, { observer: r.rec }).resume('yes', 's', 'qy')

    // both branches had written the key before the save: each folds its whole value
    expect(outcome.state['shared']).toEqual(['start', 'start', 'sx1', 'sx2', 'start', 'sy1', 'sy2'])
    await expectMatchesReality(await r.playback(), r.log, r.sessions)
  })

  it('nested fork whose inner branch has an update that is not plain JSON data, with an outer sibling writing the key', async () => {
    const r = rig((log, store) => nested(log, store, async () => ({ i2s: ['si2'], shared: ['si2', undefined] })))
    const outcome = await r.agent.run({ shared: ['start'] }, { sessionId: 's' })

    // inner join: start, si1, then i2's whole value; the outer join folds x's whole value, then sy
    expect(outcome.state['shared']).toEqual(['start', 'start', 'si1', 'start', 'si2', undefined, 'sx', 'sy'])
    await expectMatchesReality(await r.playback(), r.log, r.sessions)
  })

  it('nested fork whose keys reach the outer state', async () => {
    const r = rig(nested)
    await r.agent.run({}, { sessionId: 's' })
    const pb = await r.playback()
    await expectMatchesReality(pb, r.log, r.sessions)
    const merge = pb.steps.find(s => s.step === 'merge')!
    expect((pb.stateAt(merge.index).before as { values: State }).values).toMatchObject({ i1s: ['si1'], i2s: ['si2'] }) // as: checked known above
  })

  it('a fork node that runs twice in one run', async () => {
    const r = rig(forkLoop)
    await r.agent.run({}, { sessionId: 's' })
    const pb = await r.playback()
    expect(pb.steps.filter(s => s.step === 'fan')).toHaveLength(2)
    await expectMatchesReality(pb, r.log, r.sessions)
  })

  it('a top-level interrupt answered by resume', async () => {
    const r = rig(asking)
    const first = r.agent.run({}, { sessionId: 's' })
    await first
    await first.resume('yes', 'q1')
    await expectMatchesReality(await r.playback(), r.log, r.sessions)
  })

  it('an interrupt in a branch answered by resume', async () => {
    const r = rig((log, store) => twoBranch(log, store, { sy2: interruptingRun('qy') }))
    const first = r.agent.run({}, { sessionId: 's' })
    await first
    await first.resume('yes', 'qy')
    await expectMatchesReality(await r.playback(), r.log, r.sessions)
  })

  it('an interrupt in a nested branch answered by resume', async () => {
    // arrange
    const r = rig((log, store) => nested(log, store, interruptingRun('qi')))
    const first = r.agent.run({}, { sessionId: 's' })
    await first
    await first.resume('yes', 'qi')

    // act
    const pb = await r.playback()

    // assert
    await expectMatchesReality(pb, r.log, r.sessions)
    const attempts = pb.steps.filter(s => s.step === 'si2')
    expect(attempts).toHaveLength(2)
    expect(attempts[0]!.answer).toEqual({ response: 'yes' })
    expect(attempts[1]!.attemptOf).toBe(attempts[0]!.index)
  })

  it('a top-level step cut by stop(), then run again', async () => {
    // arrange
    let entered!: () => void
    const reached = new Promise<void>(resolve => { entered = resolve })
    const r = rig((log, store) => linear(log, store, stoppedOnce(() => entered(), async () => ({ log: ['a'], n: 1 }))))
    const first = r.agent.run({}, { sessionId: 's' })
    await reached
    first.stop()
    expect((await first).signal).toBeNull()
    await r.agent.run({}, { sessionId: 's' })

    // act
    const pb = await r.playback()

    // assert
    await expectMatchesReality(pb, r.log, r.sessions)
    const attempts = pb.steps.filter(s => s.step === 'a')
    expect(attempts.map(s => [s.runIndex, s.outcome])).toEqual([[0, 'stopped'], [1, 'ok']])
    expect(attempts[1]!.attemptOf).toBe(attempts[0]!.index)
  })

  it('a branch step cut by stop(), then run again', async () => {
    // arrange
    let entered!: () => void
    const reached = new Promise<void>(resolve => { entered = resolve })
    const r = rig((log, store) => twoBranch(log, store, { sy2: stoppedOnce(() => entered(), branchRun('ys', 'sy2')) }))
    const first = r.agent.run({}, { sessionId: 's' })
    await reached
    first.stop()
    expect((await first).signal).toBeNull()
    await r.agent.run({}, { sessionId: 's' })

    // act
    const pb = await r.playback()

    // assert
    await expectMatchesReality(pb, r.log, r.sessions)
    const attempts = pb.steps.filter(s => s.step === 'sy2')
    expect(attempts.map(s => [s.runIndex, s.outcome])).toEqual([[0, 'stopped'], [1, 'ok']])
    expect(attempts[1]!.attemptOf).toBe(attempts[0]!.index)
    const fans = pb.steps.filter(s => s.step === 'fan')
    expect(fans.map(s => s.outcome)).toEqual(['stopped', 'ok'])
    expect(fans[1]!.attemptOf).toBe(fans[0]!.index)
  })

  it('a step error, then a run that goes on', async () => {
    const r = rig((log, store) => linear(log, store, failsOnce(async () => ({ log: ['a'], n: 1 }))))
    await r.agent.run({}, { sessionId: 's' })
    await r.agent.run({}, { sessionId: 's' })
    const pb = await r.playback()
    expect(pb.runs).toHaveLength(2)
    await expectMatchesReality(pb, r.log, r.sessions)
  })

  it('a fork whose branch fails does not fold', async () => {
    // arrange
    const r = rig((log, store) => twoBranch(log, store, { sy1: failsOnce(branchRun('ys', 'sy1')) }))
    await r.agent.run({}, { sessionId: 's' })
    await r.agent.run({}, { sessionId: 's' })

    // act
    const pb = await r.playback()

    // assert
    await expectMatchesReality(pb, r.log, r.sessions)
    const failedFan = pb.steps.find(s => s.step === 'fan')!
    expect(failedFan.outcome).toBe('error')
    const view = pb.stateAt(failedFan.index)
    expect(view.after).toEqual(view.before)
  })

  it('debug patches at the top level and in a branch', async () => {
    // arrange
    const top = rig(linear)
    const dbgTop = top.agent.debug({}, { sessionId: 's' })
    await dbgTop.current
    const heldBeforeB = await dbgTop.next()
    const realAfterA = domain((heldBeforeB as { state: { values: State } }).state.values) // as: a step stop carries the state
    dbgTop.setState({ n: 42 })
    await dbgTop.continue()

    const branch = rig(twoBranch)
    const dbgBranch = branch.agent.debug({}, { sessionId: 's' })
    await dbgBranch.current
    await dbgBranch.next()
    const heldAtSx1 = await dbgBranch.stepInto()
    const realBranchStart = domain((heldAtSx1 as { state: { values: State } }).state.values) // as: a step stop carries the state
    dbgBranch.setState({ note: 'from-x' })
    await dbgBranch.continueAll()

    // act
    const pbTop = await top.playback()
    const pbBranch = await branch.playback()

    // assert
    await expectMatchesReality(pbTop, top.log, top.sessions)
    await expectMatchesReality(pbBranch, branch.log, branch.sessions)
    const a = pbTop.steps.find(s => s.step === 'a')!
    expect(pbTop.stateAt(a.index).after).toEqual({ known: true, values: realAfterA })
    const sx1 = pbBranch.steps.find(s => s.step === 'sx1')!
    const withoutPatch = { ...(pbBranch.stateAt(sx1.index).before as { values: State }).values } // as: checked known by expectMatchesReality
    delete withoutPatch['note']
    expect(withoutPatch).toEqual(realBranchStart)
  })
})

// -----------------------------------------------------------------------
// Timeline
// -----------------------------------------------------------------------

describe('loadPlayback — timeline', () => {
  it('links an answered interrupt to its answer row and its re-run', async () => {
    // arrange
    const r = rig(asking)
    const first = r.agent.run({}, { sessionId: 's' })
    await first
    const second = first.resume('yes', 'q1')
    await second

    // act
    const pb = await r.playback()

    // assert
    expect(pb.runs.map(x => x.runId)).toEqual([first.runId, second.runId])
    const r1 = pb.runs[0]!
    const history = await r.sessions.loadHistory('ag', 's')
    const rows = history.filter(x => x.runId === first.runId)
    expect(r1.stored!.rows).toBe(2)
    expect(r1.stored!.initialState).toEqual(JSON.parse(JSON.stringify(rows[0]!.initialState)))
    expect(r1.stored!.finalState).toEqual(JSON.parse(JSON.stringify(rows[1]!.finalState)))
    const asks = pb.steps.filter(s => s.step === 'ask')
    expect(asks[0]!.interrupt).toMatchObject({ interruptId: 'q1' })
    expect(asks[0]!.answer).toEqual({ response: 'yes' })
    expect(asks[1]!.attemptOf).toBe(asks[0]!.index)
    expect(asks[1]!.runIndex).toBe(1)
    expect(r1.answers).toEqual([{ interruptId: 'q1', response: 'yes' }])
  })

  it('finds the answer of a branch interrupt inside the fork cursor', async () => {
    const r = rig((log, store) => twoBranch(log, store, { sy2: interruptingRun('qy') }))
    const first = r.agent.run({}, { sessionId: 's' })
    await first
    await first.resume('yes', 'qy')
    const pb = await r.playback()
    const sy2 = pb.steps.filter(s => s.step === 'sy2')
    expect(sy2[0]!.answer).toEqual({ response: 'yes' })
    const fans = pb.steps.filter(s => s.step === 'fan')
    expect(fans[0]!.outcome).toBe('interrupt')
    expect(fans[1]!.attemptOf).toBe(fans[0]!.index)
    expect(pb.runs[0]!.answers).toEqual([{ interruptId: 'qy', response: 'yes' }])
  })

  it('places a run recorded at level off at its time, with no steps', async () => {
    // arrange
    const levels: Level[] = ['record', 'off', 'record']
    const r = rig(linear, { level: () => levels.shift()! })
    const runs = []
    for (let i = 0; i < 3; i++) {
      const h = r.agent.run({}, { sessionId: 's' })
      await h
      runs.push(h.runId)
    }

    // act
    const pb = await r.playback()

    // assert
    expect(pb.runs.map(x => x.runId)).toEqual(runs)
    const middle = pb.runs[1]!
    expect(middle.stored).toBeDefined()
    expect(middle.level).toBeUndefined()
    expect(middle.steps.from).toBe(middle.steps.to)
    expect(pb.steps.every(s => s.runIndex !== 1)).toBe(true)
  })

  it('keeps a run the session store did not save, with its state unknown, and knows the next run again', async () => {
    // arrange
    const sessions = new InMemorySessionStore()
    let failNext = false
    const flaky = Object.assign(Object.create(sessions) as InMemorySessionStore, { // as: a prototype-linked wrapper keeps every method
      save: async (agentId: string, sessionId: string, run: StoredRun) => {
        if (failNext) { failNext = false; throw new Error('save failed') }
        return sessions.save(agentId, sessionId, run)
      },
    })
    const r = rig(linear, { sessions: flaky })
    await r.agent.run({}, { sessionId: 's' })
    failNext = true
    const lost = r.agent.run({}, { sessionId: 's' })
    await lost
    await r.agent.run({}, { sessionId: 's' })

    // act
    const pb = await r.playback()

    // assert
    expect(pb.runs).toHaveLength(3)
    const lostRun = pb.runs[1]!
    expect(lostRun.runId).toBe(lost.runId)
    expect(lostRun.stored).toBeUndefined()
    for (let i = lostRun.steps.from; i < lostRun.steps.to; i++) {
      expect(pb.stateAt(i).before).toEqual({ known: false, reason: 'no-initial-state' })
    }
    const third = pb.runs[2]!
    expect(pb.stateAt(third.steps.from).before.known).toBe(true)
  })

  it('attaches debug patches to the step they precede, in its scope', async () => {
    // arrange
    const r = rig(twoBranch)
    const dbg = r.agent.debug({}, { sessionId: 's' })
    await dbg.current
    await dbg.next()
    dbg.setState({ top: 1 })
    await dbg.stepInto()
    dbg.setState({ note: 'from-x' })
    await dbg.continueAll()

    // act
    const pb = await r.playback()

    // assert
    const fan = pb.steps.find(s => s.step === 'fan')!
    const sx1 = pb.steps.find(s => s.step === 'sx1')!
    expect(fan.patchesBefore.map(p => p.patch)).toEqual([{ top: 1 }])
    expect(sx1.patchesBefore.map(p => p.patch)).toEqual([{ note: 'from-x' }])
    expect(pb.steps.filter(s => s !== fan && s !== sx1).every(s => s.patchesBefore.length === 0)).toBe(true)
  })

  it('has no answer on an interrupt nobody answered', async () => {
    const r = rig(asking)
    await r.agent.run({}, { sessionId: 's' })
    const pb = await r.playback()
    const ask = pb.steps.find(s => s.step === 'ask')!
    expect(ask.interrupt).toMatchObject({ interruptId: 'q1' })
    expect(ask).not.toHaveProperty('answer')
    expect(pb.runs[0]!.answers).toEqual([])
  })
})

// -----------------------------------------------------------------------
// Unknown state and warnings on real runs
// -----------------------------------------------------------------------

describe('loadPlayback — unknown state on real runs', () => {
  it('knows only the first state of a run recorded at level trace', async () => {
    // arrange
    const r = rig(linear, { level: 'trace' })
    await r.agent.run({ log: [] }, { sessionId: 's' })

    // act
    const pb = await r.playback()

    // assert
    expect(pb.stateAt(0).before).toEqual({ known: true, values: r.log[0]!.state })
    expect(pb.stateAt(0).after).toEqual({ known: false, reason: 'trace-level' })
    for (let i = 1; i < pb.steps.length; i++) expect(pb.stateAt(i).before).toEqual({ known: false, reason: 'trace-level' })
    expect(pb.warnings.filter(w => w.kind === 'final-state-mismatch')).toEqual([])
  })

  it('loses the state from a step whose update could not be serialized', async () => {
    // arrange
    const r = rig((log, store) => harness(store).loop((l: any) => { // any: loop builder inferred per harness
      l.start()
        .step('a', { run: probe(log, 'a', async () => ({ log: ['a'] })) })
        .step('b', { run: probe(log, 'b', async () => ({ big: 1n })) })
        .step('c', { run: probe(log, 'c', async () => ({ log: ['c'] })), route: () => 'done' })
        .on('done').end()
    }))
    await r.agent.run({ log: [] }, { sessionId: 's' }).then(() => {}, () => {})

    // act
    const pb = await r.playback()

    // assert
    expect(pb.stateAt(0).before.known).toBe(true)
    expect(pb.stateAt(1).before.known).toBe(true)
    expect(pb.stateAt(1).after).toEqual({ known: false, reason: 'update-error' })
    expect(pb.stateAt(2).before).toEqual({ known: false, reason: 'update-error' })
  })

  it('warns when the rebuilt end state differs from the stored one, naming the keys', async () => {
    // arrange
    const r = rig(linear)
    await r.agent.run({ log: [] }, { sessionId: 's' })

    // act
    const pb = await r.playback({ schema: {} })

    // assert
    expect(pb.warnings).toEqual([expect.objectContaining({ kind: 'final-state-mismatch', runIndex: 0, keys: ['log'] })])
    expect(pb.stateAt(pb.steps.length - 1).after.known).toBe(true)
  })

  it('loses the state from a fork whose fold needs a reducer the schema lacks', async () => {
    // arrange
    const r = rig(twoBranch)
    await r.agent.run({ shared: ['start'] }, { sessionId: 's' })

    // act
    const pb = await r.playback({ schema: { log: concat } })

    // assert
    const fan = pb.steps.find(s => s.step === 'fan')!
    expect(pb.stateAt(fan.index).after).toEqual({ known: false, reason: 'missing-reducer' })
    const merge = pb.steps.find(s => s.step === 'merge')!
    expect(pb.stateAt(merge.index).before).toEqual({ known: false, reason: 'missing-reducer' })
    expect(pb.warnings.map(w => w.kind)).toContain('missing-reducer')
  })

  it('loses the state from a step whose reducer throws during replay', async () => {
    // arrange
    const r = rig(linear)
    await r.agent.run({ log: [] }, { sessionId: 's' })
    const throwing = { log: field<string[]>({ reduce: () => { throw new Error('reducer broke') } }) }

    // act
    const pb = await r.playback({ schema: throwing })

    // assert
    expect(pb.stateAt(0).before.known).toBe(true)
    expect(pb.stateAt(0).after).toEqual({ known: false, reason: 'reducer-error' })
    expect(pb.stateAt(1).before).toEqual({ known: false, reason: 'reducer-error' })
    expect(pb.warnings.map(w => w.kind)).toContain('reducer-error')
  })
})
