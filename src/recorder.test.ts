import { describe, it, expect, vi, afterEach } from 'vitest'
import { createAgent, createHarness, type RunContext, type StepSettledEvent } from '@noetaris/harness'
import { InMemorySessionStore } from '@noetaris/harness-store'
import {
  createRecorder,
  DEFAULT_MAX_BUFFERED,
  InMemoryTraceStore,
  type Level,
  type PatchRecord,
  type RunEndRecord,
  type RunStartRecord,
  type StepRecord,
  type TraceRecord,
  type TraceStore,
} from './index.js'

// -----------------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------------

type Interrupt = (prompt: unknown, id?: string) => Promise<unknown>
type StepCtx = { interrupt: Interrupt; emit: (type: string, payload: unknown) => void }
type Run = (s: Record<string, unknown>, ctx: StepCtx) => Promise<Record<string, unknown>>

const ok = async (): Promise<Record<string, unknown>> => ({})

/** a → b → end. `a` returns `{ n: 1 }` unless replaced; `b` routes 'done'. */
function linear(o: { a?: Run; b?: Run; bRoute?: () => string; store?: InMemorySessionStore } = {}) {
  const loop = (l: any): void => { // any: loop builder type is inferred per harness; this helper serves both shapes
    l.start()
      .step('a', { run: o.a ?? (async () => ({ n: 1 })) })
      .step('b', { run: o.b ?? ok, route: o.bRoute ?? (() => 'done') })
      .on('done').end()
  }
  const h = createHarness<Record<string, never>>()({})
  return o.store !== undefined ? h.store({ session: o.store }).loop(loop) : h.loop(loop)
}

/** prep → fan [x: sx1 → sx2, y: sy1 → sy2] → merge. Each branch step appends its name to its branch's list. */
function twoBranch() {
  const push = (key: string, name: string): Run => async (s) => ({ [key]: [...((s[key] as string[] | undefined) ?? []), name] }) // as: the key is only ever written as a string array
  return createHarness<Record<string, never>>()({}).loop((l: any) => { // any: loop builder inferred per harness
    l.start()
      .step('prep', { run: async () => ({ prepared: true }) })
      .fork('fan')
      .branch('x', (br: any) => br.start() // any: branch builder
        .step('sx1', { run: push('xs', 'sx1') })
        .step('sx2', { run: push('xs', 'sx2'), route: () => 'done' })
        .on('done').end())
      .branch('y', (br: any) => br.start() // any: branch builder
        .step('sy1', { run: push('ys', 'sy1') })
        .step('sy2', { run: push('ys', 'sy2'), route: () => 'done' })
        .on('done').end())
      .step('merge', { run: async () => ({ merged: true }), route: () => 'done' })
      .on('done').end()
  })
}

/** ask (interrupts with `prompt`, id 'q1') → end. */
function asking(prompt: unknown, store?: InMemorySessionStore) {
  const loop = (l: any): void => { // any: loop builder type is inferred per harness
    l.start()
      .step('ask', { run: async (_s: unknown, ctx: StepCtx) => ({ answer: await ctx.interrupt(prompt, 'q1') }), route: () => 'done' })
      .on('done').end()
  }
  const h = createHarness<Record<string, never>>()({})
  return store !== undefined ? h.store({ session: store }).loop(loop) : h.loop(loop)
}

async function traceOf(store: TraceStore, sessionId: string, agentId = 'ag'): Promise<TraceRecord[]> {
  return store.load(agentId, sessionId)
}

const ofKind = <K extends TraceRecord['kind']>(records: TraceRecord[], kind: K) =>
  records.filter((r): r is Extract<TraceRecord, { kind: K }> => r.kind === kind)

const steps = (records: TraceRecord[]): StepRecord[] => ofKind(records, 'step')
const runStarts = (records: TraceRecord[]): RunStartRecord[] => ofKind(records, 'run-start')

const runCtx = (sessionId = 's', runId = 'r'): RunContext => ({ agentId: 'ag', sessionId, runId })
const stepCtx = (stepName: string, sessionId = 's', runId = 'r') => ({ agentId: 'ag', sessionId, runId, stepName })
const settledOk: StepSettledEvent = { outcome: 'ok', durationMs: 1, next: { kind: 'end' } }

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

