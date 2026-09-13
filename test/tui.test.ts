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
  attachRawMode,
  handleLoopEvent,
  renderStatus,
  replayFixture,
  type StatusState,
} from "../src/tui/tui.ts";
import { BUILTINS } from "../src/tui/theme.ts";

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
  };
  const sink = {
    text: (c: string): void => {
      texts.push(c);
    },
    line: (_t: string): void => {},
  };
  const ctx = { status, debug: false, verbose: false, theme: BUILTINS.dark };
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
  const line = renderStatus(status);
  assert.match(line, /\[deepseek\/deepseek-v4-flash\]/);
  assert.match(line, /1\.6k in\/40 out\/1\.0k cached/);
  assert.match(line, /10\.0 tok\/s ttft 0\.4s/);
  assert.match(line, /theme:builtin\/dark/);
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
