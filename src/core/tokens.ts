/**
 * THE estimator. `chars/4` lives here and nowhere else: the optimizer's
 * pre-request estimate and the live token counter both call these functions, so
 * the two numbers cannot drift apart. Provider `usage` is ground truth; the
 * estimate is only what we know before the request comes back, and it is always
 * reported with a `~` until real numbers land.
 */

import type { Msg } from "./context.ts";
import type { Usage } from "../providers/types.ts";

export const CHARS_PER_TOKEN = 4;

export function estimateTokens(text: string): number {
  return estimateChars(text.length);
}

/**
 * The same estimator, for a length we already have instead of a string.
 * RTK measures bytes and every cost line is in tokens, so compression needed a
 * bridge between the two. ASCII bytes equal characters, making this exact for
 * ASCII and slightly conservative (over) for multibyte text — the safe
 * direction for a savings claim.
 */
export function estimateChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export function estimateMessage(msg: Msg): number {
  let n = estimateTokens(msg.content);
  for (const call of msg.toolCalls ?? [])
    n += estimateTokens(call.args) + estimateTokens(call.name);
  return n;
}

export function estimateMessages(msgs: Msg[]): number {
  let n = 0;
  for (const m of msgs) n += estimateMessage(m);
  return n;
}

export interface TurnUsage {
  model: string;
  /** chars/4 estimate of what we sent; always present. */
  estInput: number;
  input: number;
  output: number;
  reasoning: number;
  cachedRead: number;
  cacheWrite: number;
  /** True until provider usage lands — the caller prints `~` when set. */
  estimated: boolean;
  /** Turn start -> first generated token. */
  ttftMs: number | null;
  durationMs: number;
  /** Output tokens (reasoning included) per second after the first token. */
  tokPerSec: number | null;
}

export interface DeriveUsageArgs {
  model: string;
  estInput: number;
  usage: Usage | null;
  startedAt: number;
  firstTokenAt: number | null;
  endedAt: number;
}

export function deriveTurnUsage(args: DeriveUsageArgs): TurnUsage {
  const { usage } = args;
  const durationMs = Math.max(0, args.endedAt - args.startedAt);
  const ttftMs =
    args.firstTokenAt === null
      ? null
      : Math.max(0, args.firstTokenAt - args.startedAt);
  const output = usage?.output ?? 0;
  // Whole-call throughput (ttft included). Measuring from the first delta alone
  // turns a gateway that buffers its SSE into a fake 40k tok/s.
  const spanS = durationMs / 1000;
  const tokPerSec = output > 0 && spanS > 0.001 ? output / spanS : null;
  return {
    model: args.model,
    estInput: args.estInput,
    input: usage?.input ?? 0,
    output,
    reasoning: usage?.reasoning ?? 0,
    cachedRead: usage?.cachedRead ?? 0,
    cacheWrite: usage?.cacheWrite ?? 0,
    estimated: usage === null,
    ttftMs,
    durationMs,
    tokPerSec,
  };
}

/** Turn-level roll-up across provider calls: a multi-step turn is still one
 *  turn, so the printed line covers every request the turn made. */
export function rollUp(
  parts: TurnUsage[],
  opts: {
    model: string;
    startedAt: number;
    endedAt: number;
    firstTokenAt: number | null;
  },
): TurnUsage {
  const sum = {
    estInput: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cachedRead: 0,
    cacheWrite: 0,
  };
  let estimated = parts.length === 0;
  // Rate covers provider time only, summed per call: tool execution between the
  // calls of one turn is not generation time.
  let providerMs = 0;
  for (const part of parts) {
    providerMs += Math.max(0, part.durationMs);
    sum.estInput += part.estInput;
    sum.input += part.input;
    sum.output += part.output;
    sum.reasoning += part.reasoning;
    sum.cachedRead += part.cachedRead;
    sum.cacheWrite += part.cacheWrite;
    if (part.estimated) estimated = true;
  }
  const durationMs = Math.max(0, opts.endedAt - opts.startedAt);
  const spanS = providerMs / 1000;
  return {
    model: opts.model,
    ...sum,
    estimated,
    ttftMs:
      opts.firstTokenAt === null
        ? null
        : Math.max(0, opts.firstTokenAt - opts.startedAt),
    durationMs,
    tokPerSec: sum.output > 0 && spanS > 0.001 ? sum.output / spanS : null,
  };
}

export interface SessionTotals {
  turns: number;
  input: number;
  output: number;
  reasoning: number;
  cachedRead: number;
  cacheWrite: number;
}

export function emptyTotals(): SessionTotals {
  return {
    turns: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cachedRead: 0,
    cacheWrite: 0,
  };
}

/** Adds one provider call's usage. A multi-step turn makes several calls but is
 *  still one turn, so `turns` is incremented by `countTurn`, not here. */
export function addUsage(
  totals: SessionTotals,
  usage: TurnUsage,
): SessionTotals {
  return {
    turns: totals.turns,
    input: totals.input + usage.input,
    output: totals.output + usage.output,
    reasoning: totals.reasoning + usage.reasoning,
    cachedRead: totals.cachedRead + usage.cachedRead,
    cacheWrite: totals.cacheWrite + usage.cacheWrite,
  };
}

export function countTurn(totals: SessionTotals): SessionTotals {
  return { ...totals, turns: totals.turns + 1 };
}

/** Estimate for a tool schema block: the same chars/4, so the request estimate
 *  covers everything the provider counts. */
export function estimateTools(tools: ToolSpecLike[] | undefined): number {
  if (!tools || tools.length === 0) return 0;
  return estimateTokens(JSON.stringify(tools));
}

export interface ToolSpecLike {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export function formatCount(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v < 1000) return String(v);
  if (v < 100_000) return `${(v / 1000).toFixed(1)}k`;
  return `${Math.round(v / 1000)}k`;
}

export function percent(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return Math.round((part / whole) * 100);
}

/** The per-turn line. `~` marks an estimate that no provider number has replaced yet. */
export function formatTurnLine(usage: TurnUsage): string {
  // Until provider usage lands the only honest input number is the estimate.
  const input = usage.estimated ? usage.estInput : usage.input;
  const tilde = usage.estimated ? "~" : "";
  const parts = [
    `${tilde}${formatCount(input)} in`,
    `${formatCount(usage.output)} out`,
  ];
  if (usage.reasoning > 0)
    parts.push(`${formatCount(usage.reasoning)} reasoning`);
  if (input > 0 && usage.cachedRead > 0)
    parts.push(`cache ${percent(usage.cachedRead, input)}%`);
  if (usage.ttftMs !== null) parts.push(`ttft ${usage.ttftMs}ms`);
  if (usage.tokPerSec !== null)
    parts.push(`${usage.tokPerSec.toFixed(1)} tok/s`);
  return parts.join(" · ");
}

export function formatTotals(totals: SessionTotals): string {
  const parts = [
    `session ${formatCount(totals.input)} in`,
    `${formatCount(totals.output)} out`,
  ];
  if (totals.reasoning > 0)
    parts.push(`${formatCount(totals.reasoning)} reasoning`);
  if (totals.cachedRead > 0)
    parts.push(`cache ${percent(totals.cachedRead, totals.input)}%`);
  parts.push(`${totals.turns} turn${totals.turns === 1 ? "" : "s"}`);
  return parts.join(" · ");
}