// -----------------------------------------------------------------------
// Options and validation
// -----------------------------------------------------------------------

describe('createRecorder — options', () => {
  it.each([['blackbox'], ['x']])('throws for the level %s', (level) => {
    expect(() => createRecorder(new InMemoryTraceStore(), { level: level as Level })).toThrow() // as: deliberately invalid level
  })

  it.each([['off'], ['trace'], ['record']])('accepts the level %s', (level) => {
    expect(() => createRecorder(new InMemoryTraceStore(), { level: level as Level })).not.toThrow() // as: it.each rows are strings
  })

  it('accepts a level function', () => {
    expect(() => createRecorder(new InMemoryTraceStore(), { level: () => 'record' })).not.toThrow()
  })

  it.each([[0], [-1], [1.5], [Number.NaN]])('throws for maxBuffered %s', (maxBuffered) => {
    expect(() => createRecorder(new InMemoryTraceStore(), { maxBuffered })).toThrow()
  })

  it('accepts maxBuffered 1', () => {
    expect(() => createRecorder(new InMemoryTraceStore(), { maxBuffered: 1 })).not.toThrow()
  })
})

describe('createRecorder — buffer bound resolution', () => {
  /** Starts a run (one record) and settles `count` steps named s1, s2, … */
  async function fill(rec: ReturnType<typeof createRecorder>, count: number): Promise<void> {
    rec.onRunStart!(runCtx())
    for (let i = 1; i <= count; i++) rec.onStepSettled!(stepCtx(`s${i}`), settledOk)
    await tick()
  }

  /** An in-memory store whose appends wait until `open()` is called. */
  function heldStore() {
    const inner = new InMemoryTraceStore()
    let open!: () => void
    const gate = new Promise<void>(resolve => { open = resolve })
    const store: TraceStore = {
      append: async (a, s, r) => { await gate; await inner.append(a, s, r) },
      load: (a, s) => inner.load(a, s),
    }
    return { store, open }
  }

  it('the option beats the env variable', async () => {
    vi.stubEnv('HARNESS_RECORDER_MAX_BUFFERED', '5')
    const { store, open } = heldStore()
    const rec = createRecorder(store, { maxBuffered: 2 })

    await fill(rec, 3) // run-start, s1 kept; s2, s3 dropped
    open()
    await rec.flush()

    const records = await traceOf(store, 's')
    expect(steps(records).map(r => r.step)).toEqual(['s1'])
    expect(ofKind(records, 'gap').map(g => g.dropped)).toEqual([{ bufferFull: 2, storeError: 0 }])
  })

  it('uses the env variable when no option is given', async () => {
    vi.stubEnv('HARNESS_RECORDER_MAX_BUFFERED', '3')
    const { store, open } = heldStore()
    const rec = createRecorder(store)

    await fill(rec, 4) // run-start, s1, s2 kept; s3, s4 dropped
    open()
    await rec.flush()

    const records = await traceOf(store, 's')
    expect(steps(records).map(r => r.step)).toEqual(['s1', 's2'])
    expect(ofKind(records, 'gap').map(g => g.dropped)).toEqual([{ bufferFull: 2, storeError: 0 }])
  })

  it.each([['abc'], ['0']])('ignores the invalid env value %s and uses DEFAULT_MAX_BUFFERED', async (value) => {
    vi.stubEnv('HARNESS_RECORDER_MAX_BUFFERED', value)
    const { store, open } = heldStore()
    const rec = createRecorder(store)

    await fill(rec, DEFAULT_MAX_BUFFERED) // DEFAULT_MAX_BUFFERED + 1 records: only the last one is dropped
    open()
    await rec.flush()

    const records = await traceOf(store, 's')
    const names = steps(records).map(r => r.step)
    expect(names).toHaveLength(DEFAULT_MAX_BUFFERED - 1)
    expect(names.at(-1)).toBe(`s${DEFAULT_MAX_BUFFERED - 1}`)
    expect(ofKind(records, 'gap').map(g => g.dropped)).toEqual([{ bufferFull: 1, storeError: 0 }])
  })
})

// -----------------------------------------------------------------------
// Recording a real agent
// -----------------------------------------------------------------------

