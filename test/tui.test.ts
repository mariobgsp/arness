import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CommandError,
  helpText,
  parseSlash,
  runLocal,
  type CommandDeps,
} from "../src/core/commands.ts";
import { openSession } from "../src/core/session.ts";
import type { ThemeMode } from "../src/tui/theme.ts";

async function sessionDeps(): Promise<{
  deps: CommandDeps;
  path: string;
  mode: { v: ThemeMode };
}> {
  const root = await mkdtemp(join(tmpdir(), "arness-cmd-"));
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  await session.appendEvent("user_message", { text: "hello" });
  const mode = { v: "auto" as ThemeMode };
  return {
    path: session.path,
    mode,
    deps: {
      session,
      themeMode: () => mode.v,
      setThemeMode: (m) => {
        mode.v = m;
      },
    },
  };
}

test("parse: start-of-line slash only, args split", () => {
  assert.equal(parseSlash("hello"), null);
  assert.equal(parseSlash("  /help"), null);
  assert.equal(parseSlash(""), null);
  assert.deepEqual(parseSlash("/switch abc")?.args, ["abc"]);
  assert.equal(parseSlash("/fork")?.name, "/fork");
  assert.throws(() => parseSlash("/"), CommandError);
});

test("unknown command errors loudly", async () => {
  const { deps } = await sessionDeps();
  await assert.rejects(
    runLocal({ name: "/nope", args: [], raw: "/nope" }, deps),
    /unknown command/,
  );
});

test("help lists every command", () => {
  for (const c of [
    "/help",
    "/quit",
    "/fork",
    "/branches",
    "/switch",
    "/savings",
    "/theme",
  ])
    assert.match(helpText(), new RegExp(c.replace("/", "/")));
});

test("a failing command leaves the session file byte-identical", async () => {
  const { deps, path } = await sessionDeps();
  const before = await readFile(path);
  for (const cmd of [
    { name: "/fork", args: ["nope"], raw: "/fork nope" },
    { name: "/switch", args: ["nope"], raw: "/switch nope" },
    { name: "/theme", args: ["nope"], raw: "/theme nope" },
    { name: "/nope", args: [], raw: "/nope" },
  ]) {
    await assert.rejects(runLocal(cmd, deps), CommandError);
  }
  assert.deepEqual(await readFile(path), before);
});

test("/theme shows and sets the mode", async () => {
  const { deps, mode } = await sessionDeps();
  assert.match(
    (await runLocal({ name: "/theme", args: [], raw: "/theme" }, deps)).output,
    /auto/,
  );
  await runLocal(
    { name: "/theme", args: ["light"], raw: "/theme light" },
    deps,
  );
  assert.equal(mode.v, "light");
});

import { LineBuffer, keyToAction } from "../src/tui/input.ts";
import {
  activity,
  attachRawMode,
  cacheHitRate,
  composeRegion,
  eraseEscapes,
  handleLoopEvent,
  renderPanel,
  replayFixture,
  type SessionInfo,
  type StatusState,
} from "../src/tui/tui.ts";
import { BUILTINS, paint } from "../src/tui/theme.ts";

/** Session facts the panel reports. Fixed values keep assertions stable. */
const TEST_SESSION: SessionInfo = {
  project: "arness",
  projectPath: "/home/dev/Projects/arness",
  provider: "deepseek",
  baseUrl: "https://api.deepseek.com",
  extLoaded: ["review", "todo", "search"],
  extSkipped: [{ name: "stale", reason: "duplicate" }],
};

