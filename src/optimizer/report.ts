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
import { humanBytes } from "./index.ts";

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
  };
  stablePrefixHash: string;
  bodyHash: string;
  ttftMs: number | null;
  tokPerSec: number | null;
  aborted: boolean;
}

export function ledgerPath(stateDir: string): string {
  return join(stateDir, "optimizer.jsonl");
}

export interface LedgerRowArgs {
  report: RequestReport;
  usage: TurnUsage;
  sessionId: string;
  branchId: string;
  aborted?: boolean;
  ts?: string;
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
    rtk: report.rtk,
    stablePrefixHash: report.stablePrefixHash,
    bodyHash: report.bodyHash,
    ttftMs: usage.ttftMs,
    tokPerSec: usage.tokPerSec,
    aborted: args.aborted ?? false,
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
  /** port of the net gauge: reads are worth 0.9, writes cost 0.25 */
  netCacheGauge: number;
  duplicateBodies: number;
  duplicateInputTokens: number;
  aborted: number;
}

export function summarize(rows: LedgerRow[]): SavingsSummary {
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
    duplicateBodies: 0,
    duplicateInputTokens: 0,
    aborted: 0,
  };
  const seen = new Map<string, number>();
  for (const row of rows) {
    s.estInput += row.estInput;
    s.input += row.input;
    s.output += row.output;
    s.reasoning += row.reasoning;
    s.cachedRead += row.cachedRead;
    s.cacheWrite += row.cacheWrite;
    s.rtkBytesBefore += row.rtk?.bytesBefore ?? 0;
    s.rtkBytesAfter += row.rtk?.bytesAfter ?? 0;
    s.rtkFailOpen += row.rtk?.failOpen ?? 0;
    if (row.aborted) s.aborted += 1;
    const hash = row.bodyHash;
    if (hash) seen.set(hash, (seen.get(hash) ?? 0) + 1);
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
  for (const [, count] of seen) if (count > 1) s.duplicateBodies += count - 1;
  for (const row of rows) {
    const hash = row.bodyHash;
    if (hash && (seen.get(hash) ?? 0) > 1) s.duplicateInputTokens += row.input;
  }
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
    `estimate       ${formatCount(s.estInput)} est / ${formatCount(s.input)} actual = ${s.estimateRatio}x`,
    `rtk            -${s.rtkSavedPct}% of ${formatCount(s.rtkBytesBefore)} bytes · ${s.rtkFailOpen} fail-open`,
    `duplicates     ${s.duplicateBodies} duplicate bodies · ${formatCount(s.duplicateInputTokens)} tokens`,
  ].join("\n");
}