describe('recorder — levels on a real agent', () => {
  it('records the path and no content at the default level', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store)
    const agent = createAgent('ag', linear(), {}, { observer: rec })

    // act
    const handle = agent.run({}, { sessionId: 's' })
    await handle
    await rec.flush()

    // assert
    const base = { agentId: 'ag', sessionId: 's', at: expect.any(Number) }
    expect(await traceOf(store, 's')).toStrictEqual([
      { ...base, kind: 'run-start', runId: handle.runId, level: 'trace' },
      { ...base, kind: 'step', runId: handle.runId, seq: 0, step: 'a', outcome: 'ok', durationMs: expect.any(Number), next: { kind: 'step', name: 'b' } },
      { ...base, kind: 'step', runId: handle.runId, seq: 1, step: 'b', outcome: 'ok', durationMs: expect.any(Number), signal: 'done', next: { kind: 'end' } },
      { ...base, kind: 'run-end', runId: handle.runId, signal: 'done', durationMs: expect.any(Number) },
    ])
  })

  it('records each step\'s update and the version at level record', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store, { level: 'record', version: 'abc' })
    const agent = createAgent('ag', linear({ b: async () => ({ m: 'x' }) }), {}, { observer: rec })

    // act
    const handle = agent.run({}, { sessionId: 's' })
    await handle
    await rec.flush()

    // assert
    const records = await traceOf(store, 's')
    expect(runStarts(records)).toEqual([expect.objectContaining({ level: 'record', version: 'abc', runId: handle.runId })])
    expect(steps(records).map(r => r.update)).toEqual([{ n: 1 }, { m: 'x' }])
  })

  it('writes nothing at level off, and the run ends as without a recorder', async () => {
    // arrange
    const appended = vi.fn(async () => {})
    const store: TraceStore = { append: appended, load: async () => [] }
    const rec = createRecorder(store, { level: 'off' })
    const expected = await createAgent('ag', linear(), {}).run({}, {})

    // act
    const outcome = await createAgent('ag', linear(), {}, { observer: rec }).run({}, {})
    await rec.flush()

    // assert
    expect(appended).not.toHaveBeenCalled()
    expect(outcome).toEqual(expected)
  })
})

describe('recorder — level function', () => {
  it('is called once per top-level run, with that run\'s context, never for branches', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const level = vi.fn((_ctx: RunContext): Level => 'trace')
    const rec = createRecorder(store, { level })
    const agent = createAgent('ag', twoBranch(), {}, { observer: rec })

    // act
    const handle = agent.run({}, { sessionId: 's' })
    await handle
    await rec.flush()

    // assert
    expect(level).toHaveBeenCalledTimes(1)
    expect(level.mock.calls[0]![0]).toMatchObject({ agentId: 'ag', sessionId: 's', runId: handle.runId })
    expect(level.mock.calls[0]![0].branchPath).toBeUndefined()
  })

  it('records each run of a session at the level picked for it', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const levels: Level[] = ['trace', 'record']
    const rec = createRecorder(store, { level: () => levels.shift()! })
    const sessions = new InMemorySessionStore()
    const agent = createAgent('ag', linear({ store: sessions }), {}, { observer: rec })

    // act
    const first = agent.run({}, { sessionId: 's' })
    await first
    const second = agent.run({}, { sessionId: 's' })
    await second
    await rec.flush()

    // assert
    const records = await traceOf(store, 's')
    expect(runStarts(records).map(r => [r.runId, r.level])).toEqual([[first.runId, 'trace'], [second.runId, 'record']])
    expect(steps(records).filter(r => r.runId === first.runId).every(r => !('update' in r))).toBe(true)
    expect(steps(records).filter(r => r.runId === second.runId).map(r => r.update)).toEqual([{ n: 1 }, {}])
  })

  it.each([
    ['throws', () => { throw new Error('boom') }],
    ['returns an invalid level', () => 'nope' as Level], // as: deliberately invalid level
  ])('falls back to trace and reports when it %s', async (_label, level) => {
    // arrange
    const store = new InMemoryTraceStore()
    const onError = vi.fn()
    const rec = createRecorder(store, { level, onError })
    const agent = createAgent('ag', linear(), {}, { observer: rec })

    // act
    await agent.run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    const records = await traceOf(store, 's')
    expect(runStarts(records).map(r => r.level)).toEqual(['trace'])
    expect(steps(records)).toHaveLength(2)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]![1]).toEqual({ kind: 'level', sessionId: 's' })
  })
})

