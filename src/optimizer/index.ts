/**
 * THE SEAM. The only door from events to a provider request.
 *
 * Nothing else may call `context.materialize` (this file and tests excepted),
 * so there is exactly one place that can break prompt-prefix stability, and
 * exactly one place that reports what the optimization cost or saved.
 *
 * Prefix stability is the invariant everything else is judged against:
 * output at position i depends only on inputs at positions <= i and on
 * OptimizeOptions — never the tail, never the clock, never a session counter.
 * Breakpoints are indexed from the START so a fork shares every breakpoint up
 * to the fork point.
 */

import { createHash } from "node:crypto";

import { materialize, type Msg } from "../core/context.ts";
import { estimateMessages, estimateTools } from "../core/tokens.ts";
import type { Session } from "../core/session.ts";
import type { ProviderRequest, ToolSpec } from "../providers/types.ts";
import { compressToolResult } from "./rtk.ts";

export interface OptimizeOptions {
  model: string;
  /** Provider context window for this model (config resolves it per model). */
  maxInputTokens: number;
  maxOutputTokens: number;
  /** Explicit user cap; the clamp still applies on top. */
  requestedMaxTokens?: number;
  tools?: ToolSpec[];
  stream?: boolean;
  /** Off by default: an Anthropic-style tail breakpoint is a write premium a
   *  human pacing between turns never reads back. */
  tailBreakpoint?: boolean;
  /** Deterministic system prompt, assembled by the caller. No timestamps. */
  systemPrompt?: string;
  maxTokensFloor?: number;
  reserveTokens?: number;
  /** On by default; off makes the report show the uncompressed request. */
  rtk?: boolean;
  /** Opt-in and lossy. `beforeIndex` is derived by the CALLER from event
   *  positions, which keeps this stage causal. */
  prune?: { beforeIndex: number };
}

export interface StageReport {
  name: string;
  changed: boolean;
  bytesBefore: number;
  bytesAfter: number;
  note?: string;
}

export interface RequestReport {
  model: string;
  messages: number;
  estInput: number;
  maxTokens: number;
  /** True when the clamp pulled max_tokens below what was asked for. */
  clamped: boolean;
  cacheBreakpoints: number[];
  stages: StageReport[];
  rtk: {
    changed: number;
    failOpen: number;
    bytesBefore: number;
    bytesAfter: number;
  };
  /** sha256 of the optimized message array. Compare slices for fork equality. */
  stablePrefixHash: string;
  /** sha256 of the request body shape; the ledger counts duplicate bodies. */
  bodyHash: string;
}