test("fixture replay: echo, coalesced text, tool one-liner, notice verbatim", async () => {
  const text = await readFile("test/fixtures/loop-events.jsonl", "utf8");
  const { transcript, status } = await replayFixture(text.split("\n"));
  assert.match(transcript, /^> list the files/m);
  assert.match(transcript, /hello world/);
  assert.match(transcript, /● read\([0-9a-f]{8} \{"path":"x"\}\)/);
  assert.match(transcript, /✓ read/);
  assert.match(
    transcript,
    /! cache miss: 1\.7k tokens that were cached last turn were re-read/,
  );
  // the three arms the fixture used to miss: optimized stays hidden without
  // --debug, aborted and error print and unlock input
  assert.ok(!transcript.includes("abc123"));
  assert.match(transcript, /! aborted \(user abort\)/);
  assert.match(transcript, /! error: boom/);
  // reasoning and tool fragments reach status only, never the transcript
  assert.ok(!transcript.includes("hmm"));
  assert.equal(status.reasoningChars, 42);
  assert.equal(status.toolFragment, null);
  assert.equal(status.totals.turns, 1);
  assert.ok(status.lastInline);
});

test("delta events never reach the text sink (fragments are not text)", () => {
  const texts: string[] = [];
  const status: StatusState = {
    model: null as string | null,
    totals: {
      turns: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cachedRead: 0,
      cacheWrite: 0,
    },
    lastUsage: null,
    lastInline: null as string | null,
    themeSource: "builtin",
    themeVariant: "dark",
    contextWindow: 200_000,
    estInput: 0,
    reasoningChars: 0,
    toolFragment: null as { name: string; bytes: number } | null,
    busy: false,
    streaming: false,
    session: TEST_SESSION,
  };
  const sink = {
    text: (c: string): void => {
      texts.push(c);
    },
    line: (_t: string): void => {},
  };
  const ctx = {
    status,
    debug: false,
    verbose: false,
    theme: BUILTINS.dark,
    openLine: false,
  };
  handleLoopEvent(
    {
      type: "reasoning_delta",
      delta: { type: "reasoning", text: "frag", index: 0, at: 1, size: 4 },
    },
    sink,
    ctx,
  );
  handleLoopEvent(
    {
      type: "tool_call_delta",
      delta: {
        type: "tool_call",
        text: '{"pa',
        index: 0,
        name: "read",
        at: 2,
        size: 4,
      },
    },
    sink,
    ctx,
  );
  assert.deepEqual(texts, []);
  assert.equal(status.toolFragment?.bytes, 4);
});

test("status line carries model, totals, rate, inline ledger, theme — verbatim", async () => {
  const text = await readFile("test/fixtures/loop-events.jsonl", "utf8");
  const { status } = await replayFixture(text.split("\n"));
  const line = renderPanel(status, { detailed: true, columns: 120 }).join("\n");
  assert.match(line, /deepseek\/deepseek-v4-flash/);
  assert.match(line, /1\.6k in\/40 out\/1\.0k cached/);
  assert.match(line, /10\.0 tok\/s ttft 0\.4s/);
});

/** A known state, so panel assertions never depend on the fixture's totals. */
function mkStatus(over: Partial<StatusState> = {}): StatusState {
  return {
    model: "deepseek/deepseek-v4-flash",
    totals: {
      turns: 3,
      input: 1600,
      output: 40,
      reasoning: 0,
      cachedRead: 1000,
      cacheWrite: 180,
    },
    lastUsage: null,
    lastInline: null,
    themeSource: "builtin",
    themeVariant: "dark",
    contextWindow: 200_000,
    estInput: 0,
    reasoningChars: 0,
    toolFragment: null,
    busy: false,
    streaming: false,
    session: TEST_SESSION,
    ...over,
  };
}

test("cache hit rate: cachedRead over input, and null before any usage", () => {
  assert.equal(cacheHitRate(mkStatus()), 63);
  // A zero denominator is "no numbers yet", not a real 0% cache rate.
  assert.equal(
    cacheHitRate(
      mkStatus({
        totals: {
          turns: 0,
          input: 0,
          output: 0,
          reasoning: 0,
          cachedRead: 0,
          cacheWrite: 0,
        },
      }),
    ),
    null,
  );
});

