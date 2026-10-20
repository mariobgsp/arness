/**
 * Savings accounting. Every turn writes one row to optimizer.jsonl; /savings and
 * the inline per-turn line read the same rows. Nothing here is asserted —
 * estimates are labelled, provider numbers are the truth, and the ledger counts
 * duplicate request bodies so the deferred in-flight coalescing decision can be
 * made on evidence instead of a hunch.
 *
 * A ledger write failing must never fail a turn: it is observability.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { formatCount, percent, type TurnUsage } from "../core/tokens.ts";
import type { StageReport, RequestReport } from "./index.ts";
import { DEFAULT_ESTIMATE_RATIO, humanBytes } from "./index.ts";

export interface LedgerRow {
  ts: string;
  sessionId: string;
  branchId: string;
  model: string;
  /** chars/4 estimate before the request; `input` is the provider's number. */
  estInput: number;
  input: number;
  output: number;
  reasoning: number;
  cachedRead: number;
  cacheWrite: number;
  maxTokens: number;
  messages: number;
  cacheBreakpoints: number[];
  stages: StageReport[];
  rtk: {
    bytesBefore: number;
    bytesAfter: number;
    changed: number;
    failOpen: number;
    /** Filter hit counts and the ordered set that fired. Absent on rows written
     *  before this field existed; readers must tolerate absence. */
    filterHits?: Record<string, number>;
    filters?: string[];
    /** Bytes removed, in tokens. The only figure comparable to a cost line. */
    savedTokens?: number;
  };
  stablePrefixHash: string;
  /** sha256 of the system content: the head that must stay stable per branch. */
  systemHash: string;
  /** Previous turn's cache read on this branch, for miss detection. */
  prevCachedRead: number | null;
  /** Tokens this turn that were NOT served from cache: `input - cachedRead`. */
  missedTokens: number;
  /** Of those, how many were cached last turn and were not this turn. */
  rereadTokens: number;
  /** True when this turn's cache behaviour was unexpected (see detectCacheMiss). */
  cacheMiss: boolean;
  bodyHash: string;
  ttftMs: number | null;
  tokPerSec: number | null;
  aborted: boolean;
  /** Why the prefix changed, when it did. Absent on old rows; readers use `?? ""`. */
  cacheReason?: string;
  /** The figure this call belongs to, when one is in play. */
  figure?: string | null;
}

export function ledgerPath(stateDir: string): string {
  return join(stateDir, "optimizer.jsonl");
}

/**
 * Calibration for the clamp: `estInput / input` over this machine's own ledger.
 * The estimator is the only number that exists before a request, so the clamp
 * needs to know how far below provider truth it usually lands. No ledger (or no
 * usable rows) falls back to the measured default rather than assuming 1.0 —
 * assuming 1.0 is the bug this function exists to prevent.
 */
export async function calibrationRatio(
  path: string | undefined,
): Promise<number> {
  if (!path) return DEFAULT_ESTIMATE_RATIO;
  let rows: LedgerRow[];
  try {
    rows = await readLedger(path);
  } catch {
    return DEFAULT_ESTIMATE_RATIO;
  }
  let est = 0;
  let input = 0;
  for (const row of rows) {
    if (row.input > 0 && row.estInput > 0) {
      est += row.estInput;
      input += row.input;
    }
  }
  if (input <= 0) return DEFAULT_ESTIMATE_RATIO;
  return est / input;
}

export interface LedgerRowArgs {
  report: RequestReport;
  usage: TurnUsage;
  sessionId: string;
  branchId: string;
  prevCachedRead?: number | null;
  cacheMiss?: boolean;
  aborted?: boolean;
  ts?: string;
  /** Why the prefix changed, when it did. Distinct from a boolean: a figure
   *  switch is expected, a head change is our fault. */
  cacheReason?: string;
  /** Set when the ledger row is a turn roll-up rather than one provider call. */
  figure?: string | null;
}

