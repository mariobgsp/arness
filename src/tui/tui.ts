/**
 * INLINE renderer only. No alt-screen escapes, no mouse sequences, no second
 * renderer. The transcript appends to stdout; the status line rewrites stderr
 * via carriage-return clear at 100ms; text is coalesced at 16ms through the
 * existing `createCoalescer`. The loop emit seam is the ONLY input: this module
 * subscribes to LoopEvent and follows the per-event screen map.
 */

import { createHash } from "node:crypto";
import { emitKeypressEvents } from "node:readline";

import {
  runTurn,
  type LoopDeps,
  type LoopEvent,
  type TurnResult,
} from "../core/loop.ts";
import { createCoalescer, type Coalescer } from "../core/render.ts";
import {
  estimateTokens,
  formatCount,
  formatTotals,
  formatTurnLine,
  percent,
  type SessionTotals,
  type TurnUsage,
} from "../core/tokens.ts";
import { formatInline } from "../optimizer/report.ts";
import type { Session } from "../core/session.ts";
import {
  parseSlash,
  runLocal,
  CommandError,
  type ExtCommandTable,
  type ParsedSlash,
} from "../core/commands.ts";
import { loadTheme, paint, type Theme, type ThemeMode } from "./theme.ts";
import { keyToAction, LineBuffer, type Keypress } from "./input.ts";
import type { ArnessConfig } from "../core/config.ts";

/* ------------------------------------------------------------------ */
/* Raw mode: always restored. try/finally in startTui plus SIGINT and  */
/* SIGTERM handlers here. A leaked raw mode is a release-blocking      */
/* defect, so the handlers are injectable and tested without a PTY.    */
/* ------------------------------------------------------------------ */

export interface RawStdin {
  isTTY?: boolean;
  setRawMode(mode: boolean): void;
  on(event: string, fn: (...args: unknown[]) => void): void;
  off(event: string, fn: (...args: unknown[]) => void): void;
  resume(): void;
  pause(): void;
}

/** process.stdin narrowed to what the TUI touches. process.stdin always
 *  carries setRawMode; the guard is isTTY, checked at each call site. */
function rawStdin(): RawStdin {
  return process.stdin as RawStdin;
}

export interface SignalSource {
  on(event: string, fn: () => void): void;
  off(event: string, fn: () => void): void;
  kill(pid: number, signal: string): void;
  pid: number;
}

const realSignals: SignalSource = {
  on: (e, f) => process.on(e, f),
  off: (e, f) => process.off(e, f),
  kill: (pid, sig) => process.kill(pid, sig as NodeJS.Signals),
  pid: process.pid,
};

export function attachRawMode(
  stdin: RawStdin,
  signals: SignalSource = realSignals,
): () => void {
  let live = false;
  if (stdin.isTTY) {
    stdin.setRawMode(true);
    live = true;
  }
  const restore = (): void => {
    if (!live) return;
    live = false;
    try {
      stdin.setRawMode(false);
    } catch {
      // already gone; the terminal is not ours to fix
    }
  };
  const onInt = (): void => {
    restore();
    signals.off("SIGINT", onInt);
    signals.off("SIGTERM", onTerm);
    signals.kill(signals.pid, "SIGINT");
  };
  const onTerm = (): void => {
    restore();
    signals.off("SIGINT", onInt);
    signals.off("SIGTERM", onTerm);
    signals.kill(signals.pid, "SIGTERM");
  };
  signals.on("SIGINT", onInt);
  signals.on("SIGTERM", onTerm);
  return () => {
    restore();
    signals.off("SIGINT", onInt);
    signals.off("SIGTERM", onTerm);
  };
}

/* ------------------------------------------------------------------ */
/* Status line: single stderr line, nothing recomputed. The model is a */
/* last-chunk echo (display only), totals come from usage events,      */
/* tok/s + ttft ride on TurnUsage, formatInline is verbatim, and the   */
/* theme source/variant are verbatim. No Date.now anywhere near here.  */
/* ------------------------------------------------------------------ */

export interface StatusState {
  model: string | null;
  totals: SessionTotals;
  lastUsage: TurnUsage | null;
  /** formatInline(ledger), verbatim. */
  lastInline: string | null;
  themeSource: string;
  themeVariant: string;
  contextWindow: number;
  /** chars/4 estimate shown with `~` until provider usage lands. */
  estInput: number;
  reasoningChars: number;
  toolFragment: { name: string; bytes: number } | null;
  busy: boolean;
}