describe('recorder — run links', () => {
  it('records resumedFrom, requestId, continuedFrom and branchedFrom on run-start', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store)
    const sessions = new InMemorySessionStore()
    const agent = createAgent('ag', asking('q?', sessions), {}, { observer: rec })

    // act
    const first = agent.run({}, { sessionId: 's', requestId: 'req-1' })
    await first
    const resumed = first.resume('yes', 'q1')
    await resumed
    const nextTurn = agent.run({}, { sessionId: 's', requestId: 'req-2' })
    await nextTurn
    const branchId = await sessions.branch('ag', 's', resumed.runId)
    const branched = agent.run({}, { sessionId: branchId })
    await branched
    await rec.flush()

    // assert
    const starts = runStarts(await traceOf(store, 's'))
    expect(starts.map(r => r.runId)).toEqual([first.runId, resumed.runId, nextTurn.runId])
    expect(starts[0]).not.toHaveProperty('resumedFrom')
    expect(starts[0]!.requestId).toBe('req-1')
    expect(starts[1]!.resumedFrom).toBe(first.runId)
    expect(starts[1]!.requestId).toBe('req-1')
    expect(starts[2]!.continuedFrom).toBe(resumed.runId)
    expect(starts[2]!.requestId).toBe('req-2')
    const branchStarts = runStarts(await traceOf(store, branchId))
    expect(branchStarts[0]!.branchedFrom).toEqual({ sessionId: 's', runId: resumed.runId })
  })
})

describe('recorder — content at level record', () => {
  it('keeps the update a step returned even when a later step mutates it in place', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store, { level: 'record' })
    const agent = createAgent('ag', linear({
      a: async () => ({ messages: ['m1'] }),
      b: async (s) => { (s['messages'] as string[]).push('m2'); return {} }, // as: a wrote a string array
    }), {}, { observer: rec })

    // act
    const outcome = await agent.run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    expect(outcome.state['messages']).toEqual(['m1', 'm2'])
    expect(steps(await traceOf(store, 's'))[0]!.update).toEqual({ messages: ['m1'] })
  })

  it('stores a Date as its JSON string', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store, { level: 'record' })
    const agent = createAgent('ag', linear({ a: async () => ({ at: new Date(0) }) }), {}, { observer: rec })

    // act
    await agent.run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    expect(steps(await traceOf(store, 's'))[0]!.update).toEqual({ at: '1970-01-01T00:00:00.000Z' })
  })

  it('keeps the step record but not the update when the update cannot be serialized, without reporting', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const onError = vi.fn()
    const rec = createRecorder(store, { level: 'record', onError })
    const agent = createAgent('ag', linear({ a: async () => ({ big: 1n }) }), {}, { observer: rec })

    // act
    const outcome = await agent.run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    expect(outcome.signal).toBe('done')
    const a = steps(await traceOf(store, 's'))[0]!
    expect(a.step).toBe('a')
    expect(a).not.toHaveProperty('update')
    expect(a.updateError).toMatch(/BigInt/)
    expect(onError).not.toHaveBeenCalled()
  })
})

describe('recorder — interrupts', () => {
  it('records the interrupt id without the prompt at level trace', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store, { level: 'trace' })
    const agent = createAgent('ag', asking({ question: 'q?' }), {}, { observer: rec })

    // act
    await agent.run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    const records = await traceOf(store, 's')
    const ask = steps(records)[0]!
    expect(ask.outcome).toBe('interrupt')
    expect(ask.next).toEqual({ kind: 'pause' })
    expect(ask.interrupt).toStrictEqual({ interruptId: 'q1' })
    expect(ofKind(records, 'run-end')[0]!.signal).toBe('$interrupt')
  })

  it('records the prompt at level record', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store, { level: 'record' })
    const agent = createAgent('ag', asking({ question: 'q?' }), {}, { observer: rec })

    // act
    await agent.run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    expect(steps(await traceOf(store, 's'))[0]!.interrupt).toStrictEqual({ interruptId: 'q1', prompt: { question: 'q?' } })
  })

  it('records no prompt and no promptError for a prompt JSON cannot represent', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store, { level: 'record' })
    const agent = createAgent('ag', asking(undefined), {}, { observer: rec })

    // act
    await agent.run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    expect(steps(await traceOf(store, 's'))[0]!.interrupt).toStrictEqual({ interruptId: 'q1' })
  })

  it('records promptError when the prompt cannot be serialized, without reporting', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const onError = vi.fn()
    const rec = createRecorder(store, { level: 'record', onError })
    const agent = createAgent('ag', asking({ big: 1n }), {}, { observer: rec })

    // act
    await agent.run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    const interrupt = steps(await traceOf(store, 's'))[0]!.interrupt!
    expect(interrupt.interruptId).toBe('q1')
    expect(interrupt).not.toHaveProperty('prompt')
    expect(interrupt.promptError).toMatch(/BigInt/)
    expect(onError).not.toHaveBeenCalled()
  })
})

