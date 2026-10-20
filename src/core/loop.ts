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
import type { Event, EventKind } from "./events.ts";
import { decide, type ApprovalTable, type ApprovalVerdict } from "./approvals.ts";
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
  usageEventData,
  type LedgerRow,
} from "../optimizer/report.ts";

/** Union of per-step filter hit counts, for the turn roll-up. */
function mergeHits(
  a: Record<string, number>,
  b: Record<string, number> | undefined,
): Record<string, number> {
  if (b === undefined) return a;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] ?? 0) + v;
  return out;
}

/** Tool arguments arrive as the raw JSON string the provider streamed. An
 *  approval rule that scopes on a path needs them as an object; anything
 *  unparseable becomes `{}`, which matches no path scope and therefore never
 *  accidentally allows. */
function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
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
  /** Why this turn's prefix is expected to differ from the last one on this
   *  branch. Set by the cockpit when a figure switch is the cause, so the
   *  re-read is labelled expected instead of being reported as our bug. */
  cacheReason?: string;
  /** The figure this turn belongs to, when one is in play. */
  figure?: string | null;
  /** Core approval rules. Absent means "no table", which still asks: the
   *  default is `ask`, so a missing table is the safe state, not an open one. */
  approvals?: ApprovalTable;
  /** Called when a rule says `ask`. Return true to proceed. A front-end with no
   *  way to ask (print mode) passes one that refuses, so an unanswerable prompt
   *  fails closed. */
  confirm?: (approval: ApprovalVerdict, call: WireToolCall) => Promise<boolean>;
  /** Called after every event is appended AND indexed. The derived index hooks
   *  in here rather than the loop importing `src/gui/`, which would invert the
   *  core/ext-style boundary: a turn must not know that a read model exists. */
  onEvent?: (event: Event) => void | Promise<void>;
}export type StreamKind = "text" | "reasoning" | "tool_call";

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
  /**
   * The ONLY way this loop appends. Routing all eleven call sites through one
   * helper is what makes `onEvent` reliable: a site cannot forget it, so the
   * derived index cannot silently fall behind the log. An index failure is
   * reported and swallowed — observability never fails a turn.
   */
  const append = async (
    kind: EventKind,
    data: Record<string, unknown>,
  ): Promise<Event> => {
    const event = await deps.session.appendEvent(kind, data);
    if (deps.onEvent === undefined) return event;
    try {
      await deps.onEvent(event);
    } catch (err) {
      emit({
        type: "error",
        message: `index write failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return event;
  };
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
  /** Priced per-provider-call rows, so the turn roll-up can aggregate the cache
   *  diagnosis without re-reading the ledger. */
  const stepRows: LedgerRow[] = [];
  let firstTokenAt: number | null = null;

  emit({ type: "turn_start", input });
  await gateCall(deps.ext, (g) => g.turnStart(input));
  await append("user_message", { text: input });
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
        await append("error", {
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

      await append("assistant_message", {
        text: streamed.content,
        reasoning: streamed.reasoning,
        model: streamed.model ?? request.model,
        stopReason: streamed.stopReason,
        step,
        ...(truncated ? { truncated: true } : {}),
      });
      if (truncated) {
        turnError = `stream ended without [DONE] or a finish_reason after ${streamed.chars} chars`;
        await append("error", {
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
          await append("tool_call", {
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
          // reasoned ok:false result. Siblings are unaffected. Two gates stack
          // here — the extension's veto, then the core approval table — and
          // either one is enough to stop a call.
          const extVerdict = await gateCheck(deps.ext, call.name, call.args);
          // A path-scoped rule needs the arguments as an object, and `args`
          // arrives as the raw JSON string the provider sent. Unparseable args
          // mean an EMPTY object: no path can match, so a scoped rule cannot
          // accidentally allow a call whose arguments nobody could read.
          const parsedArgs = parseToolArgs(call.args);
          const approval =
            deps.approvals === undefined
              ? null
              : decide(deps.approvals, { tool: call.name, args: parsedArgs });
          // A rule that says `ask` with nobody to ask REFUSES. Failing open here
          // would mean a headless `arness -p` silently runs whatever the model
          // asked for, which is exactly what the rule was written to stop.
          const asked =
            approval !== null && approval.decision === "ask"
              ? deps.confirm === undefined
                ? false
                : await deps.confirm(approval, {
                    id: call.id,
                    name: call.name,
                    args: call.args,
                  })
              : null;
          const verdict =
            extVerdict.veto === true
              ? extVerdict
              : approval !== null && approval.decision === "deny"
                ? { veto: true, reason: approval.reason }
                : approval !== null && approval.decision === "ask" && asked === false
                  ? { veto: true, reason: `${call.name} was not approved` }
                  : { veto: false };
          if (asked !== null)
            emit({ type: "notice", kind: "approval", message: approval?.reason ?? "" });
          const startedAt = now();
          const outcome =
            verdict.veto === true
              ? {
                  ok: false,
                  output:
                    verdict.reason ?? `blocked by extension: ${call.name}`,
                }
              : await deps.registry.run(call.name, call.args, toolCtx);
          // Instrument: the loop used to read only `ok` and `output` and throw
          // `meta` away, so a subagent's role/depth/tokens/truncated and any
          // future tool's own counters never reached the log. Duration and the
          // result's byte size are recorded here, where they are actually known.
          const durationMs = Math.max(0, now() - startedAt);
          const bytesOut = Buffer.byteLength(outcome.output, "utf8");
          const meta =
            outcome.meta !== undefined && outcome.meta !== null
              ? outcome.meta
              : undefined;
          emit({
            type: "tool_result",
            name: call.name,
            ok: outcome.ok,
            output: outcome.output,
          });
          await append("tool_result", {
            callId: call.id,
            name: call.name,
            ok: outcome.ok,
            output: outcome.output,
            durationMs,
            bytesOut,
            ...(meta !== undefined ? { meta } : {}),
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
            await append("tool_result", {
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

      const row = ledgerRow({
        report,
        usage,
        sessionId: deps.session.id,
        branchId: deps.session.currentBranchId,
        prevCachedRead: previousRow?.cachedRead ?? null,
        aborted: streamed.aborted || deps.signal?.aborted === true,
        cacheReason: deps.cacheReason ?? "",
        figure: deps.figure ?? null,
      });
      // Priced before anything is written, so the row on disk is self-describing:
      // the ledger always records the miss and its token cost, whether or not the
      // notice is enabled. Only the talking is configurable.
      const notice = detectCacheMiss(previousRow, row);
      if (notice) {
        row.cacheMiss = true;
        if (row.cacheReason === "") row.cacheReason = notice.kind;
      }

      // usage lands last in the step: the event order the log promises is
      // user_message -> assistant_message -> tool_call -> tool_result -> usage.
      // The event carries the priced row, so the derived index never has to read
      // the ledger back and the two can never disagree about a token count.
      await append(
        "usage",
        usageEventData(row, "step", {
          step,
          durationMs: usage.durationMs,
          estimated: usage.estimated,
          stopReason: streamed.stopReason,
        }),
      );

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
      stepRows.push(row);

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
      await append("error", {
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
    // The turn roll-up is derived from the step rows, so it carries their
    // aggregate cache diagnosis too: a turn whose only step re-read tokens has
    // a cost the graph must be able to show without re-reading the ledger.
    const last = stepRows[stepRows.length - 1];
    await append("usage", {
      scope: "turn",
      model: rolled.model,
      steps,
      estInput: rolled.estInput,
      input: rolled.input,
      output: rolled.output,
      reasoning: rolled.reasoning,
      cachedRead: rolled.cachedRead,
      cacheWrite: rolled.cacheWrite,
      missedTokens: Math.max(0, rolled.input - rolled.cachedRead),
      rereadTokens: stepRows.reduce((n, r) => n + r.rereadTokens, 0),
      cacheMiss: stepRows.some((r) => r.cacheMiss),
      cacheReason: deps.cacheReason ?? last?.cacheReason ?? "",
      systemHash: last?.systemHash ?? "",
      stablePrefixHash: last?.stablePrefixHash ?? "",
      rtk: stepRows.reduce(
        (acc, r) => ({
          bytesBefore: acc.bytesBefore + (r.rtk?.bytesBefore ?? 0),
          bytesAfter: acc.bytesAfter + (r.rtk?.bytesAfter ?? 0),
          changed: acc.changed + (r.rtk?.changed ?? 0),
          failOpen: acc.failOpen + (r.rtk?.failOpen ?? 0),
          savedTokens: acc.savedTokens + (r.rtk?.savedTokens ?? 0),
          filters: [...new Set([...acc.filters, ...(r.rtk?.filters ?? [])])],
          filterHits: mergeHits(acc.filterHits, r.rtk?.filterHits),
        }),
        {
          bytesBefore: 0,
          bytesAfter: 0,
          changed: 0,
          failOpen: 0,
          savedTokens: 0,
          filters: [] as string[],
          filterHits: {} as Record<string, number>,
        },
      ),
      ttftMs: rolled.ttftMs,
      durationMs: rolled.durationMs,
      tokPerSec: rolled.tokPerSec,
      estimated: rolled.estimated,
      aborted,
      toolCalls,
    });
  }
  const turnDone = countTurn(totals);
  if (aborted) {
    await append("error", {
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
