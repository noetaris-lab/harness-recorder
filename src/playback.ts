import type { Cursor, FieldDefinition, SessionStore, StepSettledNext, StoredRun } from '@noetaris/harness'
import { domainOf, isForkCursor, jsonCopy, rebuildRun, scopeKey, type RunResult } from './rebuild.js'
import type { PatchRecord, RecordedError, RunEndRecord, RunStartRecord, StepRecord, TraceRecord, TraceStore } from './types.js'

/** Why a state cannot be rebuilt. */
export type UnknownReason =
  | 'trace-level'
  | 'no-initial-state'
  | 'update-error'
  | 'patch-error'
  | 'gap'
  | 'no-branch-state'
  | 'missing-fork-record'
  | 'missing-reducer'
  | 'reducer-error'

/** A rebuilt state, or why there is none. `values` leave out the framework keys (`$error`, `$interrupt`, `$interruptResponses`). */
export type StateView =
  | { readonly known: true; readonly values: Record<string, unknown> }
  | { readonly known: false; readonly reason: UnknownReason }

export interface PlaybackWarning {
  readonly kind:
    | 'gap'
    | 'final-state-mismatch'
    | 'version-mismatch'
    | 'version-unknown'
    | 'missing-reducer'
    | 'reducer-error'
    | 'unknown-record'
    | 'missing-run-start'
    | 'unmatched-patch'
  readonly runIndex?: number
  readonly stepIndex?: number
  readonly message: string
  readonly keys?: readonly string[]
}

/** One run of the session, from the trace, the session store, or both. */
export interface PlaybackRun {
  readonly index: number
  readonly runId: string
  /** Absent when the session store has no row for this run. */
  readonly stored?: {
    /** From the run's first row. */
    readonly initialState: Record<string, unknown>
    /** From the run's last row (a checkpoint or an answered interrupt adds a row). */
    readonly finalState: Record<string, unknown>
    readonly step?: StoredRun['step']
    /** `'running'`: the last row is a checkpoint, so the run did not settle in the store. `finalState` and `step` are that checkpoint's, and the run may have gone further. */
    readonly phase: StoredRun['phase']
    readonly signal?: string
    readonly rows: number
  }
  /** Absent when the run was not traced. */
  readonly level?: 'trace' | 'record'
  readonly version?: string
  readonly requestId?: string
  readonly resumedFrom?: string
  readonly continuedFrom?: string
  readonly branchedFrom?: { readonly sessionId: string; readonly runId: string }
  /** Absent when no run-end was recorded. */
  readonly end?: { readonly signal: string; readonly error?: RecordedError }
  /** Indexes into {@link Playback.steps}: `from` inclusive, `to` exclusive. */
  readonly steps: { readonly from: number; readonly to: number }
  /** Top-level patches with no step after them. */
  readonly trailingPatches: readonly PatchRecord[]
  /** Interrupt answers found in the run's later rows. */
  readonly answers: readonly { readonly interruptId: string; readonly response: unknown }[]
}

/** One step attempt, in session order. */
export interface PlaybackStep {
  readonly index: number
  readonly runIndex: number
  readonly seq: number
  readonly at: number
  readonly step: string
  readonly branchPath?: readonly string[]
  readonly outcome: 'ok' | 'error' | 'interrupt' | 'stopped'
  readonly durationMs: number
  readonly signal?: string
  readonly next: StepSettledNext
  readonly error?: RecordedError
  readonly interrupt?: { readonly interruptId: string; readonly prompt?: unknown; readonly promptError?: string }
  readonly fork?: {
    readonly branches: readonly { readonly name: string; readonly status: 'done' | 'paused'; readonly touchedKeys: readonly string[] }[]
  }
  readonly update?: unknown
  readonly updateError?: string
  /**
   * On a fork branch's step: the keys of its update whose value is not plain JSON data (it changes
   * in a JSON round trip, or cannot be written at all). The loop keeps no list of updates for such
   * a key in that branch, and a join folds the branch's whole value of it.
   */
  readonly nonJsonKeys?: readonly string[]
  /** Debug patches applied just before this step, in order. */
  readonly patchesBefore: readonly PatchRecord[]
  /** Records were lost just before this step. */
  readonly afterGap: boolean
  /** On an interrupted attempt that was answered. */
  readonly answer?: { readonly response: unknown }
  /** On the re-run of a step that was interrupted or stopped: the index of that earlier attempt. */
  readonly attemptOf?: number
}

/** A recorded session, ready to seek through. */
export interface Playback {
  readonly runs: readonly PlaybackRun[]
  readonly steps: readonly PlaybackStep[]
  readonly warnings: readonly PlaybackWarning[]
  /** The state step `index` saw (`before`) and left (`after`), in its own scope (`[]` top level, else its branch path). */
  stateAt(index: number): { readonly scope: readonly string[]; readonly before: StateView; readonly after: StateView }
}