describe('recorder — errors', () => {
  it('records a step error and the run-end error when no onError step handles it', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store)
    const agent = createAgent('ag', linear({ a: async () => { throw new TypeError('bad input') } }), {}, { observer: rec })

    // act
    await agent.run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    const records = await traceOf(store, 's')
    const a = steps(records)[0]!
    expect(a.outcome).toBe('error')
    expect(a.next).toEqual({ kind: 'pause' })
    expect(a.error).toEqual({ name: 'TypeError', message: 'bad input', stack: expect.any(String) })
    const end = ofKind(records, 'run-end')[0]!
    expect(end.signal).toBe('$error')
    expect(end.error).toEqual({ name: 'TypeError', message: 'bad input', stack: expect.any(String) })
  })

  it('records a run-end error that is not an Error as an Error with its text', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store)
    rec.onRunStart!(runCtx())

    // act
    rec.onRunEnd!(runCtx(), { signal: '$error', durationMs: 1, error: 'plain text' })
    await rec.flush()

    // assert
    expect(ofKind(await traceOf(store, 's'), 'run-end')[0]!.error).toStrictEqual({ name: 'Error', message: 'plain text' })
  })

  it('records the throw and the run-end of a run that rejects', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store)
    const agent = createAgent('ag', linear({ bRoute: () => 'unknown' }), {}, { observer: rec })

    // act
    await expect(agent.run({}, { sessionId: 's' })).rejects.toThrow()
    await rec.flush()

    // assert
    const records = await traceOf(store, 's')
    expect(steps(records)[1]!.next).toEqual({ kind: 'throw' })
    const end: RunEndRecord | undefined = ofKind(records, 'run-end')[0]
    expect(end).toBeDefined()
    expect(end!.error).toEqual(expect.objectContaining({ name: expect.any(String), message: expect.any(String) }))
  })
})

describe('recorder — forks', () => {
  it('records branch steps with their path, the fork node with its branches, and one seq per record', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store)
    const agent = createAgent('ag', twoBranch(), {}, { observer: rec })

    // act
    await agent.run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    const records = await traceOf(store, 's')
    expect(runStarts(records)).toHaveLength(1)
    expect(ofKind(records, 'run-end')).toHaveLength(1)
    const all = steps(records)
    expect(all.map(r => r.seq)).toEqual(all.map((_r, i) => i))
    const named = (name: string): StepRecord => all.find(r => r.step === name)!
    expect(named('sx1').branchPath).toEqual(['x'])
    expect(named('sy2').branchPath).toEqual(['y'])
    expect(named('prep')).not.toHaveProperty('branchPath')
    expect(all.filter(r => r.branchPath?.[0] === 'x').map(r => r.step)).toEqual(['sx1', 'sx2'])
    expect(all.filter(r => r.branchPath?.[0] === 'y').map(r => r.step)).toEqual(['sy1', 'sy2'])
    expect(named('fan').fork).toEqual({
      branches: [
        { name: 'x', status: 'done', touchedKeys: ['xs'] },
        { name: 'y', status: 'done', touchedKeys: ['ys'] },
      ],
    })
  })
})

