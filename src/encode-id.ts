/**
 * Turns an id into a file or directory name: percent-encodes `%`, path separators, characters
 * Windows forbids, control characters and a leading `.`; everything else stays readable.
 * Distinct ids give distinct names, and no name is `.`, `..` or hidden.
 */
export function encodeId(id: string): string {
  return id.replace(/^\.|[%/\\<>:"|?*\u0000-\u001f]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
}
