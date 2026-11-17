import { describe, it, expect } from 'vitest'
import { isPlainJson } from './plain-json.js'

/** `depth` containers, one inside the other, alternating arrays and objects. */
function nestedContainers(depth: number): unknown {
  let value: unknown = 'leaf'
  for (let i = 0; i < depth; i++) value = i % 2 === 0 ? [value] : { v: value }
  return value
}

class Box { readonly v = 1 }

/**
 * Values and whether they are plain JSON data. Core has its own copy of the check and of this
 * list (`core/src/loop/plain-json.test.ts`): change both together.
 */
const VECTORS: readonly (readonly [name: string, make: () => unknown, plain: boolean])[] = [
  ['null', () => null, true],
  ['a boolean', () => false, true],
  ['a string', () => 'text', true],
  ['zero', () => 0, true],
  ['a fraction', () => -1.5, true],
  ['an empty array', () => [], true],
  ['an empty object', () => ({}), true],
  ['nested objects and arrays', () => ({ a: [1, 'two', { three: [null, true] }], b: { c: [] } }), true],
  ['an own "__proto__" key', () => JSON.parse('{"__proto__": {"a": 1}}') as unknown, true],
  ['64 containers deep', () => nestedContainers(64), true],
  ['65 containers deep', () => nestedContainers(65), false],
  ['undefined', () => undefined, false],
  ['minus zero', () => -0, false],
  ['NaN', () => Number.NaN, false],
  ['Infinity', () => Number.POSITIVE_INFINITY, false],
  ['a bigint', () => 1n, false],
  ['a symbol', () => Symbol('s'), false],
  ['a function', () => () => 1, false],
  ['a Date', () => new Date(0), false],
  ['a class instance', () => new Box(), false],
  ['a Map', () => new Map([['a', 1]]), false],
  ['an object without a prototype', () => Object.assign(Object.create(null) as object, { a: 1 }), false],
  ['an object with toJSON', () => ({ toJSON: () => 'other' }), false],
  ['an object with an undefined field', () => ({ a: undefined }), false],
  ['an object with a symbol key', () => ({ [Symbol('k')]: 1 }), false],
  ['an object with a hidden field', () => Object.defineProperty({}, 'a', { value: 1, enumerable: false }), false],
  ['an array with a hole', () => [1, , 3], false], // eslint-disable-line no-sparse-arrays
  ['an array with an undefined item', () => [undefined], false],
  ['an array with an extra field', () => Object.assign([1], { extra: true }), false],
  ['an array subclass', () => new (class List extends Array<number> {})(), false],
  ['an object that holds itself', () => { const o: Record<string, unknown> = {}; o['self'] = o; return o }, false],
  ['a non-plain value deep inside', () => ({ a: [{ b: new Date(0) }] }), false],
  ['a getter that throws', () => Object.defineProperty({}, 'boom', { enumerable: true, get() { throw new Error('getter') } }), false],
  ['a revoked proxy', () => { const p = Proxy.revocable({}, {}); p.revoke(); return p.proxy }, false],
  ['a proxy whose ownKeys trap throws', () => new Proxy({}, { ownKeys() { throw new Error('ownKeys') } }), false],
  ['a proxy whose getPrototypeOf trap throws', () => new Proxy({}, { getPrototypeOf() { throw new Error('getPrototypeOf') } }), false],
]

describe('isPlainJson', () => {
  it.each(VECTORS.filter(([, , plain]) => plain))('%s is plain', (_name, make) => {
    const value = make()

    expect(isPlainJson(value)).toBe(true)
    expect(JSON.parse(JSON.stringify(value))).toEqual(value)
  })

  it.each(VECTORS.filter(([, , plain]) => !plain))('%s is not plain', (_name, make) => {
    expect(isPlainJson(make())).toBe(false)
  })
})