describe('recorder — debug patches', () => {
  it('records a setState between the steps it falls between, with its values at level record', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store, { level: 'record' })
    const dbg = createAgent('ag', linear(), {}, { observer: rec }).debug({}, { sessionId: 's' })
    await dbg.current
    await dbg.next()

    // act
    dbg.setState({ n: 5 })
    await dbg.continue()
    await rec.flush()

    // assert
    const records = (await traceOf(store, 's')).filter(r => r.kind === 'step' || r.kind === 'patch')
    expect(records.map(r => r.kind === 'step' ? `step:${r.step}` : `patch:${(r as PatchRecord).before}`)).toEqual(['step:a', 'patch:b', 'step:b']) // as: narrowed by kind
    const patch = records[1] as PatchRecord // as: checked by the line above
    expect(patch).toMatchObject({ seq: 1, keys: ['n'], patch: { n: 5 } })
    expect(patch).not.toHaveProperty('branchPath')
    expect(records.map(r => (r as StepRecord | PatchRecord).seq)).toEqual([0, 1, 2]) // as: only step and patch records are left
  })

  it('records only the keys at level trace', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store, { level: 'trace' })
    const dbg = createAgent('ag', linear(), {}, { observer: rec }).debug({}, { sessionId: 's' })
    await dbg.current
    await dbg.next()

    // act
    dbg.setState({ n: 5 })
    await dbg.continue()
    await rec.flush()

    // assert
    const patch = ofKind(await traceOf(store, 's'), 'patch')[0]!
    expect(patch.keys).toEqual(['n'])
    expect(patch).not.toHaveProperty('patch')
  })

  it('records patchError when the values cannot be serialized, without reporting', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const onError = vi.fn()
    const rec = createRecorder(store, { level: 'record', onError })
    const dbg = createAgent('ag', linear(), {}, { observer: rec }).debug({}, { sessionId: 's' })
    await dbg.current
    await dbg.next()

    // act
    dbg.setState({ big: 1n })
    await dbg.continue()
    await rec.flush()

    // assert
    const patch = ofKind(await traceOf(store, 's'), 'patch')[0]!
    expect(patch.keys).toEqual(['big'])
    expect(patch).not.toHaveProperty('patch')
    expect(patch.patchError).toMatch(/BigInt/)
    expect(onError).not.toHaveBeenCalled()
  })

  it('records a patch made in a branch with that branch\'s path', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store, { level: 'record' })
    const dbg = createAgent('ag', twoBranch(), {}, { observer: rec }).debug({}, { sessionId: 's' })
    await dbg.current
    await dbg.next()
    await dbg.stepInto()

    // act
    dbg.setState({ note: 'from-x' })
    await dbg.continueAll()
    await rec.flush()

    // assert
    expect(ofKind(await traceOf(store, 's'), 'patch')).toEqual([
      expect.objectContaining({ before: 'sx1', branchPath: ['x'], keys: ['note'], patch: { note: 'from-x' } }),
    ])
  })
})

describe('recorder — other events', () => {
  it('does not record events emitted by steps', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store, { level: 'record' })
    const agent = createAgent('ag', linear({
      a: async (_s, ctx) => { ctx.emit('custom', { a: 1 }); ctx.emit('llm.response', { usage: { input: 1 } }); return {} },
    }), {}, { observer: rec })

    // act
    await agent.run({}, { sessionId: 's' })
    await rec.flush()

    // assert
    expect((await traceOf(store, 's')).map(r => r.kind)).toEqual(['run-start', 'step', 'step', 'run-end'])
  })
})

describe('recorder — several agents', () => {
  it('keeps the records of two agents sharing a session id apart', async () => {
    // arrange
    const store = new InMemoryTraceStore()
    const rec = createRecorder(store)

    // act
    const r1 = createAgent('a1', linear(), {}, { observer: rec }).run({}, { sessionId: 's' })
    await r1
    const r2 = createAgent('a2', linear(), {}, { observer: rec }).run({}, { sessionId: 's' })
    await r2
    await rec.flush()

    // assert
    const one = await traceOf(store, 's', 'a1')
    const two = await traceOf(store, 's', 'a2')
    expect(one.length).toBeGreaterThan(0)
    expect(two.length).toBeGreaterThan(0)
    expect(one.every(r => r.agentId === 'a1' && (r as { runId?: string }).runId === r1.runId)).toBe(true) // as: gap records have no runId; none are expected here
    expect(two.every(r => r.agentId === 'a2' && (r as { runId?: string }).runId === r2.runId)).toBe(true) // as: same
  })
})

