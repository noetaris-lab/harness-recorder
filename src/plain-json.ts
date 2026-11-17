/** Deeper than this, a value is not taken as plain data. Also what stops a value that holds itself. */
const MAX_PLAIN_DEPTH = 64

/**
 * Whether a JSON round trip gives `value` back unchanged, by the rule the loop uses for the updates
 * a fork branch keeps: null, booleans, strings, finite numbers other than `-0`, arrays without
 * holes or extra properties, and plain objects whose own keys are all enumerable strings, holding
 * only such values, at most 64 containers deep. A value that throws while it is read (a getter, a
 * proxy trap) is not plain.
 *
 * `@noetaris/harness` has its own copy of this rule (`plainCopy`); the two must agree.
 */
export function isPlainJson(value: unknown): boolean {
  try {
    return plainAt(value, 0)
  } catch {
    return false
  }
}

function plainAt(value: unknown, depth: number): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (typeof value !== 'object' || depth >= MAX_PLAIN_DEPTH) return false
  const proto: unknown = Object.getPrototypeOf(value)
  const keys = Reflect.ownKeys(value)
  if (Array.isArray(value)) {
    // Own keys of an array without holes or extras: its indexes and `length`.
    if (proto !== Array.prototype || keys.length !== value.length + 1) return false
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i) || !plainAt(value[i], depth + 1)) return false
    }
    return true
  }
  if (proto !== Object.prototype) return false
  return keys.every(key =>
    typeof key === 'string'
    && Object.prototype.propertyIsEnumerable.call(value, key)
    && plainAt((value as Record<string, unknown>)[key], depth + 1)) // as: a plain object, read by its own string key
}