export function ledgerRow(args: LedgerRowArgs): LedgerRow {
  const { report, usage } = args;
  return {
    ts: args.ts ?? new Date().toISOString(),
    sessionId: args.sessionId,
    branchId: args.branchId,
    model: report.model,
    estInput: report.estInput,
    input: usage.input,
    output: usage.output,
    reasoning: usage.reasoning,
    cachedRead: usage.cachedRead,
    cacheWrite: usage.cacheWrite,
    maxTokens: report.maxTokens,
    messages: report.messages,
    cacheBreakpoints: report.cacheBreakpoints,
    stages: report.stages,
    rtk: {
      bytesBefore: report.rtk?.bytesBefore ?? 0,
      bytesAfter: report.rtk?.bytesAfter ?? 0,
      changed: report.rtk?.changed ?? 0,
      failOpen: report.rtk?.failOpen ?? 0,
      ...(report.rtk?.filterHits !== undefined
        ? { filterHits: report.rtk.filterHits }
        : {}),
      ...(report.rtk?.filters !== undefined ? { filters: report.rtk.filters } : {}),
      ...(report.rtk?.savedTokens !== undefined
        ? { savedTokens: report.rtk.savedTokens }
        : {}),
    },
    stablePrefixHash: report.stablePrefixHash,
    systemHash: report.systemHash,
    prevCachedRead: args.prevCachedRead ?? null,
    missedTokens: Math.max(0, usage.input - usage.cachedRead),
    rereadTokens:
      args.prevCachedRead === undefined || args.prevCachedRead === null
        ? 0
        : Math.max(0, args.prevCachedRead - usage.cachedRead),
    cacheMiss: args.cacheMiss ?? false,
    bodyHash: report.bodyHash,
    ttftMs: usage.ttftMs,
    tokPerSec: usage.tokPerSec,
    aborted: args.aborted ?? false,
    cacheReason: args.cacheReason ?? "",
    figure: args.figure ?? null,
  };
}

/** The `usage` event is the index's only source, so it must carry everything the
 *  graph draws. The row used to be priced *after* the event landed, which meant
 *  the event could not carry the cache diagnosis; the loop now prices first and
 *  writes one self-describing event.
 */
export function usageEventData(
  row: LedgerRow,
  scope: "step" | "turn",
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...extra,
    scope,
    model: row.model,
    estInput: row.estInput,
    input: row.input,
    output: row.output,
    reasoning: row.reasoning,
    cachedRead: row.cachedRead,
    cacheWrite: row.cacheWrite,
    missedTokens: row.missedTokens,
    rereadTokens: row.rereadTokens,
    cacheMiss: row.cacheMiss,
    cacheReason: row.cacheReason,
    systemHash: row.systemHash,
    stablePrefixHash: row.stablePrefixHash,
    bodyHash: row.bodyHash,
    cacheBreakpoints: row.cacheBreakpoints,
    rtk: row.rtk,
    stages: row.stages,
    ttftMs: row.ttftMs,
    tokPerSec: row.tokPerSec,
    aborted: row.aborted,
  };
}

export async function appendLedger(
  row: LedgerRow,
  path: string,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

export async function readLedger(path: string): Promise<LedgerRow[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return [];
    throw err;
  }
  const rows: LedgerRow[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const row = parseRow(line);
    if (row) rows.push(row);
  }
  return rows;
}

function parseRow(line: string): LedgerRow | null {
  try {
    return JSON.parse(line) as LedgerRow;
  } catch {
    return null; // torn or hand-edited line: skip it, keep the rest
  }
}

export interface SavingsSummary {
  turns: number;
  estInput: number;
  input: number;
  output: number;
  reasoning: number;
  cachedRead: number;
  cacheWrite: number;
  /** calibrated estimate vs provider truth */
  estimateRatio: number;
  rtkBytesBefore: number;
  rtkBytesAfter: number;
  rtkSavedPct: number;
  rtkFailOpen: number;
  cacheHitRatio: number;
  /** Uncached prompt tokens across the range: the cache's total miss cost. */
  missedTokens: number;
  /** Of those, tokens that were previously cached and had to be re-read. */
  rereadTokens: number;
  /** Turns whose cache behaviour was unexpected (not counting cold starts). */
  cacheMisses: number;
  /** port of the net gauge: reads are worth 0.9, writes cost 0.25 */
  netCacheGauge: number;
  /** Repeated request bodies: same session, close enough in time to coalesce. */
  repeatBodies: number;
  repeatInputTokens: number;
  aborted: number;
}

/** How close in time two equal bodies must be for an in-flight coalescer to
 *  have been able to cover them. Sequential re-runs are not that. */
export const REPEAT_WINDOW_MS = 10 * 60 * 1000;

export interface SummarizeOptions {
  /** Restrict to one session. Set by callers that report one session. */
  sessionId?: string;
  windowMs?: number;
}

