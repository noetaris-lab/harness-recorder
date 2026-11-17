import type { Cursor, FieldDefinition, ForkCursor } from '@noetaris/harness'
import type { PlaybackStep, PlaybackWarning, StateView, UnknownReason } from './playback.js'

type State = Record<string, unknown>
type Schema = Record<string, FieldDefinition<any>> // any: FieldDefinition<T> is invariant in T; a heterogeneous schema needs any

/** A state being rebuilt: known values (owned, safe to change) or the reason they are lost. */
type Cur = { readonly known: true; readonly values: State } | { readonly known: false; readonly reason: UnknownReason }

/** The keys the loop manages itself; never part of the rebuilt values. */
const FRAMEWORK_KEYS = new Set(['$error', '$interrupt', '$interruptResponses'])

const copy = <T>(value: T): T => structuredClone(value)

/** A JSON copy, so stored states compare like recorded ones; a value JSON cannot hold (a store keeping live objects) is copied as is. */
export function jsonCopy<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T // as: a JSON copy keeps the shape
  } catch {
    return structuredClone(value)
  }
}

/** A JSON copy of `state` without framework keys. */
export function domainOf(state: State): State {
  const out: State = {}
  for (const [key, value] of Object.entries(state)) if (!FRAMEWORK_KEYS.has(key)) out[key] = value
  return jsonCopy(out)
}

export const isForkCursor = (cursor: Cursor | undefined): cursor is ForkCursor =>
  typeof cursor === 'object' && cursor !== null && cursor.kind === 'fork'

/**
 * What a branch wrote, tracked like the loop tracks it: every key it wrote, and for the keys with a
 * reducer the updates a join folds. A key in `touched` with no entry in `writes` has no such list.
 */
interface Track {
  readonly touched: Set<string>
  readonly writes: Map<string, unknown[]>
}

/** Notes a write of `key` on `track`: `updates` are what a join folds, `undefined` when no list of updates describes the write. */
function recordWrite(track: Track | undefined, key: string, updates: readonly unknown[] | undefined): void {
  if (track === undefined) return
  if (updates === undefined) track.writes.delete(key)
  else if (!track.touched.has(key)) track.writes.set(key, [...updates])
  else track.writes.get(key)?.push(...updates)
  track.touched.add(key)
}

const lost = (reason: UnknownReason): Cur => ({ known: false, reason })
const view = (cur: Cur): StateView => (cur.known ? { known: true, values: copy(cur.values) } : cur)
/** One string per scope (`[]` is the top level). */
export const scopeKey = (path: readonly string[] | undefined): string => (path ?? []).join('\u0000')

/** What a run's rebuild needs. */
export interface RunInput {
  readonly runIndex: number
  readonly steps: readonly PlaybackStep[]
  readonly level?: 'trace' | 'record'
  /** The run's start state (JSON, framework keys still in), or why there is none. */
  readonly start: State | UnknownReason
  /** The cursor this run resumes from (the previous run's last row), or why it is unknown; absent when the run does not resume. */
  readonly resume?: Cursor | 'unknown'
  readonly trailingPatches: readonly { readonly patch?: Record<string, unknown> }[]
}

export interface RunResult {
  /** Per global step index. */
  readonly views: Map<number, { readonly scope: readonly string[]; readonly before: StateView; readonly after: StateView }>
  /** The top-level state at the run's end, trailing patches applied. */
  readonly end: Cur
}

/**
 * Replays one run from its start state: applies each step's update (reducers from `schema`),
 * debug patches (overwrite), and fork folds, recording the state each step saw and left.
 * Reports replay failures (missing or throwing reducers) into `warnings`.
 */
