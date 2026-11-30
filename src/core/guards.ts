/**
 * Narrow `unknown` to a string-keyed record. One definition shared by core
 * and capabilities instead of a local copy of the same three lines per file.
 */
export function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
