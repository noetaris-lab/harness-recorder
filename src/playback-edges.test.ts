import { describe, it, expect } from 'vitest'
import type { SessionStore, StoredRun } from '@noetaris/harness'
import { loadPlayback, type Playback, type TraceRecord, type TraceStore } from './index.js'

// -----------------------------------------------------------------------
// Hand-built sources
// -----------------------------------------------------------------------

const base = { agentId: 'ag', sessionId: 's' }
let clock = 1_000

const runStart = (runId: string, extra: Record<string, unknown> = {}): TraceRecord =>
  ({ ...base, at: clock++, kind: 'run-start', runId, level: 'record', ...extra }) as TraceRecord // as: test builder; extra holds valid optional fields
const step = (runId: string, seq: number, name: string, extra: Record<string, unknown> = {}): TraceRecord =>
  ({ ...base, at: clock++, kind: 'step', runId, seq, step: name, outcome: 'ok', durationMs: 1, next: { kind: 'end' }, ...extra }) as TraceRecord // as: test builder
const patch = (runId: string, seq: number, before: string, extra: Record<string, unknown> = {}): TraceRecord =>
  ({ ...base, at: clock++, kind: 'patch', runId, seq, before, keys: Object.keys((extra['patch'] as object | undefined) ?? {}), ...extra }) as TraceRecord // as: test builder
const runEnd = (runId: string, signal = 'done'): TraceRecord => ({ ...base, at: clock++, kind: 'run-end', runId, signal, durationMs: 1 })
const gap = (): TraceRecord => ({ ...base, at: clock++, kind: 'gap', dropped: { bufferFull: 1, storeError: 0 } })

function row(runId: string, initialState: Record<string, unknown>, finalState: Record<string, unknown>, extra: Partial<StoredRun> = {}): StoredRun {
  const t = new Date(clock++).toISOString()
  return { ...base, runId, version: 0, startedAt: t, settledAt: t, phase: 'completed', initialState, finalState, ...extra }
}

function sources(records: TraceRecord[], rows: StoredRun[]): { traceStore: TraceStore; sessionStore: SessionStore } {
  return {
    traceStore: { append: async () => {}, load: async () => records },
    sessionStore: { load: async () => rows.at(-1) ?? null, save: async () => {}, loadHistory: async () => rows },
  }
}

async function play(records: TraceRecord[], rows: StoredRun[], extra: { version?: string } = {}): Promise<Playback> {
  return loadPlayback({ ...sources(records, rows), agentId: 'ag', sessionId: 's', ...extra })
}

// -----------------------------------------------------------------------
// Unknown state, warnings
// -----------------------------------------------------------------------

describe('loadPlayback — gaps and patches', () => {
  it('flags the step after a gap, loses the state from there to the run end, and knows the next run', async () => {
    // arrange
    const records = [
      runStart('r1'), step('r1', 0, 'a', { update: { n: 1 } }), gap(), step('r1', 2, 'c', { update: { n: 3 } }), runEnd('r1'),
      runStart('r2'), step('r2', 0, 'a', { update: { n: 1 } }), runEnd('r2'),
    ]
    const rows = [row('r1', {}, { n: 3 }), row('r2', { n: 3 }, { n: 1 })]

    // act
    const pb = await play(records, rows)

    // assert
    expect(pb.steps.map(s => s.afterGap)).toEqual([false, true, false])
    expect(pb.stateAt(0).after).toEqual({ known: true, values: { n: 1 } })
    expect(pb.stateAt(1).before).toEqual({ known: false, reason: 'gap' })
    expect(pb.stateAt(2).before).toEqual({ known: true, values: { n: 3 } })
    expect(pb.warnings.map(w => w.kind)).toEqual(['gap'])
  })

  it('does not compare the end state of a run whose last records were lost', async () => {
    const rows = [row('r1', {}, { n: 2 }), row('r2', { n: 2 }, { n: 5 })]
    const records = [
      runStart('r1'), step('r1', 0, 'a', { update: { n: 1 } }), gap(), runEnd('r1'),
      runStart('r2'), step('r2', 0, 'a', { update: { n: 3 } }), gap(),
      runStart('r3'),
    ]
    const pb = await play(records, rows)
    expect(pb.warnings.map(w => w.kind)).toEqual(['gap', 'gap'])
  })

  it('loses the state after a patch recorded without its values', async () => {
    const records = [runStart('r1'), step('r1', 0, 'a', { update: { n: 1 } }), patch('r1', 1, 'b', { keys: ['n'] }), step('r1', 2, 'b', { update: {} }), runEnd('r1')]
    const pb = await play(records, [row('r1', {}, { n: 5 })])
    expect(pb.stateAt(0).after.known).toBe(true)
    expect(pb.stateAt(1).before).toEqual({ known: false, reason: 'patch-error' })
  })

  it('warns about a patch whose step does not follow it, and keeps it on the next step of its scope', async () => {
    // arrange
    const records = [
      runStart('r1'), step('r1', 0, 'a', { update: { n: 1 } }),
      patch('r1', 1, 'x', { patch: { n: 9 } }), step('r1', 2, 'y', { update: {} }),
      patch('r1', 3, 'gone', { patch: { m: 1 }, branchPath: ['q'] }),
      runEnd('r1'),
    ]

    // act
    const pb = await play(records, [row('r1', {}, { n: 9 })])

    // assert
    expect(pb.steps[1]!.patchesBefore.map(p => p.before)).toEqual(['x'])
    expect(pb.stateAt(1).before).toEqual({ known: false, reason: 'patch-error' })
    expect(pb.warnings.filter(w => w.kind === 'unmatched-patch')).toHaveLength(2)
    expect(pb.runs[0]!.trailingPatches).toEqual([])
  })

  it('applies a trailing top-level patch before the end-of-run check', async () => {
    const records = [runStart('r1'), step('r1', 0, 'a', { update: { n: 1 } }), patch('r1', 1, 'b', { patch: { n: 7 } }), runEnd('r1', '$stopped')]
    const pb = await play(records, [row('r1', {}, { n: 7 }, { phase: 'paused', step: 'b' })])
    expect(pb.runs[0]!.trailingPatches.map(p => p.patch)).toEqual([{ n: 7 }])
    expect(pb.warnings).toEqual([])
  })
})

