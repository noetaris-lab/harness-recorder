import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalFileTraceStore, type TraceRecord } from './index.js'

const step = (agentId: string, sessionId: string, seq: number): TraceRecord => ({
  kind: 'step', agentId, sessionId, at: 0, runId: 'r', seq, step: `s${seq}`, outcome: 'ok', durationMs: 1, next: { kind: 'end' },
})

let root: string
let dir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'trace-store-'))
  dir = join(root, 'traces')
  await mkdir(dir)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** Every path under `base`, relative, directories ending in '/'. */
async function tree(base: string): Promise<string[]> {
  const entries = await readdir(base, { recursive: true, withFileTypes: true })
  return entries
    .map(e => join(e.parentPath, e.name).slice(base.length + 1) + (e.isDirectory() ? '/' : ''))
    .sort()
}

describe('LocalFileTraceStore — layout', () => {
  it('writes {dir}/{agentId}/{sessionId}.jsonl, one record per line, creating the agent directory', async () => {
    // arrange
    const store = new LocalFileTraceStore({ dir })

    // act
    await store.append('agent', 'sess', [step('agent', 'sess', 0), step('agent', 'sess', 1)])

    // assert
    expect(await tree(dir)).toEqual(['agent/', 'agent/sess.jsonl'])
    const lines = (await readFile(join(dir, 'agent', 'sess.jsonl'), 'utf8')).split('\n').filter(l => l.length > 0)
    expect(lines.map(l => JSON.parse(l))).toEqual([step('agent', 'sess', 0), step('agent', 'sess', 1)])
  })

  it('round-trips appends in order, also through a new store instance, and returns [] for an unknown session', async () => {
    // arrange
    const store = new LocalFileTraceStore({ dir })

    // act
    await store.append('ag', 's', [step('ag', 's', 0)])
    await store.append('ag', 's', [step('ag', 's', 1), step('ag', 's', 2)])

    // assert
    const expected = [step('ag', 's', 0), step('ag', 's', 1), step('ag', 's', 2)]
    expect(await store.load('ag', 's')).toEqual(expected)
    expect(await new LocalFileTraceStore({ dir }).load('ag', 's')).toEqual(expected)
    expect(await store.load('ag', 'unknown')).toEqual([])
    expect(await store.load('nobody', 's')).toEqual([])
  })

  it('keeps (a_b, c) and (a, b_c) in different files', async () => {
    // arrange
    const store = new LocalFileTraceStore({ dir })

    // act
    await store.append('a_b', 'c', [step('a_b', 'c', 0)])
    await store.append('a', 'b_c', [step('a', 'b_c', 0)])

    // assert
    expect(await store.load('a_b', 'c')).toEqual([step('a_b', 'c', 0)])
    expect(await store.load('a', 'b_c')).toEqual([step('a', 'b_c', 0)])
  })
})

describe('LocalFileTraceStore — id encoding', () => {
  it('encodes hostile agent ids to exact names inside dir', async () => {
    // arrange
    const store = new LocalFileTraceStore({ dir })

    // act
    for (const agentId of ['.', '..', '.hidden']) await store.append(agentId, 's', [step(agentId, 's', 0)])

    // assert
    expect(await tree(root)).toEqual([
      'traces/',
      'traces/%2E/', 'traces/%2E/s.jsonl',
      'traces/%2E./', 'traces/%2E./s.jsonl',
      'traces/%2Ehidden/', 'traces/%2Ehidden/s.jsonl',
    ].sort())
    for (const agentId of ['.', '..', '.hidden']) expect(await store.load(agentId, 's')).toEqual([step(agentId, 's', 0)])
  })

  it('encodes hostile session ids to exact file names', async () => {
    // arrange
    const store = new LocalFileTraceStore({ dir })
    const ids: [string, string][] = [
      ['a/b', 'a%2Fb.jsonl'],
      ['a\\b', 'a%5Cb.jsonl'],
      ['x:y', 'x%3Ay.jsonl'],
      ['100%', '100%25.jsonl'],
      ['a*b', 'a%2Ab.jsonl'],
      ['t\u0001', 't%01.jsonl'],
      ['../x', '%2E.%2Fx.jsonl'],
    ]

    // act
    for (const [id] of ids) await store.append('ag', id, [step('ag', id, 0)])

    // assert
    expect(await tree(root)).toEqual(['traces/', 'traces/ag/', ...ids.map(([, file]) => `traces/ag/${file}`)].sort())
    for (const [id] of ids) expect(await store.load('ag', id)).toEqual([step('ag', id, 0)])
  })

  it('keeps a/b and the literal id a%2Fb apart', async () => {
    // arrange
    const store = new LocalFileTraceStore({ dir })

    // act
    await store.append('ag', 'a/b', [step('ag', 'a/b', 0)])
    await store.append('ag', 'a%2Fb', [step('ag', 'a%2Fb', 0)])

    // assert
    expect(await store.load('ag', 'a/b')).toEqual([step('ag', 'a/b', 0)])
    expect(await store.load('ag', 'a%2Fb')).toEqual([step('ag', 'a%2Fb', 0)])
  })

  it('keeps readable ids as they are', async () => {
    // arrange
    const store = new LocalFileTraceStore({ dir })

    // act
    await store.append('trợ-lý', 'phiên 1', [step('trợ-lý', 'phiên 1', 0)])
    await store.append('trợ-lý', 'support_bot', [step('trợ-lý', 'support_bot', 0)])
    await store.append('trợ-lý', 'v1.2', [step('trợ-lý', 'v1.2', 0)])

    // assert
    expect(await tree(dir)).toEqual(['trợ-lý/', 'trợ-lý/phiên 1.jsonl', 'trợ-lý/support_bot.jsonl', 'trợ-lý/v1.2.jsonl'].sort())
  })
})

describe('LocalFileTraceStore — edge cases', () => {
  it('creates nothing for an empty append', async () => {
    // arrange
    const store = new LocalFileTraceStore({ dir })

    // act
    await store.append('ag', 's', [])

    // assert
    expect(await tree(dir)).toEqual([])
    expect(await store.load('ag', 's')).toEqual([])
  })

  it('rejects when the session file cannot be read for a reason other than a missing file', async () => {
    // arrange
    const store = new LocalFileTraceStore({ dir })
    await mkdir(join(dir, 'ag', 's.jsonl'), { recursive: true })

    // act / assert
    await expect(store.load('ag', 's')).rejects.toThrow(/EISDIR/)
  })
})

describe('LocalFileTraceStore — damaged files', () => {
  it('skips a torn last line', async () => {
    // arrange
    const store = new LocalFileTraceStore({ dir })
    await store.append('ag', 's', [step('ag', 's', 0)])
    await writeFile(join(dir, 'ag', 's.jsonl'), JSON.stringify(step('ag', 's', 0)) + '\n{"kind":"st', 'utf8')

    // act
    const records = await store.load('ag', 's')

    // assert
    expect(records).toEqual([step('ag', 's', 0)])
  })

  it('rejects on a broken line in the middle', async () => {
    // arrange
    const store = new LocalFileTraceStore({ dir })
    await store.append('ag', 's', [step('ag', 's', 0)])
    await writeFile(join(dir, 'ag', 's.jsonl'), `{"kind":"st\n${JSON.stringify(step('ag', 's', 1))}\n`, 'utf8')

    // act / assert
    await expect(store.load('ag', 's')).rejects.toThrow()
  })
})