export interface BuiltRequest {
  request: ProviderRequest;
  report: RequestReport;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value))
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${parts.join(",")}}`;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Hash of the messages handed in. Full array for one branch; slices for a fork. */
export function stablePrefixHash(msgs: Msg[]): string {
  return sha256(canonicalJson(msgs));
}

export function requestBodyHash(request: ProviderRequest): string {
  return sha256(
    canonicalJson({
      model: request.model,
      messages: request.messages,
      tools: request.tools ?? [],
      maxTokens: request.maxTokens,
      stream: request.stream,
    }),
  );
}

/** Systems first, everything else in order. Keeps the cacheable region a
 *  contiguous head; a no-op (same array) when it is already ordered. */
function prefixOrder(msgs: Msg[]): { msgs: Msg[]; changed: boolean } {
  const systems = msgs.filter((m) => m.role === "system");
  if (systems.length === 0 || systems.length === msgs.length)
    return { msgs, changed: false };
  const out = [...systems, ...msgs.filter((m) => m.role !== "system")];
  if (out.every((m, i) => m === msgs[i])) return { msgs, changed: false };
  return { msgs: out, changed: true };
}

function clampFloor(opts: OptimizeOptions): number {
  return Math.max(1, opts.maxTokensFloor ?? 1024);
}

export function buildRequest(
  session: Session,
  branchId: string | undefined,
  opts: OptimizeOptions,
): BuiltRequest {
  const stages: StageReport[] = [];
  let msgs = materialize(session, branchId);

  // system prompt, when the caller assembled one: prepended deterministically,
  // then ordered by prefixOrder like everything else.
  if (opts.systemPrompt) {
    const before = sizeOf(msgs);
    msgs = [{ role: "system", content: opts.systemPrompt }, ...msgs];
    stages.push(stage("system", before, sizeOf(msgs), true));
  }

  {
    const before = sizeOf(msgs);
    const ordered = prefixOrder(msgs);
    msgs = ordered.msgs;
    stages.push(stage("prefixOrder", before, sizeOf(msgs), ordered.changed));
  }

  const rtk = { changed: 0, failOpen: 0, bytesBefore: 0, bytesAfter: 0 };
  {
    const before = sizeOf(msgs);
    if (opts.rtk === false) {
      stages.push(stage("rtk", before, before, false, "disabled"));
    } else {
      let touched = false;
      msgs = msgs.map((m) => {
        if (m.role !== "tool" || m.content === "") return m;
        const result = compressToolResult(m.content);
        rtk.bytesBefore += result.bytesBefore;
        if (result.changed) {
          rtk.changed += 1;
          rtk.bytesAfter += result.bytesAfter;
          touched = true;
          return { ...m, content: result.text };
        }
        rtk.failOpen += 1;
        rtk.bytesAfter += result.bytesBefore;
        return m;
      });
      const saved = rtk.bytesBefore - rtk.bytesAfter;
      stages.push(
        stage(
          "rtk",
          before,
          sizeOf(msgs),
          touched,
          saved > 0 ? `rtk -${humanBytes(saved)}` : "no shrink",
        ),
      );
    }
  }

  // The provider counts the tool schemas too, so the calibrating estimate must.
  const estMessages = estimateMessages(msgs);
  const estInput = estMessages + estimateTools(opts.tools);
  const floor = clampFloor(opts);
  const requested = opts.requestedMaxTokens ?? opts.maxOutputTokens;
  const room = opts.maxInputTokens - estInput - (opts.reserveTokens ?? 512);
  const maxTokens = Math.max(
    floor,
    Math.min(requested, opts.maxOutputTokens, room),
  );
  stages.push({
    name: "clamp",
    changed: maxTokens !== requested,
    bytesBefore: requested,
    bytesAfter: maxTokens,
    note: `est ${estInput} of ${opts.maxInputTokens}, floor ${floor}`,
  });

  const cacheBreakpoints: number[] = [];
  if (msgs.length > 0) {
    let lastSystem = 0;
    for (let i = 0; i < msgs.length; i += 1)
      if (msgs[i]?.role === "system") lastSystem = i;
    cacheBreakpoints.push(lastSystem);
    if (opts.tailBreakpoint && msgs.length - 1 > lastSystem)
      cacheBreakpoints.push(msgs.length - 1);
  }
  stages.push({
    name: "breakpoints",
    changed: cacheBreakpoints.length > 1,
    bytesBefore: cacheBreakpoints.length,
    bytesAfter: cacheBreakpoints.length,
    note: `start-relative [${cacheBreakpoints.join(", ")}]${opts.tailBreakpoint ? "" : " (tail off)"}`,
  });

  {
    const before = sizeOf(msgs);
    if (opts.prune && opts.prune.beforeIndex > 0) {
      msgs = msgs.map((m, i) =>
        i < (opts.prune?.beforeIndex ?? 0) && m.role === "tool"
          ? { ...m, content: "[pruned tool result]" }
          : m,
      );
      stages.push(
        stage(
          "prune",
          before,
          sizeOf(msgs),
          true,
          `before index ${opts.prune.beforeIndex}`,
        ),
      );
    } else {
      stages.push(stage("prune", before, before, false, "off"));
    }
  }

  const request: ProviderRequest = {
    model: opts.model,
    messages: msgs,
    maxTokens,
    stream: opts.stream ?? true,
    cacheBreakpoints,
  };
  if (opts.tools?.length) request.tools = opts.tools;

  return {
    request,
    report: {
      model: opts.model,
      messages: msgs.length,
      estInput,
      maxTokens,
      clamped: maxTokens !== requested,
      cacheBreakpoints,
      stages,
      rtk,
      stablePrefixHash: stablePrefixHash(msgs),
      bodyHash: requestBodyHash(request),
    },
  };
}

function stage(
  name: string,
  bytesBefore: number,
  bytesAfter: number,
  changed: boolean,
  note?: string,
): StageReport {
  return note === undefined
    ? { name, changed, bytesBefore, bytesAfter }
    : { name, changed, bytesBefore, bytesAfter, note };
}

function sizeOf(msgs: Msg[]): number {
  let n = 0;
  for (const m of msgs)
    n +=
      m.content.length +
      (m.toolCalls?.reduce((a, c) => a + c.args.length, 0) ?? 0);
  return n;
}

export function humanBytes(n: number): string {
  if (n < 1000) return `${n}B`;
  if (n < 100_000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n / 1000)}k`;
}