describe('loadPlayback — missing pieces', () => {
  it('loses the branch states of a resumed fork when the previous run left no cursor', async () => {
    // arrange
    const fork = { branches: [{ name: 'x', status: 'done', touchedKeys: ['xs'] }] }
    const records = [
      runStart('r1'), step('r1', 0, 'fan', { outcome: 'interrupt', next: { kind: 'pause' } }), runEnd('r1', '$interrupt'),
      runStart('r2', { resumedFrom: 'r1' }), step('r2', 0, 'sx', { branchPath: ['x'], update: { xs: [1] } }), step('r2', 1, 'fan', { fork }), runEnd('r2'),
    ]
    const rows = [row('r2', {}, { xs: [1] })]

    // act
    const pb = await play(records, rows)

    // assert
    const sx = pb.steps.find(s => s.step === 'sx')!
    const fan2 = pb.steps.filter(s => s.step === 'fan')[1]!
    expect(pb.stateAt(sx.index).before).toEqual({ known: false, reason: 'no-branch-state' })
    expect(pb.stateAt(fan2.index).after).toEqual({ known: false, reason: 'no-branch-state' })
  })

  it('loses the state after branch records whose fork record is missing', async () => {
    const records = [
      runStart('r1'), step('r1', 0, 'prep', { update: { n: 1 } }),
      step('r1', 1, 'sx', { branchPath: ['x'], update: { xs: [1] } }),
      step('r1', 3, 'merge', { update: {} }), runEnd('r1'),
    ]
    const pb = await play(records, [row('r1', {}, { n: 1, xs: [1] })])
    const merge = pb.steps.find(s => s.step === 'merge')!
    expect(pb.stateAt(merge.index).before).toEqual({ known: false, reason: 'missing-fork-record' })
  })

  it('skips records of an unknown kind and keeps steps of a run with no run-start', async () => {
    // arrange
    const rows = [row('r1', {}, { n: 1 })]
    const records = [
      runStart('r1'), { ...base, at: clock++, kind: 'future-thing', runId: 'r1' } as unknown as TraceRecord, // as: a record kind from a newer recorder
      step('r1', 0, 'a', { update: { n: 1 } }), runEnd('r1'),
      step('r2', 0, 'a', { update: { n: 2 } }),
    ]

    // act
    const pb = await play(records, rows)

    // assert
    expect(pb.runs.map(r => r.runId)).toEqual(['r1', 'r2'])
    expect(pb.stateAt(0).after).toEqual({ known: true, values: { n: 1 } })
    expect(pb.warnings.map(w => w.kind).sort()).toEqual(['missing-run-start', 'unknown-record'])
  })
})

