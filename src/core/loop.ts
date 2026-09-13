/**
 * One turn: optimize -> stream -> tools -> events -> repeat until no tool call.
 *
 * One `emit` seam: the printer, the savings ledger and (later) extension hooks
 * are all subscribers. A turn owns no state; it appends Events. Abort is checked
 * at every await point and an aborted turn appends an event instead of throwing
 * out of the loop.
 */

import { resolveLimits, type ArnessConfig } from "./config.ts";
import {
  addUsage,
  countTurn,
  deriveTurnUsage,
  emptyTotals,
  rollUp,
  type SessionTotals,
  type TurnUsage,
} from "./tokens.ts";
import type { Session } from "./session.ts";
import type {
  Provider,
  StreamDelta,
  WireToolCall,
} from "../providers/types.ts";
import {
  buildRequest,
  type OptimizeOptions,
  type RequestReport,
} from "../optimizer/index.ts";
import {
  appendLedger,
  detectCacheMiss,
  ledgerRow,
  ledgerSignals,
  type LedgerRow,
} from "../optimizer/report.ts";
import type { ToolContext, ToolRegistry } from "../tools/registry.ts";

export type LoopEvent =
  | { type: "turn_start"; input: string }
  | { type: "optimized"; report: RequestReport }
  | { type: "reasoning_delta"; delta: StreamDelta }
  | { type: "text_delta"; delta: StreamDelta }
  | { type: "tool_call_delta"; delta: StreamDelta }
  | { type: "tool_call"; call: WireToolCall }
  | { type: "tool_result"; name: string; ok: boolean; output: string }
  | {
      type: "usage";
      usage: TurnUsage;
      totals: SessionTotals;
      ledger: LedgerRow | null;
    }
  | { type: "aborted"; reason: string }
  | { type: "notice"; kind: string; message: string }
  | { type: "error"; message: string };

export interface LoopDeps {
  provider: Provider;
  session: Session;
  registry: ToolRegistry;
  config: ArnessConfig;
  cwd: string;
  emit?: (event: LoopEvent) => void;
  /** Extension gate. Optional and structural: core never imports `src/ext/`,
   *  so removing every extension leaves this module compiling and running. */
  ext?: ExtToolGate;
  /** Append the savings row here; a failure is reported, never fatal. */
  ledgerPath?: string;
  systemPrompt?: string;
  maxSteps?: number;
  signal?: AbortSignal;
  now?: () => number;
  /** Running session totals, carried across turns by the caller. */
  totals?: SessionTotals;
  /** Extra optimizer options (tests, dry snapshots). */
  optimize?: Partial<OptimizeOptions>;
}

export type StreamKind = "text" | "reasoning" | "tool_call";

export interface ExtToolGate {
  turnStart(input: string): void | Promise<void>;
  turnEnd(usage: TurnUsage, totals: SessionTotals): void | Promise<void>;
  checkTool(
    name: string,
    args: unknown,
  ): Promise<{ veto: boolean; reason?: string }>;
  noteTool(name: string, ok: boolean, output: string): void | Promise<void>;
  noteStream(delta: { kind: StreamKind; chars: number; atMs: number }): void;
}

export interface TurnResult {
  text: string;
  usage: TurnUsage;
  totals: SessionTotals;
  steps: number;
  toolCalls: number;
  aborted: boolean;
  /** Set when the turn ended on a failure (provider throw, truncation, a prompt
   *  that cannot fit). The result is still well-formed and the log is closed. */
  error: string | null;
}

export function optimizeOptions(
  cfg: ArnessConfig,
  extra: Partial<OptimizeOptions> = {},
): OptimizeOptions {
  const limits = resolveLimits(cfg.model, cfg.modelLimits);
  return {
    model: cfg.model,
    maxInputTokens: limits.contextWindow,
    maxOutputTokens: limits.maxOutputTokens,
    tailBreakpoint: cfg.optimizer.tailBreakpoint,
    maxTokensFloor: cfg.optimizer.maxTokensFloor,
    reserveTokens: cfg.optimizer.reserveTokens,
    rtk: cfg.optimizer.rtk,
    ...(cfg.optimizer.prune ? { prune: { oldTurns: true } } : {}),
    ...(cfg.maxTokens === null ? {} : { requestedMaxTokens: cfg.maxTokens }),
    ...extra,
  };
}