export interface LoadPlaybackOptions {
  readonly traceStore: TraceStore
  /** Must implement `loadHistory`. */
  readonly sessionStore: SessionStore
  readonly agentId: string
  readonly sessionId: string
  /** The state schema given to `createHarness`, for its reducers. Without it every key is overwritten. */
  readonly schema?: Record<string, FieldDefinition<any>> // any: FieldDefinition<T> is invariant in T; a heterogeneous schema needs any
  /** Compared with each run's recorded version. */
  readonly version?: string
}

/** The session store cannot list a session's runs (`loadHistory`), which playback needs. */
export class PlaybackUnsupportedStoreError extends Error {
  constructor() {
    super('playback needs a session store with loadHistory (e.g. InMemorySessionStore, LocalFileSessionStore, the Postgres store); this store has none')
    this.name = 'PlaybackUnsupportedStoreError'
  }
}

const KINDS = new Set(['run-start', 'step', 'patch', 'run-end', 'gap'])

/** What the trace says about one run. */
interface TracedRun {
  start?: RunStartRecord
  end?: RunEndRecord
  items: (StepRecord | PatchRecord)[]
  firstAt: number
  /** A gap was seen; the next step of this run gets `afterGap`. */
  gapPending: boolean
}

/** Equal as JSON; values JSON cannot hold count as different. */
function sameJson(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

/**
 * Merges the run order of the session store (`stored`) with the trace's (`traced`). Runs in both
 * are anchors and keep their relative order; the runs only one source has, between two anchors, are
 * interleaved by start time (stored first on a tie). If the two orders disagree on an anchor, the
 * earlier start time goes first.
 */
function mergeOrders(stored: readonly string[], traced: readonly string[], startOf: (runId: string) => number): string[] {
  const inStored = new Set(stored)
  const inTraced = new Set(traced)
  const out: string[] = []
  const done = new Set<string>()
  const emit = (runId: string): void => { if (!done.has(runId)) { done.add(runId); out.push(runId) } }
  let i = 0
  let j = 0
  while (i < stored.length || j < traced.length) {
    const onlyStored: string[] = []
    const onlyTraced: string[] = []
    while (i < stored.length && (!inTraced.has(stored[i]!) || done.has(stored[i]!))) { if (!done.has(stored[i]!)) onlyStored.push(stored[i]!); i++ }
    while (j < traced.length && (!inStored.has(traced[j]!) || done.has(traced[j]!))) { if (!done.has(traced[j]!)) onlyTraced.push(traced[j]!); j++ }
    let a = 0
    let b = 0
    while (a < onlyStored.length || b < onlyTraced.length) {
      if (b >= onlyTraced.length || (a < onlyStored.length && startOf(onlyStored[a]!) <= startOf(onlyTraced[b]!))) emit(onlyStored[a++]!)
      else emit(onlyTraced[b++]!)
    }
    const s = stored[i]
    const t = traced[j]
    if (s !== undefined && t !== undefined) {
      if (s === t) { emit(s); i++; j++ }
      else if (startOf(s) <= startOf(t)) { emit(s); i++ }
      else { emit(t); j++ }
    } else if (s !== undefined) { emit(s); i++ }
    else if (t !== undefined) { emit(t); j++ }
  }
  return out
}

/** Every `$interruptResponses` entry in `state` and, recursively, in the paused branches of `cursor`. */
function responsesIn(state: Record<string, unknown>, cursor: Cursor | undefined, into: Map<string, unknown>): void {
  const own = state['$interruptResponses']
  if (own !== null && typeof own === 'object') for (const [id, response] of Object.entries(own)) into.set(id, response)
  if (!isForkCursor(cursor)) return
  for (const branch of cursor.branches) responsesIn(branch.state, branch.status === 'paused' ? branch.cursor : undefined, into)
}

/**
 * Loads a recorded session for playback: its runs from the trace store and the session store's
 * history, merged into one timeline whose states are rebuilt on demand, without running any step.
 */
export async function loadPlayback(options: LoadPlaybackOptions): Promise<Playback> {
  const { traceStore, sessionStore, agentId, sessionId } = options
  if (typeof sessionStore.loadHistory !== 'function') throw new PlaybackUnsupportedStoreError()
  const records = await traceStore.load(agentId, sessionId)
  const history = await sessionStore.loadHistory(agentId, sessionId)
  const schema = options.schema ?? {}
  const warnings: PlaybackWarning[] = []

  // ---- the trace, per run ----
  const traced = new Map<string, TracedRun>()
  /** Step records that follow a gap in their run. */
  const afterGap = new Set<TraceRecord>()
  let lastRunId: string | undefined
  let gapSeen = 0
  for (const record of records) {
    if (!KINDS.has(record.kind)) {
      warnings.push({ kind: 'unknown-record', message: `skipped a record of unknown kind "${String(record.kind)}"` })
      continue
    }
    if (record.kind === 'gap') { gapSeen++; continue }
    const runId = record.runId
    let run = traced.get(runId)
    if (run === undefined) {
      run = { items: [], firstAt: record.at, gapPending: false }
      traced.set(runId, run)
    }
    if (gapSeen > 0) {
      // A gap right before a run-start ends the previous run's records; otherwise it is inside this run.
      const owner = record.kind === 'run-start' && lastRunId !== undefined ? traced.get(lastRunId)! : run
      owner.gapPending = true
      for (let i = 0; i < gapSeen; i++) warnings.push({ kind: 'gap', message: 'records are missing here (dropped or lost by the recorder)' })
      gapSeen = 0
    }
    if (record.kind === 'run-start') run.start = record
    else if (record.kind === 'run-end') run.end = record
    else {
      if (record.kind === 'step' && run.gapPending) { afterGap.add(record); run.gapPending = false }
      run.items.push(record)
    }
    lastRunId = runId
  }
  if (gapSeen > 0) for (let i = 0; i < gapSeen; i++) warnings.push({ kind: 'gap', message: 'records are missing at the end of the trace' })

  // ---- the session store, per run ----
  const rows = new Map<string, StoredRun[]>()
  for (const row of history) rows.set(row.runId, [...(rows.get(row.runId) ?? []), row])

  // ---- runs in order: both sources are chronological, so merge them keeping each one's order ----
  const startOf = (runId: string): number => {
    const first = rows.get(runId)?.[0]
    if (first !== undefined) return Date.parse(first.startedAt)
    const t = traced.get(runId)!
    return t.start?.at ?? t.firstAt
  }
  const sorted = mergeOrders([...rows.keys()], [...traced.keys()], startOf)

  const runs: PlaybackRun[] = []
  const steps: PlaybackStep[] = []
  const inputs: Parameters<typeof rebuildRun>[0][] = []
  for (const [runIndex, runId] of sorted.entries()) {
    const t = traced.get(runId)
    const r = rows.get(runId)
    if (t !== undefined && t.start === undefined) {
      warnings.push({ kind: 'missing-run-start', runIndex, message: `run ${runId} has records but no run-start` })
    }
    const start = t?.start

    // steps of this run, patches attached to the next step of their scope
    const from = steps.length
    const pendingPatches = new Map<string, PatchRecord[]>()
    for (const item of [...(t?.items ?? [])].sort((a, b) => a.seq - b.seq)) {
      const key = scopeKey(item.branchPath)
      if (item.kind === 'patch') { pendingPatches.set(key, [...(pendingPatches.get(key) ?? []), item]); continue }
      const patchesBefore = pendingPatches.get(key) ?? []
      pendingPatches.delete(key)
      const index = steps.length
      for (const p of patchesBefore) {
        if (p.before !== item.step) warnings.push({ kind: 'unmatched-patch', runIndex, stepIndex: index, message: `a patch made before "${p.before}" is followed by "${item.step}"` })
      }
      const { kind: _kind, agentId: _a, sessionId: _s, runId: _r, ...fields } = item
      steps.push({ ...fields, index, runIndex, patchesBefore, afterGap: afterGap.has(item) })
    }
    let trailingPatches: PatchRecord[] = []
    for (const [key, patches] of pendingPatches) {
      if (key === '') { trailingPatches = patches; continue }
      for (const p of patches) warnings.push({ kind: 'unmatched-patch', runIndex, message: `a patch made before "${p.before}" in branch ${p.branchPath?.join('/')} has no step after it` })
    }

    // answers: responses in the last row that the first row did not have yet
    const answers: { interruptId: string; response: unknown }[] = []
    if (r !== undefined && r.length > 1) {
      const had = new Map<string, unknown>()
      const has = new Map<string, unknown>()
      responsesIn(r[0]!.finalState, r[0]!.step, had)
      responsesIn(r.at(-1)!.finalState, r.at(-1)!.step, has)
      for (const [interruptId, response] of has) if (!had.has(interruptId)) answers.push({ interruptId, response: jsonCopy(response) })
    }
    for (let i = from; i < steps.length; i++) {
      const st = steps[i]!
      const answer = st.interrupt !== undefined ? answers.find(a => a.interruptId === st.interrupt!.interruptId) : undefined
      if (answer !== undefined) steps[i] = { ...st, answer: { response: answer.response } }
    }

    runs.push({
      index: runIndex,
      runId,
      ...(r !== undefined ? {
        stored: {
          initialState: jsonCopy(r[0]!.initialState),
          finalState: jsonCopy(r.at(-1)!.finalState),
          ...(r.at(-1)!.step !== undefined ? { step: jsonCopy(r.at(-1)!.step) } : {}),
          phase: r.at(-1)!.phase,
          ...(r.at(-1)!.signal !== undefined ? { signal: r.at(-1)!.signal } : {}),
          rows: r.length,
        },
      } : {}),
      ...(start !== undefined ? { level: start.level } : {}),
      ...(start?.version !== undefined ? { version: start.version } : {}),
      ...(start?.requestId !== undefined ? { requestId: start.requestId } : {}),
      ...(start?.resumedFrom !== undefined ? { resumedFrom: start.resumedFrom } : {}),
      ...(start?.continuedFrom !== undefined ? { continuedFrom: start.continuedFrom } : {}),
      ...(start?.branchedFrom !== undefined ? { branchedFrom: start.branchedFrom } : {}),
      ...(t?.end !== undefined ? { end: { signal: t.end.signal, ...(t.end.error !== undefined ? { error: t.end.error } : {}) } } : {}),
      steps: { from, to: steps.length },
      trailingPatches,
      answers,
    })

    if (options.version !== undefined && start !== undefined) {
      if (start.version === undefined) warnings.push({ kind: 'version-unknown', runIndex, message: `run ${runId} was recorded without a version` })
      else if (start.version !== options.version) warnings.push({ kind: 'version-mismatch', runIndex, message: `run ${runId} was recorded with version ${start.version}, playback version is ${options.version}` })
    }
  }

  // re-runs of interrupted and stopped steps, and the rebuild inputs
  for (const run of runs) {
    let resume: Cursor | 'unknown' | undefined
    if (run.resumedFrom !== undefined) {
      const prev = runs.find(x => x.runId === run.resumedFrom)
      if (prev?.stored === undefined) resume = 'unknown'
      else if (isForkCursor(prev.stored.step)) resume = prev.stored.step
      if (prev !== undefined) {
        // A step that paused on an interrupt or was cut by a stop runs again in the next run.
        const paused = steps.slice(prev.steps.from, prev.steps.to).filter(s => s.outcome === 'interrupt' || s.outcome === 'stopped')
        for (const attempt of paused) {
          for (let i = run.steps.from; i < run.steps.to; i++) {
            const st = steps[i]!
            if (st.step === attempt.step && scopeKey(st.branchPath) === scopeKey(attempt.branchPath)) {
              steps[i] = { ...st, attemptOf: attempt.index }
              break
            }
          }
        }
      }
    }
    inputs.push({
      runIndex: run.index,
      steps: [],
      ...(run.level !== undefined ? { level: run.level } : {}),
      start: run.stored !== undefined ? run.stored.initialState : 'no-initial-state',
      ...(resume !== undefined ? { resume } : {}),
      trailingPatches: run.trailingPatches,
    })
  }
  const inputOf = (runIndex: number) => ({ ...inputs[runIndex]!, steps: steps.slice(runs[runIndex]!.steps.from, runs[runIndex]!.steps.to) })

  // ---- one replay per run: replay warnings, and the end-of-run check ----
  for (const run of runs) {
    const { end } = rebuildRun(inputOf(run.index), schema, warnings)
    // A gap no later step of the run picked up lost records at its end: the rebuilt end is not the real one.
    const trailingGap = traced.get(run.runId)?.gapPending === true
    // A last row that is a checkpoint is older than the run's end: there is nothing to compare it with.
    if (run.end === undefined || run.stored === undefined || run.stored.phase === 'running' || run.level !== 'record' || run.steps.from === run.steps.to || trailingGap) continue
    if (!end.known) continue
    const stored = domainOf(run.stored.finalState)
    const keys = [...new Set([...Object.keys(stored), ...Object.keys(end.values)])].filter(k => !sameJson(stored[k], end.values[k])).sort()
    if (keys.length > 0) {
      warnings.push({ kind: 'final-state-mismatch', runIndex: run.index, keys, message: `the rebuilt end state of run ${run.runId} differs from the stored one in ${keys.join(', ')}` })
    }
  }

  return {
    runs,
    steps,
    warnings,
    stateAt(index) {
      if (!Number.isInteger(index) || index < 0 || index >= steps.length) throw new RangeError(`no step ${index}: the playback has ${steps.length} steps`)
      const result: RunResult = rebuildRun(inputOf(steps[index]!.runIndex), schema, [], index)
      return result.views.get(index)!
    },
  }
}