describe('loadPlayback — versions', () => {
  const session = () => [
    [runStart('r1', { version: 'v1' }), step('r1', 0, 'a', { update: { n: 1 } }), runEnd('r1'),
     runStart('r2'), step('r2', 0, 'a', { update: { n: 2 } }), runEnd('r2'),
     runStart('r3', { version: 'v2' }), step('r3', 0, 'a', { update: { n: 3 } }), runEnd('r3')],
    [row('r1', {}, { n: 1 }), row('r2', { n: 1 }, { n: 2 }), row('r3', { n: 2 }, { n: 3 })],
  ] as const

  it('warns per run about a different or a missing version, and still rebuilds', async () => {
    const [records, rows] = session()
    const pb = await play([...records], [...rows], { version: 'v2' })
    expect(pb.warnings.map(w => [w.kind, w.runIndex])).toEqual([['version-mismatch', 0], ['version-unknown', 1]])
    expect(pb.steps.map((_s, i) => pb.stateAt(i).after.known)).toEqual([true, true, true])
  })

  it('does not check versions when none is given', async () => {
    const [records, rows] = session()
    const pb = await play([...records], [...rows])
    expect(pb.warnings).toEqual([])
  })
})

describe('loadPlayback — store values', () => {
  it('compares the stored states as JSON, so live Date objects do not mismatch', async () => {
    const when = new Date(0)
    const records = [runStart('r1'), step('r1', 0, 'a', { update: { at: when.toISOString() } }), runEnd('r1')]
    const pb = await play(records, [row('r1', { since: when }, { since: when, at: when })])
    expect(pb.warnings).toEqual([])
    expect(pb.stateAt(0).after).toEqual({ known: true, values: { since: when.toISOString(), at: when.toISOString() } })
  })
})

describe('loadPlayback — rarer paths', () => {
  it('replays branch records left at the end of a run with no fork record, from the state before them', async () => {
    const rows = [row('r1', {}, { n: 1 }, { phase: 'paused', step: 'fan' })]
    const records = [runStart('r1'), step('r1', 0, 'prep', { update: { n: 1 } }), step('r1', 1, 'sx', { branchPath: ['x'], update: { xs: [1] } }), runEnd('r1', '$stopped')]
    const pb = await play(records, rows)
    const sx = pb.steps.find(s => s.step === 'sx')!
    expect(pb.stateAt(sx.index)).toEqual({ scope: ['x'], before: { known: true, values: { n: 1 } }, after: { known: true, values: { n: 1, xs: [1] } } })
    expect(pb.warnings).toEqual([])
  })

  it('loses the state after a fork whose fold reducer throws', async () => {
    // arrange
    const rows = [row('r1', {}, { shared: [] })]
    const fork = { branches: [{ name: 'x', status: 'done', touchedKeys: ['shared'] }, { name: 'y', status: 'done', touchedKeys: ['shared'] }] }
    const records = [
      runStart('r1'),
      patch('r1', 0, 'sx', { branchPath: ['x'], patch: { shared: ['x'] } }), step('r1', 1, 'sx', { branchPath: ['x'], update: {} }),
      patch('r1', 2, 'sy', { branchPath: ['y'], patch: { shared: ['y'] } }), step('r1', 3, 'sy', { branchPath: ['y'], update: {} }),
      step('r1', 4, 'fan', { fork }), runEnd('r1'),
    ]
    const schema = { shared: { reduce: () => { throw new Error('fold broke') } } } as never // as: a minimal FieldDefinition-shaped schema

    // act
    const pb = await loadPlayback({ ...sources(records, rows), agentId: 'ag', sessionId: 's', schema })

    // assert
    const fan = pb.steps.find(s => s.step === 'fan')!
    expect(pb.stateAt(fan.index).after).toEqual({ known: false, reason: 'reducer-error' })
    expect(pb.warnings.map(w => w.kind)).toEqual(['reducer-error'])
  })

  it('puts the earlier run first when the two sources disagree on the order', async () => {
    const rows = [row('r1', {}, { n: 1 }), row('r2', { n: 1 }, { n: 2 })]
    const records = [
      runStart('r2'), step('r2', 0, 'a', { update: { n: 2 } }), runEnd('r2'),
      runStart('r1'), step('r1', 0, 'a', { update: { n: 1 } }), runEnd('r1'),
    ]
    const pb = await play(records, rows)
    expect(pb.runs.map(r => r.runId)).toEqual(['r1', 'r2'])
    expect(pb.steps.map(s => s.runIndex)).toEqual([0, 1])
  })

  it('reports a stored value JSON cannot hold as a difference, without failing', async () => {
    const pb = await play([runStart('r1'), step('r1', 0, 'a', { update: { n: 1 } }), runEnd('r1')], [row('r1', {}, { n: 1, big: 1n })])
    expect(pb.warnings).toEqual([expect.objectContaining({ kind: 'final-state-mismatch', keys: ['big'] })])
  })
})