export function renderStatus(s: StatusState): string {
  const head = s.busy ? "…" : "";
  const model = s.model ?? "…";
  const ctx =
    s.totals.input > 0
      ? `ctx ${percent(s.totals.input, s.contextWindow)}%`
      : `ctx ~${formatCount(s.estInput)}`;
  const toks =
    `${formatCount(s.totals.input)} in` +
    `/${formatCount(s.totals.output)} out` +
    `/${formatCount(s.totals.cachedRead)} cached`;
  const rate =
    s.lastUsage?.tokPerSec !== null && s.lastUsage?.tokPerSec !== undefined
      ? `${s.lastUsage.tokPerSec.toFixed(1)} tok/s`
      : "— tok/s";
  const ttft =
    s.lastUsage?.ttftMs !== null && s.lastUsage?.ttftMs !== undefined
      ? `ttft ${(s.lastUsage.ttftMs / 1000).toFixed(1)}s`
      : "ttft —";
  const parts = [
    `${head}[${model}]`,
    ctx,
    `${s.totals.turns}t ${toks}`,
    `${rate} ${ttft}`,
    s.lastInline ?? "—",
    `theme:${s.themeSource}/${s.themeVariant}`,
  ];
  if (s.reasoningChars > 0)
    parts.push(`…reasoning ${formatCount(s.reasoningChars)} chars`);
  if (s.toolFragment)
    parts.push(`tool:${s.toolFragment.name} (+${s.toolFragment.bytes} bytes)`);
  return parts.join(" · ");
}

/* ------------------------------------------------------------------ */
/* Transcript map. reasoning and tool_call_delta return null: status   */
/* only, never the transcript. Fragments are NOT text.                 */
/* ------------------------------------------------------------------ */

export interface TranscriptSink {
  /** Streaming text (coalesced by the caller). */
  text(chunk: string): void;
  /** One complete line. */
  line(text: string): void;
}