/** Why a turn's cache looked wrong, and how many tokens it cost. */
export interface CacheNotice {
  kind: "head_changed" | "figure_switch" | "evicted";
  /** Everything not served from cache this turn: `input - cachedRead`. */
  missedTokens: number;
  /** The part of that which had been cached last turn: the actual regression. */
  rereadTokens: number;
  /** What was still served from cache. */
  hitTokens: number;
  message: string;
}

/**
 * Decide whether a turn's prompt cache behaved unexpectedly, and price it.
 *
 * Within a branch the cacheable prefix only ever grows, so `cachedRead` must never
 * fall. Two things break that, and they need different fixes:
 *
 *  - the system head changed, which invalidates everything behind it (our bug), or
 *  - it was evicted, which is the provider's TTL (not our bug, but worth seeing).
 *
 * A first turn on a branch is a cold start and explains itself, so it never notifies.
 * The numbers are the point: "cache missed" is not actionable, "4,082 tokens re-read" is.
 */
export function detectCacheMiss(
  prev: LedgerRow | null,
  row: LedgerRow,
): CacheNotice | null {
  if (prev === null || row.aborted || row.input <= 0) return null;
  const missedTokens = Math.max(0, row.input - row.cachedRead);
  const rereadTokens = Math.max(0, prev.cachedRead - row.cachedRead);
  const hitTokens = row.cachedRead;
  const pct = Math.round((row.cachedRead / row.input) * 100);

  // A figure switch changes the system head BY DESIGN: each figure's durable
  // rules are its own prompt, so each has its own prefix and warms on its own.
  // Reporting that as a cache break would train you to ignore the real one.
  if (row.cacheReason === "figure_switch")
    return {
      kind: "figure_switch",
      missedTokens,
      rereadTokens,
      hitTokens,
      message: `figure switch: a different figure means a different prompt prefix, so its cache starts cold — ${formatCount(missedTokens)} tokens uncached of ${formatCount(row.input)} (${pct}% hit). Expected, not a regression.`,
    };

  if (prev.systemHash !== "" && row.systemHash !== prev.systemHash)
    return {
      kind: "head_changed",
      missedTokens,
      rereadTokens,
      hitTokens,
      message: `cache break: the system head changed, so everything behind it missed — ${formatCount(missedTokens)} tokens uncached of ${formatCount(row.input)} (${pct}% hit). Something volatile reached the system prompt.`,
    };

  if (rereadTokens > 0)
    return {
      kind: "evicted",
      missedTokens,
      rereadTokens,
      hitTokens,
      message: `cache miss: ${formatCount(rereadTokens)} tokens that were cached last turn were re-read — ${formatCount(missedTokens)} uncached of ${formatCount(row.input)} (${pct}% hit). The head is unchanged, so the prefix was evicted (provider TTL) or the request differed outside it.`,
    };
  return null;
}

/**
 * One ledger read per turn: the clamp's calibration AND this branch's previous row,
 * so cache-miss detection costs no extra I/O.
 */
export async function ledgerSignals(
  path: string | undefined,
  sessionId: string,
  branchId: string,
): Promise<{ ratio: number; previous: LedgerRow | null }> {
  if (!path) return { ratio: DEFAULT_ESTIMATE_RATIO, previous: null };
  let rows: LedgerRow[];
  try {
    rows = await readLedger(path);
  } catch {
    return { ratio: DEFAULT_ESTIMATE_RATIO, previous: null };
  }
  let est = 0;
  let input = 0;
  for (const row of rows) {
    if (row.input > 0 && row.estInput > 0) {
      est += row.estInput;
      input += row.input;
    }
  }
  let previous: LedgerRow | null = null;
  for (const row of rows)
    if (row.sessionId === sessionId && row.branchId === branchId)
      previous = row;
  return {
    ratio: input > 0 ? est / input : DEFAULT_ESTIMATE_RATIO,
    previous,
  };
}

