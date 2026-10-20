/**
 * INLINE renderer only. No alt-screen escapes, no mouse sequences, no second
 * renderer. The transcript appends to stdout; the status line rewrites stderr
 * via carriage-return clear at 100ms; text is coalesced at 16ms through the
 * existing `createCoalescer`. The loop emit seam is the ONLY input: this module
 * subscribes to LoopEvent and follows the per-event screen map.
 */

import { createHash } from "node:crypto";
import { emitKeypressEvents } from "node:readline";

import { basename } from "node:path";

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
import { loadTheme, paint, type Theme, type ThemeMode, type ThemeToken } from "./theme.ts";
import { keyToAction, LineBuffer, type Keypress } from "./input.ts";
import type { Ask } from "../core/connect.ts";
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

/** What the panel reports about the session, none of which is per-turn. */
export interface SessionInfo {
  /** Directory name: the panel's title and the compact line's tag. */
  project: string;
  /** Full path, so the bare name is never ambiguous. */
  projectPath: string;
  provider: string;
  baseUrl: string;
  /** `ExtensionLoader.load()`: names that loaded, and names that did not. */
  extLoaded: string[];
  extSkipped: { name: string; reason: string }[];
}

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
  /**
   * True between the first `text_delta` and the turn's end. `busy` covers both
   * the wait for the first token and the stream that follows; the panel shows
   * them differently, so they cannot be the same flag.
   */
  streaming: boolean;
  /** Session facts for the panel. */
  session: SessionInfo;
}

/**
 * Column where typed text starts inside the input box: the indent, the left
 * border, one inner space, then `> `. The box is drawn as `" " + "│" + " " +
 * "> " + text`, so column 5 is the first character of the input.
 */
const INPUT_LEAD = 5;

/** Session facts for the replay harness, which has no live session, provider or
 *  extension set to report. */
const NO_SESSION: SessionInfo = {
  project: "—",
  projectPath: "—",
  provider: "—",
  baseUrl: "",
  extLoaded: [],
  extSkipped: [],
};

/**
 * What the model is doing right now.
 *
 * `busy` alone only says "not idle". The label and the tool name are what you
 * actually read mid-turn, and they come free from state the region already
 * tracks for the transcript.
 */
export function activity(s: StatusState): string {
  if (!s.busy) return "idle";
  if (s.toolFragment !== null) return `tool ${s.toolFragment.name}`;
  if (s.reasoningChars > 0) return "reasoning";
  if (s.streaming) return "streaming";
  return "working…";
}

/**
 * Cache hit rate as a percentage.
 *
 * The denominator is the one `tokens.ts` already reports through `percent()`:
 * `formatInline` and `formatTotals` both print `cache N%` from
 * `cachedRead / input`, and the panel must not disagree with the optimizer line
 * beside it. `null` until the first provider usage lands — `percent()` answers
 * `0` for a zero denominator, and "no numbers yet" is a different claim from a
 * real 0% cache rate.
 */
export function cacheHitRate(s: StatusState): number | null {
  if (s.totals.input <= 0) return null;
  return percent(s.totals.cachedRead, s.totals.input);
}

/** Rendering options for {@link renderPanel}. */
export interface PanelView {
  /** Boxed layout instead of the single compact row. Bound to Ctrl+T. */
  detailed: boolean;
  columns: number;
  /** Omitted by tests, which assert on plain text. */
  theme?: Theme;
}

/**
 * One rounded enclosure, sized to the terminal.
 *
 * `composeRegion` caps every row at `columns - 1`, and a clipped box loses its
 * right border, so the width is chosen here rather than trimmed later. Each row
 * is padded to `cap` *before* it is painted: padding a painted string would
 * count escape bytes as columns and leave every row a different width.
 */