export interface EventContext {
  status: StatusState;
  debug: boolean;
  verbose: boolean;
  theme: Theme;
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

/** First line of args, capped: the collapsed tool one-liner. */
function oneLine(text: string, width = 80): string {
  const first = text.split("\n")[0] ?? "";
  return first.length > width ? `${first.slice(0, width - 1)}…` : first;
}

/** Display-only truncation of tool output. The optimizer's own compression is
 *  a request concern; this only keeps a chatty tool from flooding scrollback. */
/**
 * Display ceiling, not compression. The request path already carries whatever the
 * optimizer compressed; this only bounds what the transcript shows, so a 1 MB tool
 * result cannot flood scrollback. Nothing here is lost: it is complete in the
 * session log, and --debug/verbose prints it whole. 10 lines / 800 chars.
 */
function truncateOutput(output: string, maxLines = 10, maxChars = 800): string {
  const lines = output.split("\n");
  const head = lines.slice(0, maxLines).join("\n");
  const cut = head.length > maxChars ? head.slice(0, maxChars) : head;
  const droppedChars = output.length - cut.length;
  if (droppedChars <= 0) return output;
  return `${cut}\n…(${formatCount(droppedChars)} chars more)`;
}

export function handleLoopEvent(
  event: LoopEvent,
  sink: TranscriptSink,
  ctx: EventContext,
): void {
  const st = ctx.status;
  switch (event.type) {
    case "turn_start":
      sink.line(`> ${event.input}`);
      st.reasoningChars = 0;
      st.toolFragment = null;
      st.busy = true;
      return;
    case "text_delta":
      sink.text(event.delta.text);
      return;
    case "reasoning_delta":
      // Status only, never the transcript.
      st.reasoningChars += event.delta.size;
      return;
    case "tool_call_delta": {
      // Fragments are not text: name plus byte size on status.
      const prev = st.toolFragment;
      const name = event.delta.name ?? prev?.name ?? "…";
      st.toolFragment = {
        name,
        bytes: (prev?.bytes ?? 0) + event.delta.size,
      };
      return;
    }
    case "tool_call": {
      const args = event.call.args;
      sink.line(
        paint(
          ctx.theme,
          "muted",
          `● ${event.call.name}(${shortHash(args)} ${oneLine(args)})`,
        ),
      );
      st.toolFragment = null;
      return;
    }
    case "tool_result": {
      const mark = event.ok ? "✓" : "✗";
      const token = event.ok ? "success" : "error";
      const body = ctx.verbose ? event.output : truncateOutput(event.output);
      sink.line(paint(ctx.theme, token, `${mark} ${event.name}`));
      if (body !== "") sink.line(body);
      return;
    }
    case "usage":
      st.totals = event.totals;
      st.lastUsage = event.usage;
      // Last-chunk echo, display only: never a cache key, never routing.
      if (event.usage.model !== "") st.model = event.usage.model;
      if (event.ledger) st.lastInline = formatInline(event.ledger);
      if (event.ledger) sink.line(formatInline(event.ledger));
      sink.line(formatTurnLine(event.usage));
      return;
    case "notice":
      // Transcript, with the token counts attached verbatim.
      sink.line(`! ${event.message}`);
      return;
    case "optimized":
      if (ctx.debug) sink.line(`…optimized ${event.report.stablePrefixHash}`);
      return;
    case "aborted":
      sink.line(`! aborted (${event.reason})`);
      st.busy = false;
      return;
    case "error":
      sink.line(`! error: ${event.message}`);
      st.busy = false;
      return;
    default: {
      // Compile-time exhaustiveness, kept last: a new LoopEvent variant fails
      // tsc here instead of rendering as silence.
      const _exhaustive: never = event;
      void _exhaustive;
      break;
    }
  }
}

/* ------------------------------------------------------------------ */
/* The TUI itself.                                                     */
/* ------------------------------------------------------------------ */

export interface TuiOptions {
  debug?: boolean;
  verbose?: boolean;
  now?: () => number;
}

export interface TuiDeps {
  session: Session;
  provider: LoopDeps["provider"];
  registry: LoopDeps["registry"];
  config: ArnessConfig;
  ledgerPath: string;
  systemPrompt: string;
  contextWindow: number;
  themeMode: ThemeMode;
  /** Frozen skill map reader, same one print mode uses. Without it `/skill`
   *  has nothing to resolve against. */
  readSkill?: (name: string) => Promise<string | null>;
  /** `/memory` reporter, owned by the memory capability. */
  memoryReport?: () => string;
  /** `/learn`: run a review now and return its report. */
  learnRun?: () => Promise<string>;
  /** After every completed turn: the review capability's cadence hook. Returns
   *  the one line to show when a review ran ("" when none did). */
  reviewTurn?: (ok: boolean) => Promise<string>;
  /** Called once per turn: the memory capability's per-turn refusal cap is
   *  per-turn, so it must not wedge the session across turns. */
  memoryTurn?: () => void;
  onThemeMode?: (mode: ThemeMode) => void;
  /** Extension slash commands, dispatched after the builtins. */
  extCommands?: ExtCommandTable;
  /**
   * Extension gate (hooks plus veto). Without it the TUI bypasses every guard:
   * no turn hooks, no stream hooks, no vetoes. Same field print mode passes.
   */
  ext?: LoopDeps["ext"];
}

export async function startTui(
  deps: TuiDeps,
  opts: TuiOptions = {},
): Promise<number> {
  const now = opts.now ?? (() => Date.now());
  const stdin = rawStdin();
  const stdout = process.stdout;
  const stderr = process.stderr;

  // Restore the terminal before dying: this handler runs outside the try/finally
  // around the tick loop, so an exit or a throw here would otherwise leak raw mode.
  stdout.on("error", (err: NodeJS.ErrnoException) => {
    restoreRaw();
    if (err.code === "EPIPE") process.exit(0);
    sink.line(`! stdout error: ${err.message}`);
    quit = true;
  });

  const loaded = await loadTheme({ mode: deps.themeMode });
  let theme = loaded.theme;
  const themeSource = { v: loaded.source };
  const themeVariant = { v: loaded.variant };
  let themeMode = deps.themeMode;

  const totals: SessionTotals = {
    turns: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cachedRead: 0,
    cacheWrite: 0,
  };
  const status: StatusState = {
    model: null,
    totals,
    lastUsage: null,
    lastInline: null,
    themeSource: themeSource.v,
    themeVariant: themeVariant.v,
    contextWindow: deps.contextWindow,
    estInput: 0,
    reasoningChars: 0,
    toolFragment: null,
    busy: false,
  };

  // Regions: transcript appends to stdout (16ms), status rewrites stderr
  // (100ms). Do not invent a second throttle.
  const out: Coalescer = createCoalescer((t) => stdout.write(t), {
    minIntervalMs: 16,
  });
  const statusLine: Coalescer = createCoalescer(
    (t) => {
      if (stderr.isTTY) stderr.write(`\r\x1b[2K${t}`);
    },
    { minIntervalMs: 100 },
  );
  const sink: TranscriptSink = {
    text: (chunk) => out.push(chunk),
    line: (text) => out.push(`${text}\n`),
  };
  const ectx: EventContext = {
    status,
    debug: opts.debug ?? false,
    verbose: opts.verbose ?? false,
    theme,
  };
  const pushStatus = (): void => {
    statusLine.push(renderStatus(status));
  };

  const restoreRaw = attachRawMode(stdin);
  emitKeypressEvents(process.stdin);

  const line = new LineBuffer();
  let quit = false;
  let eofCount = 0;
  let busyNoticed = false;
  let lastCtrlC = -Infinity;
  let controller: AbortController | null = null;

  const redraw = (): void => {
    if (!stdout.isTTY) return;
    stdout.write(`\r\x1b[2K> ${line.value}`);
    const back = line.value.length - line.cursor;
    if (back > 0) stdout.write(`\x1b[${back}D`);
  };

  const emit = (event: LoopEvent): void => {
    handleLoopEvent(event, sink, ectx);
    pushStatus();
  };

  const runPrompt = async (prompt: string): Promise<void> => {
    deps.memoryTurn?.();
    controller = new AbortController();
    status.busy = true;
    const loopDeps: LoopDeps = {
      provider: deps.provider,
      session: deps.session,
      registry: deps.registry,
      config: deps.config,
      cwd: deps.config.cwd,
      ledgerPath: deps.ledgerPath,
      systemPrompt: deps.systemPrompt,
      signal: controller.signal,
      emit,
      totals: status.totals,
      ext: deps.ext,
    };
    try {
      const result: TurnResult = await runTurn(loopDeps, prompt);
      status.totals = result.totals;
      if (result.usage.model !== "") status.model = result.usage.model;
      out.push("\n");
      sink.line(formatTotals(result.totals));
      // Cadence-gated auto-learn, opt-in and off by default: nothing is forked
      // and no token is spent until review.everyTurns or review.onSessionEnd
      // asks for it. An aborted or failed turn is never reviewed.
      if (deps.reviewTurn) {
        const report = await deps.reviewTurn(
          !result.aborted && result.error === null,
        );
        if (report !== "") sink.line(report);
      }
    } finally {
      status.busy = false;
      controller = null;
      status.reasoningChars = 0;
      status.toolFragment = null;
      out.flush();
      pushStatus();
    }
  };

  const onKeypress = async (...args: unknown[]): Promise<void> => {
    const key = args[1] as Keypress | undefined;
    void args[0];
    const action = keyToAction(key ?? {});
    if (action.kind === "quit") {
      const t = now();
      if (status.busy && controller) controller.abort();
      if (t - lastCtrlC < 800) {
        quit = true;
        if (controller) controller.abort();
        stdin.off("keypress", onKeypress);
      } else {
        lastCtrlC = t;
        sink.line("! press Ctrl+C again to quit");
      }
      return;
    }
    if (status.busy) {
      // Queue-while-busy is out: only abort reaches an in-flight turn. Anything
      // else used to vanish silently mid-turn; say so once instead of eating it.
      if (action.kind === "abort" && controller) controller.abort();
      else if (!busyNoticed) {
        busyNoticed = true;
        sink.line("! turn in flight — input ignored (Esc aborts)");
      }
      return;
    }
    busyNoticed = false;
    switch (action.kind) {
      case "abort":
        return; // noop on an empty idle line
      case "eof":
        if (line.value === "") {
          eofCount += 1;
          if (eofCount >= 2) {
            quit = true;
            stdin.off("keypress", onKeypress);
          } else sink.line("! press Ctrl+D again to quit");
        }
        return;
      case "spacing":
        sink.line("\n\n");
        redraw();
        return;
      case "submit": {
        const decision = line.submitOrNewline();
        if (decision === "newline") {
          redraw();
          return;
        }
        const prompt = line.commit();
        eofCount = 0;
        out.flush();
        if (prompt.trim() === "") {
          redraw();
          return;
        }
        const slash: ParsedSlash | CommandError | null = (() => {
          try {
            return parseSlash(prompt.trimStart());
          } catch (err) {
            return err instanceof CommandError
              ? err
              : new CommandError(String(err));
          }
        })();
        if (slash instanceof CommandError) {
          sink.line(`! ${slash.message}`);
          redraw();
          return;
        }
        if (slash) {
          try {
            const res = await runLocal(
              slash,
              {
                session: deps.session,
                ledgerPath: deps.ledgerPath,
                themeMode: () => themeMode,
                setThemeMode: (m) => {
                  themeMode = m;
                  deps.onThemeMode?.(m);
                },
                ...(deps.readSkill ? { readSkill: deps.readSkill } : {}),
                ...(deps.memoryReport
                  ? { memoryReport: deps.memoryReport }
                  : {}),
                ...(deps.learnRun ? { learnRun: deps.learnRun } : {}),
              },
              deps.extCommands,
            );
            if (res.output !== "") sink.line(res.output);
            // Re-resolve the palette so a /theme switch shows up at once.
            const re = await loadTheme({ mode: themeMode });
            theme = re.theme;
            ectx.theme = re.theme;
            themeSource.v = re.source;
            themeVariant.v = re.variant;
            status.themeSource = re.source;
            status.themeVariant = re.variant;
            if (res.quit) {
              quit = true;
              stdin.off("keypress", onKeypress);
            }
          } catch (err) {
            sink.line(`! ${err instanceof Error ? err.message : String(err)}`);
          }
          redraw();
          return;
        }
        eofCount = 0;
        // runTurn contains provider throws internally, but the post-catch tail
        // (usage + ledger session appends) can still reject. An unhandled
        // rejection here would skip restoreRaw and hang the tick loop, so this
        // catch is load-bearing, not defensive.
        try {
          await runPrompt(prompt);
        } catch (err) {
          sink.line(`! ${err instanceof Error ? err.message : String(err)}`);
          controller?.abort();
        }
        redraw();
        return;
      }
      default: {
        const r = line.apply(action);
        void r;
        eofCount = 0;
        status.estInput = estimateTokens(line.value);
        pushStatus();
        redraw();
      }
    }
  };

  try {
    sink.line(
      `arness — interactive (theme:${themeSource.v}/${themeVariant.v})`,
    );
    sink.line("Enter submits · Esc aborts · /help for commands");
    out.flush();
    redraw();
    stdin.on("keypress", onKeypress);
    // Without this nothing ever flows: emitKeypressEvents does not resume a
    // paused stream, so the TUI would print its banner and go deaf.
    stdin.resume();
    statusLine.push(renderStatus(status));
    await new Promise<void>((resolve) => {
      const tick = (): void => {
        if (quit) {
          stdin.off("keypress", onKeypress);
          resolve();
          return;
        }
        setTimeout(tick, 50).unref?.();
      };
      tick();
    });
  } finally {
    out.stop();
    statusLine.stop();
    if (stderr.isTTY) stderr.write("\r\x1b[2K");
    stdin.off("keypress", onKeypress);
    stdin.pause();
    restoreRaw();
  }
  return 0;
}

/** Replay LoopEvents (one JSON object per line) into a sink: the PTY-less
 *  harness for the screen map. Returns the captured transcript + status. */
export async function replayFixture(
  lines: string[],
  opts: { debug?: boolean; verbose?: boolean } = {},
): Promise<{ transcript: string; status: StatusState }> {
  const loaded = await loadTheme({ mode: "dark" });
  const status: StatusState = {
    model: null,
    totals: {
      turns: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cachedRead: 0,
      cacheWrite: 0,
    },
    lastUsage: null,
    lastInline: null,
    themeSource: loaded.source,
    themeVariant: loaded.variant,
    contextWindow: 200_000,
    estInput: 0,
    reasoningChars: 0,
    toolFragment: null,
    busy: false,
  };
  let transcript = "";
  const sink: TranscriptSink = {
    text: (c) => {
      transcript += c;
    },
    line: (t) => {
      transcript += `${t}\n`;
    },
  };
  const ctx: EventContext = {
    status,
    debug: opts.debug ?? false,
    verbose: opts.verbose ?? false,
    theme: loaded.theme,
  };
  for (const l of lines) {
    if (l.trim() === "") continue;
    let event: LoopEvent;
    try {
      event = JSON.parse(l) as LoopEvent;
    } catch (err) {
      throw new Error(
        `bad fixture line: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    handleLoopEvent(event, sink, ctx);
  }
  return { transcript, status };
}