export function summarize(
  rows: LedgerRow[],
  opts: SummarizeOptions = {},
): SavingsSummary {
  const s: SavingsSummary = {
    turns: rows.length,
    estInput: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cachedRead: 0,
    cacheWrite: 0,
    estimateRatio: 0,
    rtkBytesBefore: 0,
    rtkBytesAfter: 0,
    rtkSavedPct: 0,
    rtkFailOpen: 0,
    cacheHitRatio: 0,
    netCacheGauge: 0,
    repeatBodies: 0,
    repeatInputTokens: 0,
    missedTokens: 0,
    rereadTokens: 0,
    cacheMisses: 0,
    aborted: 0,
  };
  const windowMs = opts.windowMs ?? REPEAT_WINDOW_MS;
  // Keyed by session: the same prompt re-run in a separate process is a prompt
  // pattern, not a duplicate a request coalescer could have merged.
  const lastSeen = new Map<string, number>();
  for (const row of rows) {
    if (opts.sessionId !== undefined && row.sessionId !== opts.sessionId)
      continue;
    s.estInput += row.estInput;
    s.input += row.input;
    s.output += row.output;
    s.reasoning += row.reasoning;
    s.cachedRead += row.cachedRead;
    s.cacheWrite += row.cacheWrite;
    s.missedTokens +=
      row.missedTokens ?? Math.max(0, row.input - row.cachedRead);
    s.rereadTokens += row.rereadTokens ?? 0;
    if (row.cacheMiss) s.cacheMisses += 1;
    s.rtkBytesBefore += row.rtk?.bytesBefore ?? 0;
    s.rtkBytesAfter += row.rtk?.bytesAfter ?? 0;
    s.rtkFailOpen += row.rtk?.failOpen ?? 0;
    if (row.aborted) s.aborted += 1;
    const ts = Date.parse(row.ts);
    const prev = lastSeen.get(`${row.sessionId}\u0000${row.bodyHash}`);
    if (row.bodyHash && prev !== undefined && ts - prev <= windowMs) {
      s.repeatBodies += 1;
      s.repeatInputTokens += row.input;
    }
    if (row.bodyHash)
      lastSeen.set(
        `${row.sessionId}\u0000${row.bodyHash}`,
        Number.isFinite(ts) ? ts : Number.MAX_SAFE_INTEGER,
      );
  }
  s.rtkSavedPct =
    s.rtkBytesBefore > 0
      ? Math.round(
          ((s.rtkBytesBefore - s.rtkBytesAfter) / s.rtkBytesBefore) * 100,
        )
      : 0;
  s.estimateRatio = s.input > 0 ? Number((s.estInput / s.input).toFixed(3)) : 0;
  s.cacheHitRatio =
    s.input > 0 ? Number((s.cachedRead / s.input).toFixed(3)) : 0;
  s.netCacheGauge = Math.round(s.cachedRead * 0.9 - s.cacheWrite * 0.25);
  return s;
}

/** One inline line per turn: estimate -> provider truth, cache hit, rtk saved. */
export function formatInline(row: LedgerRow): string {
  const calibration =
    row.input > 0 ? `${percent(row.input - row.estInput, row.input)}%` : "n/a";
  const rtkSaved = (row.rtk?.bytesBefore ?? 0) - (row.rtk?.bytesAfter ?? 0);
  const parts = [
    `${formatCount(row.estInput)}~->${formatCount(row.input)} ${calibration}`,
    `cache ${percent(row.cachedRead, row.input)}%`,
    rtkSaved > 0 ? `rtk -${humanBytes(rtkSaved)}` : "rtk 0",
  ];
  if (row.maxTokens) parts.push(`max ${row.maxTokens}`);
  return parts.join(" · ");
}

export function formatSavings(s: SavingsSummary): string {
  return [
    `turns          ${s.turns}${s.aborted > 0 ? ` (${s.aborted} aborted)` : ""}`,
    `tokens         ${formatCount(s.input)} in · ${formatCount(s.output)} out · ${formatCount(s.reasoning)} reasoning`,
    `cache          ${formatCount(s.cachedRead)} read · ${formatCount(s.cacheWrite)} write · hit ${(s.cacheHitRatio * 100).toFixed(1)}% · gauge ${s.netCacheGauge}`,
    `cache missed   ${formatCount(s.missedTokens)} uncached · ${formatCount(s.rereadTokens)} re-read · ${s.cacheMisses} unexpected ${s.cacheMisses === 1 ? "miss" : "misses"} of ${s.turns} turns`,
    `estimate       ${formatCount(s.estInput)} est / ${formatCount(s.input)} actual = ${s.estimateRatio}x`,
    `rtk            -${s.rtkSavedPct}% of ${formatCount(s.rtkBytesBefore)} bytes · ${s.rtkFailOpen} fail-open`,
    `repeats        ${s.repeatBodies} repeated bodies in-session · ${formatCount(s.repeatInputTokens)} tokens (repeats, not coalescible duplicates)`,
  ].join("\n");
}