function enclosure(
  rows: { text: string; token: ThemeToken }[],
  title: string | null,
  view: PanelView,
): string[] {
  const p = (token: ThemeToken, text: string): string =>
    view.theme === undefined ? text : paint(view.theme, token, text);
  const w = Math.max(12, view.columns - 4);
  const cap = w - 2;
  const head = oneLine(title ?? "", Math.max(0, cap - 4));
  const top =
    head === ""
      ? "╭" + "─".repeat(w) + "╮"
      : "╭─ " + head + " " + "─".repeat(Math.max(0, w - head.length - 3)) + "╮";
  return [
    p("border", top),
    ...rows.map((r) => p("border", "│") + " " + p(r.token, r.text.padEnd(cap, " ")) + " " + p("border", "│")),
    p("border", "╰" + "─".repeat(w) + "╯"),
  ];
}

/**
 * The detail panel drawn under the input box.
 *
 * Compact is one row, so the chat keeps the scrollback; Ctrl+T swaps in the
 * boxed layout, which spends rows to put every figure on its own line. Both
 * carry the same facts — activity, model, cache, speed, project, extensions —
 * so the toggle re-arranges the panel, it never hides part of it.
 */
export function renderPanel(s: StatusState, view: PanelView): string[] {
  const p = (token: ThemeToken, text: string): string =>
    view.theme === undefined ? text : paint(view.theme, token, text);
  const hit = cacheHitRate(s);
  const model = s.model ?? "—";
  const rate =
    s.lastUsage?.tokPerSec === null || s.lastUsage?.tokPerSec === undefined
      ? "— tok/s"
      : `${s.lastUsage.tokPerSec.toFixed(1)} tok/s`;
  const ttft =
    s.lastUsage?.ttftMs === null || s.lastUsage?.ttftMs === undefined
      ? "ttft —"
      : `ttft ${(s.lastUsage.ttftMs / 1000).toFixed(1)}s`;
  const cache = hit === null ? "CH —" : `CH${hit}%`;
  const act = activity(s);
  const extCount = s.session.extLoaded.length;

  if (!view.detailed) {
    return [
      ` ${p(s.busy ? "accent" : "muted", s.busy ? "●" : "○")} ${p("fg", act)}` +
        ` · ${p("fg", model)}` +
        ` · ${p("accent", rate)}` +
        ` · ${p("fg", cache)}` +
        ` · ${p("muted", s.session.project)}` +
        ` · ${p("muted", `ext ${extCount}`)}`,
    ];
  }

  const toks =
    `${formatCount(s.totals.input)} in` +
    `/${formatCount(s.totals.output)} out` +
    `/${formatCount(s.totals.cachedRead)} cached`;
  const ctx =
    s.totals.input > 0
      ? `ctx ${percent(s.totals.input, s.contextWindow)}%`
      : `ctx ~${formatCount(s.estInput)}`;
  // Left-aligned label column. The reference footer reads as a table rather
  // than a sentence, so every value starts at the same column and the eye can
  // drop straight to the figure it wants.
  const skipped =
    s.session.extSkipped.length > 0 ? `  (${s.session.extSkipped.length} skipped)` : "";
  const extText = extCount === 0 ? "none" : `${s.session.extLoaded.join(", ")}${skipped}`;
  const cacheText =
    hit === null
      ? "—"
      : `${cache} · ${formatCount(s.totals.cachedRead)} read · ${formatCount(s.totals.cacheWrite)} write`;
  const L = (label: string): string => `${label.padEnd(7)}`;
  const rows: { text: string; token: ThemeToken }[] = [
    { text: `${s.busy ? "●" : "○"} ${act}`, token: s.busy ? "accent" : "muted" },
    { text: `${L("model")}${model}  ${s.session.provider}`, token: "fg" },
    { text: `${L("speed")}${rate} ${ttft}`, token: "fg" },
    { text: `${L("cache")}${cacheText}`, token: "fg" },
    { text: `${L("tokens")}${s.totals.turns}t ${toks} · ${ctx}`, token: "fg" },
    { text: `${L("ext")}${extText}`, token: "fg" },
    { text: `${L("path")}${s.session.projectPath}`, token: "muted" },
  ];
  if (s.lastInline !== null) rows.push({ text: s.lastInline, token: "muted" });
  return enclosure(rows, s.session.project, view).map((l) => " " + l);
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
  /**
   * True when the last transcript write did not end in a newline, so the next
   * one has to open its own line. Streaming text has no trailing newline until
   * the turn ends, and the collapsed tool one-liner used to land on the same row
   * as the tail of the answer (`...body text to stream.● read({...})`).
   */
  openLine: boolean;
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

/** First line of args, capped: the collapsed tool one-liner. */
/** SGR only: the region never emits other escapes inside a line. Sticky, so the
 *  match is anchored at the cursor: a plain `/` would search the whole rest of
 *  the string and happily match a reset far ahead, which turns a 200-character
 *  line into zero counted columns. */
const SGR = /\x1b\[[0-9;]*m/y;

/** Columns the terminal actually spends on `s`, ignoring colour codes. */
function visibleWidth(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

/**
 * First line of `text`, cut to `width` *visible* columns.
 *
 * This is the one place that decides how wide a region row may be, so it has to
 * measure what the terminal measures. A plain `length` counts the bytes of a
 * colour sequence, which cut a painted panel at a fraction of its real width and
 * left the row ending mid-escape — muted text bleeding into the next line, or a
 * box whose right border never arrived. Escapes are copied through untouched
 * and never counted.
 */
function oneLine(text: string, width = 80): string {
  const first = text.split("\n")[0] ?? "";
  if (visibleWidth(first) <= width) return first;
  let out = "";
  let vis = 0;
  let i = 0;
  // One column is spent on the ellipsis, matching the old slice-based cut.
  while (i < first.length && vis < width - 1) {
    SGR.lastIndex = i;
    const esc = SGR.exec(first);
    if (esc !== null) {
      out += esc[0];
      i += esc[0].length;
      continue;
    }
    out += first[i]!;
    vis++;
    i++;
  }
  // A cut line drops whatever closing sequence was still ahead of the cut.
  return `${out}…${out.includes("\x1b[") ? "\x1b[0m" : ""}`;
}

/**
 * The region drawing, extracted so it can be tested without a PTY.
 *
 * `drawRegion` used to be a closure inside `startTui` reaching for `stderr`, so
 * the one piece of code that has to agree with the terminal's line rules had no
 * test at all. Everything it depends on is passed in.
 *
 * Two invariants, both learned from a real terminal:
 *
 *   1. Lines are joined with CRLF. A bare LF is a line feed: it moves down a row
 *      but leaves the column alone, so every line after the first would be
 *      written starting at the end of the previous one.
 *   2. Lines are capped to `columns - 1`, so no drawn line can fill its row and
 *      wrap onto another. `eraseRegion` steps up exactly one row per drawn line;
 *      if a line wrapped, that count would be wrong and the erase would reach
 *      up into the chat. The status bar is routinely wider than the screen, so
 *      this is the common case, not an edge case.
 *
 * Returns the exact bytes to write, so a caller cannot reintroduce either bug by
 * joining the parts itself.
 */
export function composeRegion(lines: string[], columns: number): {
  text: string;
  rows: number;
} {
  const width = Math.max(2, columns);
  const rows = lines.map((l) => oneLine(l, width - 1));
  return { text: rows.join("\r\n"), rows: rows.length };
}

/** Display-only truncation of tool output. The optimizer's own compression is
 *  a request concern; this only keeps a chatty tool from flooding scrollback. */
/**
 * Display ceiling, not compression. The request path already carries whatever the
 * optimizer compressed; this only bounds what the transcript shows, so a 1 MB tool
 * result cannot flood scrollback. Nothing here is lost: it is complete in the
 * session log, and --debug/verbose prints it whole. 10 lines / 800 chars.
 */
/**
 * The exact bytes that erase a region of `drawnRows` rows.
 *
 * Pure, and exported, because this arithmetic is the one thing in the TUI that
 * cannot be checked by looking at the result: getting it wrong does not throw,
 * it leaves a stray border on screen or eats the line above. Three facts have
 * to hold at once, and each was a real bug:
 *
 *   1. The cursor is parked on the input row, so the region's last row is
 *      *below* it. Rows below the cursor are unreachable by walking up, so the
 *      walk has to start at the bottom edge.
 *   2. That bottom row has to be cleared on arrival. Walking up only clears
 *      the rows it leaves, so clearing afterwards strands the bottom border.
 *   3. Exactly `drawnRows` rows are cleared — no more, or the transcript above
 *      goes with them.
 *
 * Returns "" for an empty region, which is the one case with nothing to undo.
 */
export function eraseEscapes(drawnRows: number, cursorRowsBelow: number): string {
if (drawnRows <= 0) return "";
let esc = "";
for (let i = 0; i < cursorRowsBelow; i++) esc += "\x1b[1B";
esc += "\r\x1b[2K";
for (let i = 0; i < drawnRows - 1; i++) esc += "\x1b[1A\r\x1b[2K";
return esc;
}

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
  // A complete line, but never glued to the end of streamed text: the answer
  // streams without a trailing newline until the turn ends.
  const line = (text: string): void => {
    if (ctx.openLine) sink.line(`\n${text}`);
    else sink.line(text);
    ctx.openLine = false;
  };
  switch (event.type) {
    case "turn_start":
      line(`> ${event.input}`);
      st.reasoningChars = 0;
      st.toolFragment = null;
      st.busy = true;
      st.streaming = false;
      return;
    case "text_delta":
      sink.text(event.delta.text);
      // Text has arrived, so the turn is past the wait: the panel says
      // "streaming" rather than the "working…" it showed until now.
      st.streaming = true;
      if (!event.delta.text.endsWith("\n")) ctx.openLine = true;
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
      line(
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
      line(paint(ctx.theme, token, `${mark} ${event.name}`));
      if (body !== "") line(body);
      return;
    }
    case "usage":
      st.totals = event.totals;
      st.lastUsage = event.usage;
      // Last-chunk echo, display only: never a cache key, never routing.
      if (event.usage.model !== "") st.model = event.usage.model;
      if (event.ledger) st.lastInline = formatInline(event.ledger);
      // Token telemetry stays on the status bar, never in the transcript.
      // `usage` fires more than once per turn (per streamed chunk on some
      // providers), so echoing it wrote two lines between the question and the
      // answer, and the chat read as a log dump instead of a conversation.
      return;
    case "notice":
      // Transcript, with the token counts attached verbatim.
      line(`! ${event.message}`);
      return;
    case "optimized":
      if (ctx.debug) line(`…optimized ${event.report.stablePrefixHash}`);
      return;
    case "aborted":
      line(`! aborted (${event.reason})`);
      st.busy = false;
      return;
    case "error":
      line(`! error: ${event.message}`);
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
  /** `/connect`: the connect flow, wired by the caller because it needs the
   *  config dir. It is handed a TUI-native `ask`, so a masked key is never
   *  echoed and no readline competes with this loop for stdin. */
  connectRun?: (ask: Ask) => (args: string[]) => Promise<string>;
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
  /** Extension diagnostics. The TUI reassigns `.write` to its panel so a log
   *  line never lands in the chat. */
  extLog?: { write: (msg: string) => void };
  /**
   * `ExtensionLoader.load()`: which extensions loaded, and which were skipped.
   * The panel names them so "working" means loaded, not merely present on disk.
   * Absent under `--no-ext`.
   */
  extSummary?: {
    loaded: string[];
    skipped: { name: string; reason: string }[];
  };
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
  const sessionInfo: SessionInfo = {
    project: basename(deps.config.cwd) || deps.config.cwd,
    projectPath: deps.config.cwd,
    provider: deps.config.provider,
    baseUrl: deps.config.baseUrl,
    extLoaded: deps.extSummary?.loaded ?? [],
    extSkipped: deps.extSummary?.skipped ?? [],
  };
  const status: StatusState = {
    // Seeded from config rather than left null until the first provider chunk:
    // the panel is meant to name the model that is answering before the first
    // answer arrives, not after it.
    model: deps.config.model,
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
    streaming: false,
    session: sessionInfo,
  };

  // The screen is two sections. The chat is the transcript: it scrolls up and
  // stays in scrollback. The bottom region is one block — the status line, the
  // extension log lines, then the input prompt — erased and rewritten as a
  // unit, so a status update can never land inside the chat and the chat never
  // keeps a stale copy of the region.
  //
  // One writer owns the cursor, because the two arrive on two streams. The bar
  // used to be erased in place, a line at a time, at whatever line the cursor
  // had reached, so extension logs and streamed text landed on the bar's line
  // and every redraw appended to the overflow instead of replacing it.
  let atLineStart = true;
  /** Extension log lines the region keeps; older ones scroll off. */
  const PANEL_LOG_LINES = 3;
  const panelLogs: string[] = [];
  let inputBox: string[] = [];
  /** Column the caret belongs at inside the input box. */
  let caretCol = INPUT_LEAD;
  /** Ctrl+T swaps the compact panel row for the boxed one. */
  let detailed = false;
  /**
   * Region rows sitting *below* the parked cursor. Zero when the cursor ends on
   * the region's last row, which is where `eraseRegion` originally assumed it
   * always was. The input box parks the cursor on its own text row with the
   * detail panel beneath, so the erase has to know how far up to walk from
   * there or it climbs past the region and eats the banner above it.
   */
  let cursorRowsBelow = 0;
  /** What is on screen right now, so the erase knows how far to walk up. */
  let drawn: string[] = [];


/** `eraseRegion`: the region owns the rows it drew, and only those. */
  const eraseRegion = (): void => {
    if (drawn.length === 0) return;
    const esc = eraseEscapes(drawn.length, cursorRowsBelow);
    if (esc !== "") stderr.write(esc);
    drawn = [];
  };
  const drawRegion = (): void => {
    // One case where there is nothing below the cursor to hold a region, so the
    // update waits instead of gluing onto the chat: mid-line, while a token is
    // streaming. That guard is what keeps a status update out of the middle of
    // the answer.
    //
    // Mid-turn used to bail as well, which froze the whole telemetry line at
    // `0t 0 in/0 out` for the entire turn and then corrected it once the turn
    // ended — the one moment the numbers are least useful. Between deltas the
    // cursor sits at the start of a line, so the region can be redrawn safely
    // while a turn is in flight.
    if (!stderr.isTTY || !atLineStart) return;
    eraseRegion();
    const width = stderr.columns || 80;
    const panel = renderPanel(status, { detailed, columns: width, theme });
    // Chat above, then the input box, then the panel. The panel sits *under* the
    // input so the line being typed on is never buried under telemetry, and the
    // cursor is parked back on the input row after the write.
    const lines = [...panelLogs, ...inputBox, ...panel];
    if (lines.length === 0) return;
    // composeRegion owns the two wrapping rules; see its doc comment. `drawn`
    // stays a row count because every emitted line is one screen row.
    const region = composeRegion(lines, width);
    drawn = new Array(region.rows).fill("");
    stderr.write(region.text);
    // composeRegion leaves the cursor at the end of the LAST row, which is now
    // the panel's bottom border rather than the input. Step back up past the
    // panel and the input box's own bottom border, then right to the caret.
    // Without this every keystroke lands at the end of the panel row instead of
    // in the input.
    if (inputBox.length === 0) {
      cursorRowsBelow = 0;
      return;
    }
    cursorRowsBelow = panel.length + 1;
    stderr.write(`\x1b[${panel.length + 1}A\r\x1b[${caretCol}C`);
  };
  /** Extension diagnostics belong to the region, not to the chat. */
  const panelLog = (msg: string): void => {
    panelLogs.push(msg);
    while (panelLogs.length > PANEL_LOG_LINES) panelLogs.shift();
    drawRegion();
  };

  // Regions: transcript appends to stdout (16ms), the bottom region redraws on
  // stderr (100ms). Do not invent a second throttle.
  const out: Coalescer = createCoalescer((t) => {
    eraseRegion();
    stdout.write(t);
    atLineStart = t.endsWith("\n");
    drawRegion();
  }, {
    minIntervalMs: 16,
  });
  // The panel is derived from `status` at paint time, so this coalescer only has
  // to signal that something changed; the payload is ignored. Width and the
  // detailed flag are read fresh on every draw, which is what makes Ctrl+T and
  // SIGWINCH correct without either pushing a new render by hand.
  const statusLine: Coalescer = createCoalescer(() => {
    drawRegion();
  }, { minIntervalMs: 100 });
  const sink: TranscriptSink = {
    text: (chunk) => out.push(chunk),
    line: (text) => out.push(`${text}\n`),
  };
  const ectx: EventContext = {
    status,
    debug: opts.debug ?? false,
    verbose: opts.verbose ?? false,
    theme,
    openLine: false,
  };
  const pushStatus = (): void => {
    // `replace`, not `push`. The coalescer appends, because a token stream is a
    // run of text that belongs together; a status bar is a whole region that is
    // rewritten. Pushing every update concatenated them: fifteen updates inside
    // one 100ms window produced a single 1187-character "bar" that was fifteen
    // bars long, which is why the line looked like it had a stale tail glued to
    // it. The throttle is unchanged — only the pending text is overwritten.
    statusLine.replace("");
  };

  // Extension diagnostics belong to the panel. The session host is built before
  // this screen exists, so it hands over a writable holder rather than a
  // callback; taking it over here is what keeps token-rate out of the chat.
  if (deps.extLog) deps.extLog.write = panelLog;

  const restoreRaw = attachRawMode(stdin);
  emitKeypressEvents(process.stdin);

  const line = new LineBuffer();
  let quit = false;
  let eofCount = 0;
  let busyNoticed = false;
  let lastCtrlC = -Infinity;
  let controller: AbortController | null = null;

  /** Clear the inline prompt so the transcript can own the line. The preview
   *  drawn by redraw() never ends in a newline, and `turn_start` writes the
   *  same prompt again, so without this the two shared one line: every turn
   *  began with the prompt typed twice. */
  const clearPromptLine = (): void => {
    inputBox = [];
    drawRegion();
  };

  const redraw = (): void => {
    if (!stdout.isTTY) return;
    // While a question is pending the input line IS the question, so the
    // prompt and the answer share one row.
    const buf = askState !== null ? askState.buf : line;
    const shown =
      askState !== null && askState.mask
        ? "•".repeat(buf.value.length)
        : buf.value;
    inputBox = enclosure(
      [{ text: `> ${shown}`, token: askState !== null ? "accent" : "fg" }],
      null,
      { detailed, columns: stderr.columns || 80, theme },
    ).map((l) => " " + l);
    caretCol = INPUT_LEAD + buf.cursor;
    drawRegion();
  };

  // A command may need an answer mid-turn (`/connect` asks for a key). The
  // loop never stops: keys route to the pending question's own buffer, and a
  // masked question renders one dot per character, so the typed key cannot
  // reach the screen, the transcript, or the scrollback.
  let askState: {
    question: string;
    mask: boolean;
    buf: LineBuffer;
    resolve: (value: string) => void;
  } | null = null;

  const ask: Ask = (question, opts) =>
    new Promise<string>((resolve) => {
      askState = {
        question,
        mask: opts?.mask === true,
        buf: new LineBuffer(),
        resolve,
      };
      sink.line(question);
      redraw();
    });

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
    // A pending question takes the keyboard before anything else: while it is
    // open, the prompt's buffer is the only thing a key can reach.
    if (askState !== null) {
      const pending = askState;
      if (action.kind === "submit") {
        askState = null;
        const value = pending.buf.commit();
        redraw();
        pending.resolve(value);
        return;
      }
      if (action.kind === "abort" || action.kind === "eof") {
        askState = null;
        redraw();
        pending.resolve("");
        return;
      }
      pending.buf.apply(action);
      redraw();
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
      case "togglePanel":
        // The layout flag is read at paint time, so the redraw is all it takes;
        // eraseRegion still walks up the old row count and clears it first.
        detailed = !detailed;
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
        clearPromptLine();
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
                ...(deps.connectRun
                  ? { connectRun: deps.connectRun(ask) }
                  : {}),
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
    statusLine.push("");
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
    eraseRegion();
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
    streaming: false,
    session: NO_SESSION,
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
    openLine: false,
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