test("activity names the turn phase, and the tool while one is in flight", () => {
  assert.equal(activity(mkStatus()), "idle");
  assert.equal(activity(mkStatus({ busy: true })), "working…");
  assert.equal(activity(mkStatus({ busy: true, streaming: true })), "streaming");
  assert.equal(activity(mkStatus({ busy: true, reasoningChars: 40 })), "reasoning");
  assert.equal(
    activity(mkStatus({ busy: true, toolFragment: { name: "read", bytes: 12 } })),
    "tool read",
  );
});

test("panel: compact is a single row carrying every requested fact", () => {
  const rows = renderPanel(mkStatus(), { detailed: false, columns: 120 });
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.match(row, /deepseek\/deepseek-v4-flash/, "model");
  assert.match(row, /CH63%/, "cache hit rate");
  assert.match(row, /tok\/s/, "token rate");
  assert.match(row, /arness/, "project");
  assert.match(row, /ext 3/, "extensions");
});

test("panel: detailed is a rounded box with equal-width rows", () => {
  const rows = renderPanel(mkStatus(), { detailed: true, columns: 120 });
  assert.ok(rows.length >= 3, "has borders plus rows");
  for (const r of rows) assert.match(r, /^ [\u256d\u2502\u2570]/, `boxed row: ${r}`);
  assert.match(rows[0]!, /\u256d\u2500 arness /, "project is the box title");
  // Equal *visible* width is what lets eraseRegion trust its row count.
  const widths = new Set(rows.map((r) => r.replace(/\x1b\[[0-9;]*m/g, "").length));
  assert.equal(widths.size, 1, `rows differ in width: ${[...widths].join(",")}`);
  const body = rows.join("\n");
  assert.match(body, /\/home\/dev\/Projects\/arness/, "full path");
  assert.match(body, /review, todo, search/, "loaded extensions");
  assert.match(body, /1 skipped/, "skipped extensions are surfaced, not hidden");
});

test("panel: compact and detailed report the same facts", () => {
  const s = mkStatus();
  const compact = renderPanel(s, { detailed: false, columns: 120 })[0]!;
  const detailed = renderPanel(s, { detailed: true, columns: 200 }).join("\n");
  for (const fact of ["deepseek", "CH63%", "arness"]) {
    assert.match(compact, new RegExp(fact), `compact is missing ${fact}`);
    assert.match(detailed, new RegExp(fact), `detailed is missing ${fact}`);
  }
});

test("composeRegion: truncation counts visible columns, not escape bytes", () => {
  const theme = BUILTINS.dark;
  const visible = "abcdefghij";
  const painted = [...visible].map((c) => paint(theme, "fg", c)).join("");
  assert.ok(painted.length > visible.length * 4, "painted string is far longer in bytes");
  const { text, rows } = composeRegion([painted], 40);
  assert.equal(rows, 1);
  // 10 columns fit in 40; a byte-length cut would have shredded this.
  assert.equal(text.replace(/\x1b\[[0-9;]*m/g, ""), visible);
});

test("composeRegion: a cut painted line ends with a reset", () => {
  const painted = paint(BUILTINS.dark, "accent", "x".repeat(200));
  const { text } = composeRegion([painted], 40);
  assert.equal(
    text.replace(/\x1b\[[0-9;]*m/g, "").length,
    39,
    "region rows are capped at columns-1, ellipsis included",
  );
  assert.match(text, /\x1b\[0m$/, "colour must not bleed past the cut");
});

test("panel: detailed rows share a label column so values line up", () => {
  const rows = renderPanel(mkStatus(), { detailed: true, columns: 120 });
  // Skip the borders and the activity row; every labelled row must put its
  // value at the same column, which is what makes the footer scannable.
  const labelled = rows
    .slice(1, -1)
    .map((r) => r.replace(/\x1b\[[0-9;]*m/g, "").replace(/^ [^│]*│ /, ""))
    .filter((r) => /^[a-z]+\s{2,}\S/.test(r));
  assert.ok(labelled.length >= 5, `expected several labelled rows: ${labelled.length}`);
  const columns = new Set(labelled.map((r) => r.search(/\S\S+/)));
  assert.equal(columns.size, 1, `values do not align: ${labelled.join(" | ")}`);
});

test("Ctrl+T toggles the panel layout", () => {
  assert.deepEqual(keyToAction({ name: "t", ctrl: true }), { kind: "togglePanel" });
});

/** A tiny emulator: replays escape moves and records which rows got cleared. */
function clearedRows(esc: string, startRow: number): Set<number> {
  const cleared = new Set<number>();
  let row = startRow;
  for (const part of esc.split("\x1b")) {
    if (part === "") continue;
    if (part.startsWith("[1A")) {
      row -= 1;
      if (part.endsWith("2K")) cleared.add(row);
      continue;
    }
    if (part.startsWith("[1B")) {
      row += 1;
      continue;
    }
    if (part.startsWith("2K") || part.endsWith("2K")) cleared.add(row);
  }
  return cleared;
}

test("erase clears exactly the region's rows and nothing above it", () => {
  // The region owns rows 3..6; the banner occupies rows 1..2 and must survive.
  const cleared = clearedRows(eraseEscapes(4, 2), 4);
  assert.deepEqual([...cleared].sort((a, b) => a - b), [3, 4, 5, 6]);
  assert.equal(cleared.has(1), false, "banner must not be erased");
  assert.equal(cleared.has(2), false, "hint line must not be erased");
});

test("erase returns to the bottom edge before walking up", () => {
  // A tall boxed panel: rows 3..14, cursor parked on the input row (4).
  const esc = eraseEscapes(12, 10);
  assert.equal(esc.indexOf("\x1b[1B") < esc.indexOf("\x1b[1A"), true, "descend first");
  assert.equal((esc.match(/\x1b\[1B/g) ?? []).length, 10, "10 rows below the cursor");
  assert.equal((esc.match(/\x1b\[1A/g) ?? []).length, 11, "then walk the rest up");
  // Row 14 is the panel's bottom border: it is cleared on arrival, not left over.
  const cleared = clearedRows(esc, 4);
  assert.equal(cleared.has(14), true, "bottom border must be cleared, not stranded");
  assert.equal(cleared.has(2), false, "nothing above the region");
  assert.equal(cleared.size, 12);
});

test("an empty region erases nothing", () => {
  assert.equal(eraseEscapes(0, 0), "");
});

test("region drawing: no line fills the row, and lines are CRLF-joined", () => {
  // Two invariants of the bottom region, both independent of the coalescer bug
  // that actually caused the visible corruption (a status bar pushed through an
  // appending coalescer became fifteen bars long; see test/render.test.ts).
  //
  // The cap is `width - 1` so a drawn line can never occupy two screen rows: the
  // erase walks up exactly one row per drawn line, and a line that filled its
  // row would break that count. A real bar runs past 140 columns, so on any
  // normal terminal it is always truncated.
  const bar =
    "[deepseek-v4-flash] · ctx 12% · 1t 25.0k in/824 out/20.5k cached · " +
    "6983.1 tok/s ttft 1.2s · 61~->12.5k · rtk -300B · theme:builtin/dark";
  assert.ok(bar.length > 120, "the fixture bar must exceed a normal width");
  for (const columns of [80, 100, 120]) {
    const { text } = composeRegion([bar, "> ask something"], columns);
    const lines = text.split("\r\n");
    for (const line of lines) {
      assert.ok(
        line.length < columns,
        `line of ${line.length} fills a ${columns}-column row: ${JSON.stringify(line)}`,
      );
    }
    // A bare LF is a line feed and leaves the column alone, so every line after
    // the first would have been written at the end of the previous one.
    assert.doesNotMatch(text, /(?<!\r)\n/, "lines must be joined with CRLF");
    assert.equal(lines.length, 2);
  }
  // The prompt must sit at column 0 of its own row. This is the case a real
  // terminal showed: the idle bar is 79 chars on a 100-column screen, so a bare
  // LF left the cursor at column 79 and the prompt was written 79 columns in.
  const idleBar =
    "[…] · ctx ~1 · 0t 0 in/0 out/0 cached · — tok/s ttft — · — · theme:builtin/dark";
  assert.equal(idleBar.length, 79);
  assert.ok(idleBar.length < 100, "the idle bar must be shorter than the row");
  const region = composeRegion([idleBar, "> "], 100);
  assert.equal(region.text.split("\r\n")[1], "> ", "prompt at column 0");

  // Short lines pass through untouched.
  const short = composeRegion(["ok", "> "], 100);
  assert.equal(short.text, "ok\r\n> ");
  assert.equal(short.rows, 2);
  // A degenerate column count must not produce a negative slice.
  assert.doesNotThrow(() => composeRegion(["x"], 0));
  assert.doesNotThrow(() => composeRegion(["x"], 1));
});

test("region drawing: the row count matches what is emitted", () => {
  // eraseRegion steps up one row per drawn line, so `rows` and the number of
  // emitted lines have to be the same number or the erase reaches into the chat.
  for (const columns of [80, 100, 140]) {
    const r = composeRegion(["a", "b", "c"], columns);
    assert.equal(r.rows, r.text.split("\r\n").length);
  }
  // A bar wider than the screen is one row, not two.
  const wide = composeRegion(["x".repeat(400), "> "], 100);
  assert.equal(wide.rows, 2);
  assert.ok(wide.text.split("\r\n")[0]!.length < 100);
});

test("a complete line never lands on the tail of streamed text", async () => {
  // Streamed text has no trailing newline until the turn ends, so the collapsed
  // tool one-liner used to be appended to the answer's last row.
  const out: string[] = [];
  const sink = { text: (c: string) => out.push(c), line: (t: string) => out.push(`${t}\n`) };
  const status: StatusState = {
    model: null,
    totals: { turns: 0, input: 0, output: 0, reasoning: 0, cachedRead: 0, cacheWrite: 0 },
    lastUsage: null,
    lastInline: null,
    themeSource: "builtin",
    themeVariant: "dark",
    contextWindow: 200_000,
    estInput: 0,
    reasoningChars: 0,
    toolFragment: null,
    busy: false,
    streaming: false,
    session: TEST_SESSION,
  };
  const ctx = {
    status,
    debug: false,
    verbose: false,
    theme: BUILTINS.dark,
    openLine: false,
  };
  handleLoopEvent({ type: "turn_start", input: "list the files" }, sink, ctx);
  handleLoopEvent(
    { type: "text_delta", delta: { type: "text", text: "here you go", index: 0, at: 1, size: 11 } },
    sink,
    ctx,
  );
  handleLoopEvent(
    {
      type: "tool_call",
      call: { id: "c1", name: "read", args: '{"path":"x"}' },
    },
    sink,
    ctx,
  );
  handleLoopEvent(
    { type: "tool_result", name: "read", ok: true, output: "a.ts" },
    sink,
    ctx,
  );
  // Strip SGR first: paint() wraps the one-liner in colour codes, and the reset
  // sequence is exactly what would otherwise look like glued-on text.
  const transcript = out.join("");
  const plain = transcript.replace(/\x1b\[[0-9;]*m/g, "");
  // Every entry starts on its own row.
  for (const row of plain.split("\n")) {
    assert.doesNotMatch(row, /\S● \w+\(/, "tool one-liner glued to text: " + row);
  }
  assert.match(plain, /here you go\n/);
  assert.match(plain, /\n● read\(/);
  // Text that already ends in a newline must not gain a blank line.
  handleLoopEvent(
    { type: "text_delta", delta: { type: "text", text: "done\n", index: 0, at: 2, size: 5 } },
    sink,
    ctx,
  );
  handleLoopEvent(
    { type: "notice", kind: "evicted", message: "cache miss" },
    sink,
    ctx,
  );
  const after = out.join("").replace(/\x1b\[[0-9;]*m/g, "");
  assert.doesNotMatch(after, /\n\n/, "no blank line inserted: " + JSON.stringify(after));
  assert.match(after, /done\n! cache miss/);
});

test("raw mode is always restored, PTY-less", () => {
  const calls: boolean[] = [];
  const handlers = new Map<string, Array<() => void>>();
  const kills: string[] = [];
  const stdin = {
    isTTY: true as boolean | undefined,
    setRawMode: (m: boolean) => {
      calls.push(m);
    },
    on: (_e: string, _f: (...a: unknown[]) => void): void => {},
    off: (_e: string, _f: (...a: unknown[]) => void): void => {},
    resume: (): void => {},
    pause: (): void => {},
  };
  const signals = {
    on: (e: string, f: () => void) =>
      handlers.set(e, [...(handlers.get(e) ?? []), f]),
    off: (e: string, f: () => void) =>
      handlers.set(
        e,
        (handlers.get(e) ?? []).filter((h) => h !== f),
      ),
    kill: (_pid: number, sig: string) => {
      kills.push(sig);
    },
    pid: 1,
  };
  const restore = attachRawMode(stdin, signals);
  assert.deepEqual(calls, [true]);
  restore();
  assert.deepEqual(calls, [true, false]);
  // signal after restore: handler removed, no second restore, no kill
  for (const h of handlers.get("SIGINT") ?? []) h();
  assert.deepEqual(kills, []);

  const calls2: boolean[] = [];
  const handlers2 = new Map<string, Array<() => void>>();
  const kills2: string[] = [];
  const sig2 = {
    on: (e: string, f: () => void) =>
      handlers2.set(e, [...(handlers2.get(e) ?? []), f]),
    off: (e: string, f: () => void) =>
      handlers2.set(
        e,
        (handlers2.get(e) ?? []).filter((h) => h !== f),
      ),
    kill: (_pid: number, s: string) => {
      kills2.push(s);
    },
    pid: 1,
  };
  attachRawMode(
    {
      isTTY: true,
      setRawMode: (m: boolean) => {
        calls2.push(m);
      },
      on: (): void => {},
      off: (): void => {},
      resume: (): void => {},
      pause: (): void => {},
    },
    sig2,
  );
  for (const h of handlers2.get("SIGTERM") ?? []) h();
  assert.deepEqual(calls2, [true, false]);
  assert.deepEqual(kills2, ["SIGTERM"]);

  // non-TTY: setRawMode never touched
  const calls3: boolean[] = [];
  attachRawMode(
    {
      isTTY: false,
      setRawMode: (m: boolean) => {
        calls3.push(m);
      },
      on: (): void => {},
      off: (): void => {},
      resume: (): void => {},
      pause: (): void => {},
    },
    sig2,
  );
  assert.deepEqual(calls3, []);
});

test("line buffer: edit, history, backslash-enter", () => {
  const buf = new LineBuffer();
  buf.apply({ kind: "insert", text: "hi" });
  buf.apply({ kind: "move", dir: -1 });
  buf.apply({ kind: "insert", text: "e" });
  assert.equal(buf.value, "hei");
  assert.equal(buf.apply({ kind: "submit" }), "submit");
  assert.equal(buf.commit(), "hei");
  buf.apply({ kind: "insert", text: "second" });
  buf.commit();
  buf.apply({ kind: "history", dir: -1 });
  assert.equal(buf.value, "second");
  buf.apply({ kind: "history", dir: -1 });
  assert.equal(buf.value, "hei");
  assert.equal(keyToAction({ name: "return" }).kind, "submit");
  assert.equal(keyToAction({ name: "c", ctrl: true }).kind, "quit");
  assert.equal(keyToAction({ name: "escape" }).kind, "abort");
});

import { materialize } from "../src/core/context.ts";
import { stablePrefixHash } from "../src/optimizer/index.ts";

test("/fork + /switch: pointer-only branches, byte-identical prefix, equal hashes", async () => {
  const { deps } = await sessionDeps();
  const session = deps.session;
  await session.appendEvent("user_message", { text: "one" });
  await session.appendEvent("assistant_message", { text: "two" });
  const e3 = await session.appendEvent("user_message", { text: "three" });
  await session.appendEvent("assistant_message", { text: "four" });
  const mainBefore = session.eventsOf("main").map((e) => JSON.stringify(e));

  const forked = await runLocal(
    { name: "/fork", args: [e3.id], raw: `/fork ${e3.id}` },
    deps,
  );
  assert.match(forked.output, /^forked b[0-9a-f]+ at /);
  const branchId = session.currentBranchId;
  assert.notEqual(branchId, "main");

  // pointer only: no message copying — the new branch shares the exact prefix
  const prefix = session.eventsOf(branchId).map((e) => JSON.stringify(e));
  assert.deepEqual(
    prefix,
    mainBefore.filter((line) => JSON.parse(line).seq <= e3.seq),
  );

  // equal hashes up to the fork point: the branch materializes exactly the
  // parent's head slice, so the stable prefix hash matches
  const mainMsgs = materialize(session, "main");
  const branchMsgs = materialize(session, branchId);
  assert.deepEqual(branchMsgs, mainMsgs.slice(0, branchMsgs.length));
  assert.equal(
    stablePrefixHash(branchMsgs),
    stablePrefixHash(mainMsgs.slice(0, branchMsgs.length)),
  );

  const listed = await runLocal(
    { name: "/branches", args: [], raw: "/branches" },
    deps,
  );
  assert.match(listed.output, /main/);
  assert.match(listed.output, new RegExp(branchId));

  const sw = await runLocal(
    { name: "/switch", args: ["main"], raw: "/switch main" },
    deps,
  );
  assert.equal(sw.output, "on main");
  assert.equal(session.currentBranchId, "main");
});

test("startTui smoke: piped /quit exits 0 with transcript markers", async () => {
  // The gaps were real: no test called startTui, so the wiring, totals plumbing,
  // and raw-mode restore on a real stdio path were unexercised. A child with
  // piped stdin drives the actual keypress path; a hang fails via timeout
  // instead of hanging the suite.
  const repoRoot = dirname(fileURLToPath(import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "arness-tui-smoke-"));
  const driver = join(dir, "driver.ts");
  const q = (p: string): string => JSON.stringify(join(repoRoot, "..", p));
  await writeFile(
    driver,
    [
      `import { mkdtemp } from "node:fs/promises";`,
      `import { tmpdir } from "node:os";`,
      `import { join } from "node:path";`,
      `import { openSession } from ${q("src/core/session.ts")};`,
      `import { ToolRegistry } from ${q("src/tools/registry.ts")};`,
      `import { loadConfig } from ${q("src/core/config.ts")};`,
      `import { startTui } from ${q("src/tui/tui.ts")};`,
      `const root = await mkdtemp(join(tmpdir(), "arness-tui-smoke-run-"));`,
      `const session = await openSession({ dir: join(root, "sessions"), cwd: root });`,
      `const cfg = await loadConfig({ env: {}, cwd: root, dirs: { configDir: join(root, "config"), stateDir: root } });`,
      `const provider = { id: "smoke", supportsCacheBreakpoints: false, stream: async () => { throw new Error("must not be called"); } };`,
      `const code = await startTui({ session, provider, registry: new ToolRegistry(), config: cfg, ledgerPath: join(root, "optimizer.jsonl"), systemPrompt: "t", contextWindow: 1000, themeMode: "dark" });`,
      `process.exit(code);`,
      ``,
    ].join("\n"),
  );
  const child = spawn(process.execPath, [driver], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout?.on("data", (c: unknown) => {
    stdout += String(c);
  });
  const exitCode: number = await new Promise((resolve, reject) => {
    const kill = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("tui smoke timed out"));
    }, 15_000);
    child.on("error", (err: Error) => {
      clearTimeout(kill);
      reject(err);
    });
    child.on("close", (code: number | null) => {
      clearTimeout(kill);
      resolve(code ?? -1);
    });
    child.stdin?.write("/quit\n");
    child.stdin?.end();
  });
  assert.equal(exitCode, 0);
  assert.match(stdout, /arness — interactive/);
  assert.match(stdout, /\/help for commands/);
});
