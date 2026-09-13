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
 *
 * A former `collapse-long-paths` filter was deleted: it recomputed the token it
 * claimed to compress and its only real mutation was `.replace("//", "/")`,
 * which corrupts URLs and protocol-relative strings instead of shrinking them.
 * The three filters here carry the measured reduction. Compression that damages
 * content is worse than no compression.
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
}

export const RTK_DEFAULTS: RtkOptions = {
  head: 40,
  tail: 15,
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

const FILTERS: Array<{
  name: string;
  apply: (text: string, opts: RtkOptions) => string;
}> = [
  { name: "strip-blank-lines", apply: (t) => stripBlankLines(t) },
  { name: "dedup-consecutive", apply: (t) => dedupConsecutive(t) },
  { name: "head-tail-truncate", apply: (t, o) => headTail(t, o) },
];

/** The filters that exist, for anything that reports what compression ships. */
export const RTK_FILTER_NAMES: string[] = FILTERS.map((f) => f.name);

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