/** Await an extension gate call without ever breaking the turn. */
async function gateCall(
  gate: ExtToolGate | undefined,
  call: (gate: ExtToolGate) => void | Promise<void>,
): Promise<void> {
  if (!gate) return;
  try {
    await call(gate);
  } catch {
    // extensions are optional: a failing gate is reported by the bus, never here
  }
}

/** Veto check. Fail-open: any gate failure allows the call. */
async function gateCheck(
  gate: ExtToolGate | undefined,
  name: string,
  args: unknown,
): Promise<{ veto: boolean; reason?: string }> {
  if (!gate) return { veto: false };
  try {
    return await gate.checkTool(name, args);
  } catch {
    return { veto: false };
  }
}

export async function runTurn(
  deps: LoopDeps,
  input: string,
): Promise<TurnResult> {
  const emit = deps.emit ?? ((): void => {});
  const now = deps.now ?? ((): number => Date.now());
  const maxSteps = Math.max(1, deps.maxSteps ?? 8);
  const toolCtx: ToolContext = {
    cwd: deps.cwd,
    ...(deps.signal ? { signal: deps.signal } : {}),
  };
  const turnStartedAt = now();
  let totals = deps.totals ?? emptyTotals();
  let aborted = false;
  let toolCalls = 0;
  let text = "";
  let steps = 0;
  let turnError: string | null = null;
  // Every provider call in the turn, rolled up at the end; an abort before the
  // first step still returns a well-formed usage record.
  const stepUsages: TurnUsage[] = [];
  let firstTokenAt: number | null = null;

  emit({ type: "turn_start", input });
  await gateCall(deps.ext, (g) => g.turnStart(input));
  await deps.session.appendEvent("user_message", { text: input });
  // Once per turn, not per step: the ledger only grows at the end of a step, so
  // the request stays byte-identical across the steps of one turn. The same read
  // also yields this branch's previous row, so cache-miss detection is free.
  const signals = await ledgerSignals(
    deps.ledgerPath,
    deps.session.id,
    deps.session.currentBranchId,
  );
  const estimateRatio = signals.ratio;
  let previousRow: LedgerRow | null = signals.previous;

  try {
    for (let step = 1; step <= maxSteps; step += 1) {
      if (deps.signal?.aborted) {
        aborted = true;
        break;
      }
      steps = step;
      const { request, report } = buildRequest(
        deps.session,
        deps.session.currentBranchId,
        {
          ...optimizeOptions(deps.config),
          estimateRatio,
          ...(deps.systemPrompt === undefined
            ? {}
            : { systemPrompt: deps.systemPrompt }),
          ...deps.optimize,
          tools: deps.registry.specs(),
          stream: true,
        },
      );
      emit({ type: "optimized", report });
      // Refuse rather than send a request that cannot fit: the clamp would
      // otherwise promise room the window does not have.
      if (report.refused) {
        turnError = report.refused;
        emit({ type: "error", message: turnError });
        await deps.session.appendEvent("error", {
          reason: "prompt_too_large",
          message: turnError,
        });
        break;
      }

      const stepStartedAt = now();
      const streamed = await deps.provider.stream(request, deps.signal, {
        onDelta: (delta) => {
          if (delta.type === "reasoning")
            emit({ type: "reasoning_delta", delta });
          else if (delta.type === "text") emit({ type: "text_delta", delta });
          else emit({ type: "tool_call_delta", delta }); // argument fragments, never answer text
          try {
            deps.ext?.noteStream({
              kind: delta.type,
              chars: delta.size,
              atMs: delta.at,
            });
          } catch {
            // observer-only: the stream never waits on extensions
          }
        },
      });
      const endedAt = now();
      const usage = deriveTurnUsage({
        model: request.model,
        estInput: report.estInput,
        usage: streamed.usage,
        startedAt: stepStartedAt,
        firstTokenAt: streamed.firstTokenAt,
        endedAt,
      });
      stepUsages.push(usage);
      if (firstTokenAt === null && streamed.firstTokenAt !== null)
        firstTokenAt = streamed.firstTokenAt;
      // EOF with no `[DONE]` and no finish_reason is a truncated stream, not an
      // answer. Record what arrived, refuse to run half-parsed tool calls, and
      // never let the partial text stand as the turn's answer.
      const truncated =
        !streamed.terminated &&
        streamed.aborted !== true &&
        deps.signal?.aborted !== true;
      if (streamed.content !== "" && !truncated) text = streamed.content;

      await deps.session.appendEvent("assistant_message", {
        text: streamed.content,
        reasoning: streamed.reasoning,
        model: streamed.model ?? request.model,
        stopReason: streamed.stopReason,
        step,
        ...(truncated ? { truncated: true } : {}),
      });
      if (truncated) {
        turnError = `stream ended without [DONE] or a finish_reason after ${streamed.chars} chars`;
        await deps.session.appendEvent("error", {
          reason: "truncated_stream",
          message: turnError,
        });
        emit({ type: "error", message: turnError });
      }

      const calls = streamed.toolCalls;
      toolCalls += calls.length;

      // Every call that was DECLARED gets exactly one result, even if this block
      // throws. Both halves matter and they are not the same set: a dangling
      // `tool_call` cannot be satisfied by any later request, and a `tool_result`
      // for an id the assistant message never declared makes the request invalid
      // too. So track what actually landed on the log, not what we intended.
      const declared = new Set<WireToolCall>();
      const ran = new Set<WireToolCall>();
      let bodyFailed = false;
      try {
        for (const call of calls) {
          await deps.session.appendEvent("tool_call", {
            callId: call.id,
            name: call.name,
            args: call.args,
          });
          declared.add(call);
        }
        for (const call of calls) {
          if (deps.signal?.aborted || truncated) break;
          emit({ type: "tool_call", call });
          // The sole veto gate: a veto skips exactly this run and writes a
          // reasoned ok:false result. Siblings are unaffected.
          const verdict = await gateCheck(deps.ext, call.name, call.args);
          const outcome =
            verdict.veto === true
              ? {
                  ok: false,
                  output:
                    verdict.reason ?? `blocked by extension: ${call.name}`,
                }
              : await deps.registry.run(call.name, call.args, toolCtx);
          emit({
            type: "tool_result",
            name: call.name,
            ok: outcome.ok,
            output: outcome.output,
          });
          await deps.session.appendEvent("tool_result", {
            callId: call.id,
            name: call.name,
            ok: outcome.ok,
            output: outcome.output,
          });
          await gateCall(deps.ext, (g) =>
            g.noteTool(call.name, outcome.ok, outcome.output),
          );
          ran.add(call);
        }
      } catch (err) {
        bodyFailed = true;
        throw err;
      } finally {
        let stubFailure: unknown;
        try {
          for (const call of calls) {
            // Only declared-and-unrun calls may be stubbed.
            if (!declared.has(call) || ran.has(call)) continue;
            await deps.session.appendEvent("tool_result", {
              callId: call.id,
              name: call.name,
              ok: false,
              output: truncated
                ? "not executed: stream ended without a terminator"
                : "not executed: turn aborted",
            });
          }
        } catch (err) {
          stubFailure = err;
        }
        if (stubFailure !== undefined) {
          // A failed stub leaves a dangling call — the very state this block
          // exists to prevent — so it must never be silent. The body's error, if
          // there is one, still wins the throw.
          try {
            emit({
              type: "error",
              message: `tool_result stub failed: ${String(stubFailure)}`,
            });
          } catch {
            // reporting is best-effort; it must not replace the real error
          }
          if (!bodyFailed) throw stubFailure;
        }
      }

      // usage lands last in the step: the event order the log promises is
      // user_message -> assistant_message -> tool_call -> tool_result -> usage
      await deps.session.appendEvent("usage", {
        scope: "step",
        model: usage.model,
        step,
        estInput: usage.estInput,
        input: usage.input,
        output: usage.output,
        reasoning: usage.reasoning,
        cachedRead: usage.cachedRead,
        cacheWrite: usage.cacheWrite,
        ttftMs: usage.ttftMs,
        durationMs: usage.durationMs,
        tokPerSec: usage.tokPerSec,
        estimated: usage.estimated,
        stopReason: streamed.stopReason,
      });

      const row = ledgerRow({
        report,
        usage,
        sessionId: deps.session.id,
        branchId: deps.session.currentBranchId,
        prevCachedRead: previousRow?.cachedRead ?? null,
        aborted: streamed.aborted || deps.signal?.aborted === true,
      });
      // Priced before anything is written, so the row on disk is self-describing:
      // the ledger always records the miss and its token cost, whether or not the
      // notice is enabled. Only the talking is configurable.
      const notice = detectCacheMiss(previousRow, row);
      if (notice) row.cacheMiss = true;
      if (deps.ledgerPath) {
        try {
          await appendLedger(row, deps.ledgerPath);
        } catch (err) {
          emit({
            type: "error",
            message: `ledger write failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      totals = addUsage(totals, usage);
      emit({ type: "usage", usage, totals, ledger: row });
      if (notice && deps.config.notices.cacheMiss)
        emit({ type: "notice", kind: notice.kind, message: notice.message });
      previousRow = row;

      if (streamed.aborted || deps.signal?.aborted === true) {
        aborted = true;
        break;
      }
      if (truncated) break;
      if (calls.length === 0) break;
      if (step === maxSteps)
        emit({
          type: "error",
          message: `stopped after ${maxSteps} steps with tool calls still pending`,
        });
    }
  } catch (err) {
    // A provider throw must not escape the loop: the log has to close, cleanup
    // has to run, and the caller needs a well-formed result to exit on rather
    // than a stack trace.
    turnError = err instanceof Error ? err.message : String(err);
    emit({ type: "error", message: turnError });
    try {
      await deps.session.appendEvent("error", {
        reason: "provider_error",
        message: turnError,
      });
    } catch {
      // the log write is what failed; the result still stands
    }
  }

  const turnEndedAt = now();
  const rolled = rollUp(stepUsages, {
    model: deps.config.model,
    startedAt: turnStartedAt,
    endedAt: turnEndedAt,
    firstTokenAt,
  });
  // One turn-scoped usage event: the per-call rows above are what the provider
  // charged, this is what the turn cost. It is the line print mode shows.
  if (steps > 0) {
    await deps.session.appendEvent("usage", {
      scope: "turn",
      model: rolled.model,
      steps,
      estInput: rolled.estInput,
      input: rolled.input,
      output: rolled.output,
      reasoning: rolled.reasoning,
      cachedRead: rolled.cachedRead,
      cacheWrite: rolled.cacheWrite,
      ttftMs: rolled.ttftMs,
      durationMs: rolled.durationMs,
      tokPerSec: rolled.tokPerSec,
      estimated: rolled.estimated,
      toolCalls,
    });
  }
  const turnDone = countTurn(totals);
  if (aborted) {
    await deps.session.appendEvent("error", {
      reason: "aborted",
      turnMs: now() - turnStartedAt,
    });
    emit({ type: "aborted", reason: "signal" });
  }

  await gateCall(deps.ext, (g) => g.turnEnd(rolled, turnDone));

  return {
    text,
    usage: rolled,
    totals: turnDone,
    steps,
    toolCalls,
    aborted,
    error: turnError,
  };
}