export function rebuildRun(run: RunInput, schema: Schema, warnings: PlaybackWarning[], want?: number): RunResult {
  const views: RunResult['views'] = new Map()
  /** Views are built for step `want` only (copying state at every step would make a replay quadratic). */
  const wanted = (step: PlaybackStep): boolean => step.index === want
  const start: Cur = typeof run.start === 'string' ? lost(run.start) : { known: true, values: domainOf(run.start) }

  if (run.level === 'trace') {
    run.steps.forEach((step, i) => {
      if (!wanted(step)) return
      const before = i === 0 ? start : lost('trace-level')
      views.set(step.index, { scope: step.branchPath ?? [], before: view(before), after: view(lost('trace-level')) })
    })
    return { views, end: lost('trace-level') }
  }

  function warn(kind: PlaybackWarning['kind'], step: PlaybackStep, message: string): void {
    warnings.push({ kind, runIndex: run.runIndex, stepIndex: step.index, message })
  }

  function applyUpdate(cur: Cur, step: PlaybackStep, track: Track | undefined): Cur {
    if (!cur.known) return cur
    if (step.updateError !== undefined) return lost('update-error')
    if (step.update === undefined) return cur
    const values = cur.values
    for (const [key, value] of Object.entries(copy(step.update) as State)) { // as: an update is a JSON object
      if (FRAMEWORK_KEYS.has(key)) continue
      const reduce = schema[key]?.reduce
      if (reduce === undefined) { values[key] = value; recordWrite(track, key, undefined); continue }
      // Noted first, as a copy: a reducer may keep the update and change it later.
      recordWrite(track, key, [copy(value)])
      try {
        values[key] = reduce(values[key], value)
      } catch (err) {
        warn('reducer-error', step, `reducer of "${key}" threw: ${err instanceof Error ? err.message : String(err)}`)
        return lost('reducer-error')
      }
    }
    // The loop keeps no list of updates for a key that got an update that is not plain JSON data.
    for (const key of step.nonJsonKeys ?? []) recordWrite(track, key, undefined)
    return cur
  }

  function applyPatches(cur: Cur, step: PlaybackStep, track: Track | undefined): Cur {
    if (step.patchesBefore.length === 0 || !cur.known) return cur
    for (const patch of step.patchesBefore) {
      if (patch.patch === undefined || patch.before !== step.step) return lost('patch-error')
      Object.assign(cur.values, copy(patch.patch))
      for (const key of Object.keys(patch.patch)) recordWrite(track, key, undefined)
    }
    return cur
  }

  /**
   * Replays the steps of one scope (`path`), starting from `state`. Records of deeper scopes are
   * collected until the step of this scope that ends their fork; `resume` is the fork cursor this
   * scope continues from, used by its first fork node. `track` collects what the scope wrote when
   * it is a branch whose fork will be folded.
   */
  function replayScope(path: readonly string[], steps: readonly PlaybackStep[], state: Cur, resume: Cursor | 'unknown' | undefined, track?: Track): Cur {
    let cur = state
    let pending: PlaybackStep[] = []
    let firstOwn = true
    const own = scopeKey(path)

    for (const step of steps) {
      if (scopeKey(step.branchPath) !== own) { pending.push(step); continue }

      let before: Cur = step.afterGap ? lost('gap') : applyPatches(cur, step, track)
      let beforeView: StateView | undefined
      let after: Cur
      const isFirst = firstOwn
      firstOwn = false

      if (pending.length > 0 || step.fork !== undefined) {
        const branchSteps = pending
        pending = []
        if (step.fork === undefined && step.outcome !== 'error') {
          // Branch records with no fork record to fold them: the fold is lost.
          replayOrphans(path, branchSteps, before)
          before = before.known ? lost('missing-fork-record') : before
          if (wanted(step)) beforeView = view(before)
          after = before
        } else {
          if (wanted(step)) beforeView = view(before)
          after = replayFork(path, step, branchSteps, before, isFirst ? resume : undefined, track)
        }
      } else {
        // `before` is not used again, so the update is applied to it in place.
        if (wanted(step)) beforeView = view(before)
        after = applyUpdate(before, step, track)
      }

      if (beforeView !== undefined) views.set(step.index, { scope: path, before: beforeView, after: view(after) })
      cur = after
    }
    if (pending.length > 0) replayOrphans(path, pending, cur)
    return cur
  }

  /** Branch records whose fork never settled in this run: replay each branch from a copy of `state`, for their views only. */
  function replayOrphans(path: readonly string[], steps: readonly PlaybackStep[], state: Cur): void {
    const names = [...new Set(steps.map(s => s.branchPath![path.length]!))]
    for (const name of names) {
      const branchPath = [...path, name]
      replayScope(branchPath, steps.filter(s => s.branchPath![path.length] === name), state.known ? { known: true, values: copy(state.values) } : state, undefined)
    }
  }

  /**
   * Replays the branches of fork node `node` from `outer`, then folds them like the loop does: a key
   * one branch wrote takes that branch's value, a key several branches wrote gets each branch's
   * updates folded in. What the fork wrote is noted on `enclosing`, the track of the branch it is in.
   */
  function replayFork(path: readonly string[], node: PlaybackStep, steps: readonly PlaybackStep[], outer: Cur, resume: Cursor | 'unknown' | undefined, enclosing: Track | undefined): Cur {
    const prior = isForkCursor(resume) && resume.fork === node.step ? resume : undefined
    const noBranchState = resume === 'unknown'
    const names = node.fork?.branches.map(b => b.name) ?? [...new Set(steps.map(s => s.branchPath![path.length]!))]

    const ends = new Map<string, Cur>()
    const tracks = new Map<string, Track>()
    for (const name of names) {
      const branchPath = [...path, name]
      const own = steps.filter(s => s.branchPath![path.length] === name)
      const saved = prior?.branches.find(b => b.name === name)
      let start: Cur
      if (noBranchState) start = lost('no-branch-state')
      else if (saved !== undefined) start = { known: true, values: domainOf(saved.state) }
      else start = outer.known ? { known: true, values: copy(outer.values) } : outer
      const nestedResume = saved?.status === 'paused' && isForkCursor(saved.cursor) ? saved.cursor : undefined
      // A saved branch goes on from what it had written when it was saved.
      const track: Track = {
        touched: new Set(saved?.touchedKeys ?? []),
        writes: new Map(Object.entries(saved?.writes ?? {}).map(([key, updates]) => [key, jsonCopy([...updates])])),
      }
      tracks.set(name, track)
      ends.set(name, saved?.status === 'done' ? start : replayScope(branchPath, own, start, nestedResume, track))
    }

    if (noBranchState) return lost('no-branch-state')
    const fork = node.fork
    if (node.outcome !== 'ok' || fork === undefined || fork.branches.some(b => b.status !== 'done')) return outer
    if (!outer.known) return outer
    const values = copy(outer.values)
    const owners = new Map<string, number>()
    for (const b of fork.branches) for (const key of b.touchedKeys) owners.set(key, (owners.get(key) ?? 0) + 1)
    for (const b of fork.branches) {
      const end = ends.get(b.name)!
      if (!end.known) return end
      for (const key of b.touchedKeys) {
        if (FRAMEWORK_KEYS.has(key)) continue
        const reduce = schema[key]?.reduce
        const written = tracks.get(b.name)?.writes.get(key)
        if (owners.get(key)! > 1) {
          if (reduce === undefined) {
            warn('missing-reducer', node, `"${key}" is written by several branches of "${node.step}" but the schema has no reducer for it`)
            return lost('missing-reducer')
          }
          // A key without a list of updates gives the branch's whole value as one update.
          const updates = written ?? [end.values[key]]
          try {
            for (const update of updates) values[key] = reduce(values[key], copy(update))
          } catch (err) {
            warn('reducer-error', node, `reducer of "${key}" threw: ${err instanceof Error ? err.message : String(err)}`)
            return lost('reducer-error')
          }
          // A branch folded whole leaves the enclosing branch without a list too, as in the loop.
          recordWrite(enclosing, key, written !== undefined ? jsonCopy(written) : undefined)
        } else {
          values[key] = copy(end.values[key])
          recordWrite(enclosing, key, reduce !== undefined ? written : undefined)
        }
      }
    }
    return { known: true, values }
  }

  let end = replayScope([], run.steps, start, run.resume)
  for (const patch of run.trailingPatches) {
    if (!end.known) break
    if (patch.patch === undefined) { end = lost('patch-error'); break }
    Object.assign(end.values, copy(patch.patch))
  }
  return { views, end }
}
