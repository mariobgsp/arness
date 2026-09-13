/**
 * Tool-result compression. Pure, deterministic, fail-open.
 *
 * No clock, no session, no neighbours: the same input string always yields the
 * same output, or the prompt cache dies and the regression looks like "the
 * provider got expensive".
 *
 * Fail-open means exactly this: unless the result is STRICTLY smaller than the
 * input, the input comes back untouched with `changed:false` and
 * `bytesAfter === bytesBefore`.
 */

export interface RtkResult {
  text: string;
  changed: boolean;
  bytesBefore: number;
  bytesAfter: number;
  /** Names of the filters that actually fired, in application order. */
  filters: string[];
}

export interface RtkOptions {
  /** Head/tail truncation only kicks in past head+tail lines. */
  head: number;
  tail: number;
  /** Path-like tokens at least this long are candidates for collapsing. */
  minPathLength: number;
}

export const RTK_DEFAULTS: RtkOptions = {
  head: 40,
  tail: 15,
  minPathLength: 24,
};

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function stripBlankLines(text: string): string {
  const out: string[] = [];
  for (const line of text.split("\n")) if (line.trim() !== "") out.push(line);
  return out.join("\n");
}

function dedupConsecutive(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    let n = 1;
    while (i + n < lines.length && lines[i + n] === line) n += 1;
    if (n >= 2) out.push(line, `... (repeated ${n} times)`);
    else out.push(line);
    i += n;
  }
  return out.join("\n");
}

function headTail(text: string, opts: RtkOptions): string {
  const lines = text.split("\n");
  if (lines.length <= opts.head + opts.tail) return text;
  const omitted = lines.length - opts.head - opts.tail;
  return [
    ...lines.slice(0, opts.head),
    `... (${omitted} lines omitted)`,
    ...lines.slice(lines.length - opts.tail),
  ].join("\n");
}

/** Collapse repeated long path-like tokens after their first occurrence. */
function collapseLongPaths(text: string, opts: RtkOptions): string {
  const lines = text.split("\n");
  const seen = new Set<string>();
  return lines
    .map((line) => {
      const token = line.split(/[\s"']/, 1)[0] ?? "";
      if (token.length < opts.minPathLength) return line;
      if (!token.includes("/")) return line;
      if (!seen.has(token)) {
        seen.add(token);
        return line;
      }
      const base = token.slice(token.lastIndexOf("/") + 1);
      return `${line.slice(0, token.length - base.length)}${base}`.replace(
        "//",
        "/",
      );
    })
    .join("\n");
}

const FILTERS: Array<{
  name: string;
  apply: (text: string, opts: RtkOptions) => string;
}> = [
  { name: "strip-blank-lines", apply: (t) => stripBlankLines(t) },
  { name: "dedup-consecutive", apply: (t) => dedupConsecutive(t) },
  { name: "head-tail-truncate", apply: (t, o) => headTail(t, o) },
  { name: "collapse-long-paths", apply: (t, o) => collapseLongPaths(t, o) },
];

export function compressToolResult(
  text: string,
  options: Partial<RtkOptions> = {},
): RtkResult {
  const opts: RtkOptions = { ...RTK_DEFAULTS, ...options };
  const bytesBefore = byteLength(text);
  const filters: string[] = [];
  let out = text;
  for (const filter of FILTERS) {
    const next = filter.apply(out, opts);
    if (next !== out) {
      filters.push(filter.name);
      out = next;
    }
  }
  const bytesAfter = byteLength(out);
  if (bytesAfter >= bytesBefore || out === text) {
    // fail open: nothing is better than the original, so the original it is
    return {
      text,
      changed: false,
      bytesBefore,
      bytesAfter: bytesBefore,
      filters: [],
    };
  }
  return { text: out, changed: true, bytesBefore, bytesAfter, filters };
}
