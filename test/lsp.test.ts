import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFrameParser,
  diagPasses,
  encodeMessage,
  ensureOpen,
  getOrStart,
  handleDiagnostics,
  idleSweep,
  normalizeDefinition,
  normalizeHover,
  noteFileChanged,
  renderDiagnostic,
  sendRequest,
  serverForPath,
  severityName,
  severityRank,
  startLspServers,
  stopLspServers,
  uriToPath,
  type LspClient,
  type LspManager,
} from "../src/capabilities/lsp.ts";
import type { LspConfig } from "../src/core/config.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "lsp-fake-server.mjs",
);

function testCfg(
  extra: string[] = [],
  env: Record<string, string> = {},
  idleMs: number | null = null,
): LspConfig {
  return {
    servers: {
      python: {
        command: process.execPath,
        args: [FIXTURE, ...extra],
        env,
        idleMs,
        disabled: false,
      },
    },
  };
}

/** Temp root with a python marker plus one file; cwd is the root. */
async function pyRoot(files: Record<string, string> = {}): Promise<{
  dir: string;
  log: string;
  file: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "arness-lsp-"));
  await writeFile(join(dir, "pyproject.toml"), "[tool]\n");
  const log = join(dir, "methods.log");
  const file = join(dir, "main.py");
  await writeFile(file, "x = 1\ny = x + 1\n");
  for (const [name, text] of Object.entries(files))
    await writeFile(join(dir, name), text);
  return { dir, log, file };
}

async function start(
  registry: ToolRegistry,
  _dir: string,
  log: string,
  extra: string[] = [],
  env: Record<string, string> = {},
  idleMs: number | null = null,
): Promise<LspManager> {
  return startLspServers(
    testCfg(extra, { LSP_FAKE_LOG: log, ...env }, idleMs),
    registry,
  );
}

function ctx(dir: string): { cwd: string } {
  return { cwd: dir };
}

async function waitFor(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (await pred()) return;
    if (Date.now() - started > timeoutMs)
      throw new Error("condition never held within timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}

function childAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stubClient(): LspClient {
  return {
    server: "python",
    root: "/tmp",
    child: null,
    nextId: 1,
    pending: new Map(),
    dead: null,
    badFrames: 0,
    buf: Buffer.alloc(0),
    stderrText: "",
    capabilities: {},
    initialized: false,
    versions: new Map(),
    openLang: new Map(),
    diags: new Map(),
    lastUsed: 0,
    onExit: null,
    exited: false,
    stopping: false,
    ready: null,
    opening: new Map(),
  };
}

// --- framing: splits, partials, malformed ---

test("framing: byte counts use Buffer.byteLength, multibyte bodies round-trip", () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "héllo→" });
  const msg = encodeMessage(JSON.parse(body));
  const header = msg.subarray(0, msg.indexOf("\r\n\r\n")).toString("ascii");
  assert.match(header, /^Content-Length: \d+$/);
  const n = Number(header.split(": ")[1]);
  assert.equal(n, Buffer.byteLength(body, "utf8"));
  assert.ok(n > body.length); // multibyte: string.length would undercount
  const parser = createFrameParser();
  assert.deepEqual(parser.push(msg), [JSON.parse(body)]);
});

test("framing: a partial body split across reads waits, not parses", () => {
  const parser = createFrameParser();
  const msg = encodeMessage({ jsonrpc: "2.0", id: 7, method: "ping" });
  const cut = msg.length - 3;
  assert.deepEqual(parser.push(msg.subarray(0, cut)), []);
  assert.deepEqual(parser.push(msg.subarray(cut)), [
    { jsonrpc: "2.0", id: 7, method: "ping" },
  ]);
});

test("framing: header split across reads also waits", () => {
  const parser = createFrameParser();
  const msg = encodeMessage({ jsonrpc: "2.0", id: 8 });
  assert.deepEqual(parser.push(msg.subarray(0, 10)), []);
  assert.deepEqual(parser.push(msg.subarray(10)), [{ jsonrpc: "2.0", id: 8 }]);
});

test("framing: malformed frames are counted and dropped, never thrown", () => {
  const parser = createFrameParser();
  const bad = Buffer.from("{not json", "utf8");
  const garbage = Buffer.concat([
    Buffer.from("no headers here\r\n\r\n", "ascii"),
    Buffer.from(`Content-Length: ${bad.length}\r\n\r\n`, "ascii"),
    bad,
    encodeMessage({ jsonrpc: "2.0", id: 9 }),
  ]);
  assert.deepEqual(parser.push(garbage), [{ jsonrpc: "2.0", id: 9 }]);
  assert.equal(parser.takeMalformed(), 2);
  assert.equal(parser.takeMalformed(), 0); // drained
});

test("framing: lowercase content-length header parses", () => {
  const parser = createFrameParser();
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 3 }), "utf8");
  const msg = Buffer.concat([
    Buffer.from(`content-length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
  assert.deepEqual(parser.push(msg), [{ jsonrpc: "2.0", id: 3 }]);
});

// --- init order plus params ---

test("init order: initialize -> initialized, params carry rootUri plus workspaceFolders", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log);
  try {
    const out = await registry.run(
      "lsp.definition",
      { path: file, line: 1, character: 1 },
      ctx(dir),
    );
    assert.equal(out.ok, true);
    const lines = (await readFile(log, "utf8")).trim().split("\n");
    assert.equal(lines[0], "initialize");
    assert.ok(lines.includes("initialized"));
    assert.ok(
      lines.indexOf("initialized") <
        lines.findIndex((l) => l.startsWith("textDocument/")),
    );
    const paramsLine = lines.find((l) => l.startsWith("initialize-params:"));
    assert.ok(paramsLine);
    const params = JSON.parse(paramsLine.slice("initialize-params:".length));
    assert.match(params.rootUri, /^file:\/\//);
    assert.equal(params.workspaceFolders.length, 1);
    assert.equal(params.workspaceFolders[0].uri, params.rootUri);
    assert.equal(params.locale, "en");
    assert.equal(params.trace, "off");
    assert.deepEqual(params.clientInfo, { name: "arness", version: "0.0.0" });
    assert.deepEqual(params.capabilities.general, {
      positionEncodings: ["utf-16"],
    });
    assert.equal(params.capabilities.textDocument.definition.linkSupport, true);
    assert.deepEqual(params.initializationOptions, { openFilesOnly: true });
  } finally {
    await stopLspServers(mgr);
  }
});

test("init timeout marks dead without ever sending initialized", async () => {
  const { dir, log } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log, ["--hang"]);
  const pid = { current: 0 };
  try {
    const out = await registry.run(
      "lsp.definition",
      { path: join(dir, "main.py"), line: 1, character: 1 },
      ctx(dir),
    );
    assert.equal(out.ok, false);
    assert.match(out.output, /timed out after 10000ms/);
    pid.current = [...mgr.clients.values()][0]?.child?.pid ?? 0;
    void pid;
    // Dead is keyed by server-plus-root: one root's death must not poison a sibling.
    const deadEntry = [...mgr.dead.entries()].find(([k]) =>
      k.startsWith("python:"),
    );
    assert.match(deadEntry?.[1] ?? "", /initialize timed out/);
    const text = await readFile(log, "utf8");
    assert.ok(text.includes("initialize"));
    assert.ok(!text.includes("initialized")); // never sent
  } finally {
    await stopLspServers(mgr);
  }
});

test("bad headers are counted and dropped, init still succeeds", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log, ["--bad-header"]);
  try {
    // init happens lazily on first tool use; --bad-header poisons first
    const out = await registry.run(
      "lsp.hover",
      { path: file, line: 2, character: 5 },
      ctx(dir),
    );
    assert.equal(out.ok, true);
    const cl = [...mgr.clients.values()][0];
    assert.equal(cl?.badFrames, 2);
    assert.equal(cl?.dead, null);
  } finally {
    await stopLspServers(mgr);
  }
});

// --- sync: Full versions ---

test("sync: didOpen version 1 then Full didChange version 2", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log);
  try {
    await registry.run(
      "lsp.definition",
      { path: file, line: 1, character: 1 },
      ctx(dir),
    );
    await waitFor(async () =>
      (await readFile(log, "utf8")).includes("textDocument/didOpen:1"),
    );
    await writeFile(file, "x = 2\ny = x + 2\n");
    const changed = await noteFileChanged(mgr, file);
    assert.equal(changed, true);
    await waitFor(async () =>
      (await readFile(log, "utf8")).includes("textDocument/didChange:2"),
    );
    const cl = [...mgr.clients.values()][0];
    assert.equal(cl?.versions.get(`file://${file}`), 2);
  } finally {
    await stopLspServers(mgr);
  }
});

test("sync: definition sends 0-based wire positions for 1-based tool input", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log);
  try {
    await registry.run(
      "lsp.definition",
      { path: file, line: 3, character: 5 },
      ctx(dir),
    );
    await waitFor(async () =>
      (await readFile(log, "utf8")).includes(
        "textDocument/definition-wire:2:4",
      ),
    );
  } finally {
    await stopLspServers(mgr);
  }
});

// --- diagnostics cache plus tools ---

test("diagnostics: stale versioned drops, unversioned overwrites", () => {
  const cl = stubClient();
  const uri = "file:///a.py";
  const firstMsg = (): unknown => {
    const d: unknown = cl.diags.get(uri)?.diagnostics[0];
    return typeof d === "object" && d !== null
      ? (d as Record<string, unknown>).message
      : undefined;
  };
  handleDiagnostics(cl, { uri, version: 5, diagnostics: [{ message: "new" }] });
  handleDiagnostics(cl, { uri, version: 3, diagnostics: [{ message: "old" }] });
  assert.equal(firstMsg(), "new"); // stale dropped
  assert.equal(cl.diags.get(uri)?.version, 5);
  handleDiagnostics(cl, { uri, diagnostics: [{ message: "unversioned" }] });
  assert.equal(cl.diags.get(uri)?.version, null); // overwrote unconditionally
  handleDiagnostics(cl, { uri, version: 9, diagnostics: [{ message: "v9" }] });
  assert.equal(firstMsg(), "v9"); // newer wins
});

test("diagnostics: severity render is 1-based with source/code and related cap", () => {
  assert.equal(severityName(1), "error");
  assert.equal(severityName(2), "warning");
  assert.equal(severityName(undefined), "error"); // missing means error
  const out = renderDiagnostic("file:///a.py", {
    range: { start: { line: 1, character: 4 }, end: { line: 1, character: 9 } },
    severity: 1,
    message: "undefined name",
    source: "fake",
    code: "E1",
    relatedInformation: [
      {
        location: {
          uri: "file:///a.py",
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 1 },
          },
        },
        message: "here",
      },
      {
        location: {
          uri: "file:///a.py",
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 1 },
          },
        },
        message: "two",
      },
      {
        location: {
          uri: "file:///a.py",
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 1 },
          },
        },
        message: "three",
      },
      {
        location: {
          uri: "file:///a.py",
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 1 },
          },
        },
        message: "four-dropped",
      },
    ],
  });
  const lines = out.split("\n");
  assert.equal(lines[0], "/a.py:2:5: error: undefined name [fake/E1]");
  assert.equal(lines.length, 4); // 1 diag plus at most 3 related
  assert.ok(lines[1]?.startsWith("→ file:///a.py:1:1 here"));
  assert.ok(!out.includes("four-dropped"));
});

test("diagnostics tool: --stale-diag keeps the newer publish, filters severity", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log, ["--stale-diag"]);
  try {
    await registry.run("lsp.diagnostics", { path: file }, ctx(dir));
    const cl = [...mgr.clients.values()][0];
    await waitFor(() => (cl?.diags.size ?? 0) > 0);
    const out = await registry.run("lsp.diagnostics", { path: file }, ctx(dir));
    assert.equal(out.ok, true);
    assert.match(out.output, /new diag/);
    assert.ok(!out.output.includes("old diag"));
    assert.equal(out.meta?.version, 10);
    assert.equal(out.meta?.server, "python");
    const filtered = await registry.run(
      "lsp.diagnostics",
      { path: file, severity: "warning" },
      ctx(dir),
    );
    assert.match(filtered.output, /new diag/); // error clears a warning floor
    assert.equal(diagPasses({ severity: 2 }, severityRank("error")), false);
    assert.equal(diagPasses({ severity: 4 }, severityRank("info")), false);
    assert.equal(diagPasses({}, severityRank("hint")), true); // missing = error
    const all = await registry.run(
      "lsp.diagnostics_all",
      { root: dir },
      ctx(dir),
    );
    assert.match(all.output, /^python /);
    assert.match(all.output, /new diag/);
  } finally {
    await stopLspServers(mgr);
  }
});

// --- navigation shapes ---

test("definition shapes: Location, array, LocationLink, null", () => {
  assert.deepEqual(normalizeDefinition(null), []);
  assert.deepEqual(
    normalizeDefinition({
      uri: "file:///a.py",
      range: {
        start: { line: 5, character: 6 },
        end: { line: 5, character: 10 },
      },
    }),
    ["/a.py:6:7"],
  );
  assert.deepEqual(
    normalizeDefinition([
      {
        targetUri: "file:///b.py",
        targetRange: {
          start: { line: 5, character: 6 },
          end: { line: 5, character: 10 },
        },
        targetSelectionRange: {
          start: { line: 5, character: 7 },
          end: { line: 5, character: 9 },
        },
      },
    ]),
    ["/b.py:6:7 -> 6:8"],
  );
});

test("definition tool: null becomes ok:true no-result", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log);
  try {
    const out = await registry.run(
      "lsp.definition",
      { path: file, line: 10000, character: 1 },
      ctx(dir),
    );
    assert.deepEqual(out, { ok: true, output: "no definition found" });
    const link = await registry.run(
      "lsp.definition",
      { path: file, line: 8889, character: 1 },
      ctx(dir),
    );
    assert.match(link.output, / -> /); // LocationLink target fields
  } finally {
    await stopLspServers(mgr);
  }
});

test("hover shapes: string, array, MarkedString, MarkupContent, truncate, range", () => {
  assert.equal(normalizeHover({ contents: "plain" }, "/a.py"), "plain");
  assert.equal(normalizeHover({ contents: ["a", "b"] }, "/a.py"), "a\nb");
  assert.equal(
    normalizeHover(
      { contents: { language: "python", value: "x = 1" } },
      "/a.py",
    ),
    "```python\nx = 1\n```",
  );
  assert.equal(
    normalizeHover(
      {
        contents: { kind: "markdown", value: "**hi**" },
        range: {
          start: { line: 1, character: 4 },
          end: { line: 1, character: 9 },
        },
      },
      "/a.py",
    ),
    "**hi**\n(at /a.py:2:5)",
  );
  assert.equal(normalizeHover(null, "/a.py"), "");
  const big = normalizeHover({ contents: "y".repeat(5000) }, "/a.py");
  assert.equal(big.length, 4096 + "…[truncated]".length);
  assert.ok(big.endsWith("…[truncated]"));
});

test("hover tool: null becomes ok:true no-result", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log);
  try {
    const none = await registry.run(
      "lsp.hover",
      { path: file, line: 10000, character: 1 },
      ctx(dir),
    );
    assert.deepEqual(none, { ok: true, output: "no hover information" });
    const some = await registry.run(
      "lsp.hover",
      { path: file, line: 2, character: 5 },
      ctx(dir),
    );
    assert.match(some.output, /\*\*fake\*\* hover/);
  } finally {
    await stopLspServers(mgr);
  }
});

test("provider gate: --no-definition returns without a wire send", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log, ["--no-definition"]);
  try {
    const out = await registry.run(
      "lsp.definition",
      { path: file, line: 1, character: 1 },
      ctx(dir),
    );
    assert.deepEqual(out, {
      ok: false,
      output: "lsp python does not advertise definition",
    });
    const text = await readFile(log, "utf8");
    assert.ok(!text.includes("textDocument/definition")); // never sent
    const hover = await registry.run(
      "lsp.hover",
      { path: file, line: 1, character: 1 },
      ctx(dir),
    );
    assert.equal(hover.ok, true); // hover still advertised
  } finally {
    await stopLspServers(mgr);
  }
});

test("unknown extension is unavailable without spawning", async () => {
  const { dir, log } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log);
  try {
    const out = await registry.run(
      "lsp.definition",
      { path: join(dir, "note.zzz"), line: 1, character: 1 },
      ctx(dir),
    );
    assert.equal(out.ok, false);
    assert.match(out.output, /^lsp unknown unavailable:/);
    assert.equal(mgr.clients.size, 0); // spawned nothing
  } finally {
    await stopLspServers(mgr);
  }
});

// --- races, caps, lifecycle ---

test("late definition reply after timeout never resolves a later call", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log, [], { LSP_FAKE_DELAY_MS: "400" });
  try {
    const cl = await getOrStart(mgr, "python", dir);
    const uri = await ensureOpen(cl, file);
    const params = (line: number): Record<string, unknown> => ({
      textDocument: { uri },
      position: { line, character: 0 },
    });
    let timedOut = false;
    try {
      await sendRequest(cl, "textDocument/definition", params(0), 150);
    } catch {
      timedOut = true;
    }
    assert.equal(timedOut, true);
    await new Promise((r) => setTimeout(r, 600)); // late reply lands, ignored
    const msg = await sendRequest(
      cl,
      "textDocument/definition",
      params(0),
      5_000,
    );
    assert.ok(Array.isArray(msg.result)); // fresh result, not the stale one
    assert.equal(cl.pending.size, 0);
  } finally {
    await stopLspServers(mgr);
  }
});

test("pending cap: the 33rd in-flight call fails fast, never throws", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  // --hang would hang initialize too; the delay slows only definition
  // replies, so init succeeds and 32 definition calls stay in flight.
  const mgr = await start(
    registry,
    dir,
    log,
    [],
    { LSP_FAKE_DELAY_MS: "30000" },
    60_000,
  );
  try {
    const calls = Array.from({ length: 32 }, () =>
      registry.run(
        "lsp.definition",
        { path: file, line: 1, character: 1 },
        ctx(dir),
      ),
    );
    // The cap rejects the 33rd to ARRIVE, and arrival order is not start
    // order: each call first awaits its own spawn/open work, so two adjacent
    // calls can swap. Waiting until all 32 are registered makes the next call
    // the 33rd arrival for real; asserting start order instead let a call slip
    // past the cap and surface as a 10s nav timeout rather than fast failure.
    await waitFor(
      () => [...mgr.clients.values()][0]?.pending.size === 32,
      10_000,
    );
    const last = await registry.run(
      "lsp.definition",
      { path: file, line: 1, character: 1 },
      ctx(dir),
    );
    assert.equal(last.ok, false);
    assert.match(last.output, /overloaded/);
    assert.equal(
      mgr.clients.size,
      1,
      "all 33 calls share one client; without the synchronous register each would have spawned its own",
    );
    const results = await Promise.all(
      calls.map((c) =>
        Promise.race([
          c,
          new Promise((r) => setTimeout(() => r("pending"), 500)),
        ]),
      ),
    );
    for (const r of results) assert.equal(r, "pending"); // still hung, none threw
  } finally {
    await stopLspServers(mgr);
  }
});

test("crash mid-call: ok:false unavailable, dead stays dead, no orphan", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log, ["--crash"]);
  let pid: number | undefined;
  try {
    const out = await registry.run(
      "lsp.definition",
      { path: file, line: 1, character: 1 },
      ctx(dir),
    );
    assert.equal(out.ok, false);
    assert.match(out.output, /^lsp python unavailable: exit code 1$/);
    pid = [...mgr.clients.values()][0]?.child?.pid;
    const again = await registry.run(
      "lsp.definition",
      { path: file, line: 1, character: 1 },
      ctx(dir),
    );
    assert.match(again.output, /^lsp python unavailable: /);
  } finally {
    await stopLspServers(mgr);
  }
  assert.equal(childAlive(pid), false);
});

test("killing the server mid-call stubs it dead with no sibling impact", async () => {
  // Dead is per server id: the sibling here is a DIFFERENT server (go),
  // which must keep answering after python dies mid-call.
  const dirA = await mkdtemp(join(tmpdir(), "arness-lsp-a-"));
  const dirB = await mkdtemp(join(tmpdir(), "arness-lsp-b-"));
  await writeFile(join(dirA, "pyproject.toml"), "[tool]\n");
  await writeFile(join(dirB, "go.mod"), "module example\n");
  const fileA = join(dirA, "a.py");
  const fileB = join(dirB, "b.go");
  await writeFile(fileA, "x = 1\n");
  await writeFile(fileB, "package main\n");
  const registry = new ToolRegistry();
  const mgr = await startLspServers(
    {
      servers: {
        python: {
          command: process.execPath,
          args: [FIXTURE],
          env: { LSP_FAKE_DELAY_MS: "3000" },
          idleMs: null,
          disabled: false,
        },
        go: {
          command: process.execPath,
          args: [FIXTURE],
          env: {},
          idleMs: null,
          disabled: false,
        },
      },
    },
    registry,
  );
  let pidA: number | undefined;
  try {
    const pending = registry.run(
      "lsp.definition",
      { path: fileA, line: 1, character: 1 },
      ctx(dirA),
    );
    await waitFor(() => mgr.clients.size === 1);
    pidA = mgr.clients.get(`python:${dirA}`)?.child?.pid;
    assert.equal(childAlive(pidA), true);
    mgr.clients.get(`python:${dirA}`)?.child?.kill("SIGKILL");
    const out = await pending;
    assert.equal(out.ok, false);
    assert.match(out.output, /^lsp python unavailable: signal SIGKILL$/);
    // Sibling server untouched: go still answers from its own client.
    const sib = await registry.run(
      "lsp.definition",
      { path: fileB, line: 1, character: 1 },
      ctx(dirB),
    );
    assert.equal(sib.ok, true);
  } finally {
    await stopLspServers(mgr);
  }
  assert.equal(childAlive(pidA), false);
});

test("idle sweeper closes two roots to zero processes", async () => {
  const dirA = await mkdtemp(join(tmpdir(), "arness-lsp-a-"));
  const dirB = await mkdtemp(join(tmpdir(), "arness-lsp-b-"));
  for (const d of [dirA, dirB]) {
    await writeFile(join(d, "pyproject.toml"), "[tool]\n");
    await writeFile(join(d, "m.py"), "x = 1\n");
  }
  const registry = new ToolRegistry();
  const mgr = await startLspServers(
    {
      servers: {
        python: {
          command: process.execPath,
          args: [FIXTURE],
          env: {},
          idleMs: 100,
          disabled: false,
        },
      },
    },
    registry,
  );
  try {
    await registry.run(
      "lsp.definition",
      { path: join(dirA, "m.py"), line: 1, character: 1 },
      ctx(dirA),
    );
    await registry.run(
      "lsp.definition",
      { path: join(dirB, "m.py"), line: 1, character: 1 },
      ctx(dirB),
    );
    assert.equal(mgr.clients.size, 2); // two roots, two processes
    const pids = [...mgr.clients.values()].map((c) => c.child?.pid);
    assert.notEqual(pids[0], pids[1]);
    await new Promise((r) => setTimeout(r, 300));
    await idleSweep(mgr);
    assert.equal(mgr.clients.size, 0);
    for (const pid of pids) assert.equal(childAlive(pid), false);
  } finally {
    await stopLspServers(mgr);
  }
});

test("shutdown order: didClose-all, shutdown, exit; stop leaves no child", async () => {
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log);
  let pid: number | undefined;
  try {
    await registry.run(
      "lsp.definition",
      { path: file, line: 1, character: 1 },
      ctx(dir),
    );
    const cl = [...mgr.clients.values()][0];
    pid = cl?.child?.pid;
    assert.equal(childAlive(pid), true);
    await stopLspServers(mgr);
    const text = (await readFile(log, "utf8")).trim().split("\n");
    const tail = text.slice(-3);
    assert.deepEqual(tail, ["textDocument/didClose", "shutdown", "exit"]);
  } finally {
    await stopLspServers(mgr);
  }
  assert.equal(childAlive(pid), false);
});

test("an idled-out server is reusable, not poisoned", async () => {
  // The attach exit handler used to mark orderly shutdowns dead, so the next
  // use failed "unavailable: exit code 0". Idling out must leave reuse clean.
  // (Full stop unregisters the tools by design, so reuse-after-stop is a
  // re-start, not a respawn — the idle path is the realistic reuse case.)
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log, [], {}, 100);
  try {
    const first = await registry.run(
      "lsp.definition",
      { path: file, line: 1, character: 1 },
      ctx(dir),
    );
    assert.equal(first.ok, true);
    await new Promise((r) => setTimeout(r, 300));
    await idleSweep(mgr);
    assert.equal(mgr.clients.size, 0);
    const second = await registry.run(
      "lsp.definition",
      { path: file, line: 1, character: 1 },
      ctx(dir),
    );
    assert.equal(second.ok, true);
  } finally {
    await stopLspServers(mgr);
  }
});

test("one root's death does not disable a sibling root", async () => {
  // Dead is keyed by server-plus-root. Killing root A must not poison root B.
  const a = await pyRoot();
  const b = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, a.dir, a.log, []);
  try {
    const first = await registry.run(
      "lsp.definition",
      { path: a.file, line: 1, character: 1 },
      ctx(a.dir),
    );
    assert.equal(first.ok, true);
    const pid = [...mgr.clients.values()].find((c) => c.root === a.dir)?.child
      ?.pid;
    assert.ok(pid, "root A has a live child");
    process.kill(pid, "SIGKILL");
    await waitFor(
      async () =>
        [...mgr.clients.values()].find((c) => c.root === a.dir)?.dead !== null,
    );
    const second = await registry.run(
      "lsp.definition",
      { path: b.file, line: 1, character: 1 },
      ctx(b.dir),
    );
    assert.equal(second.ok, true, "root B survives root A's death");
    const third = await registry.run(
      "lsp.definition",
      { path: a.file, line: 1, character: 1 },
      ctx(a.dir),
    );
    assert.equal(third.ok, false);
    assert.match(third.output, /unavailable/);
  } finally {
    await stopLspServers(mgr);
  }
});

test("a version reset after a fresh open is accepted, not dropped as stale", async () => {
  // Without the generation reset on open, a restart publishing v1 against a
  // cached v10 would be dropped as stale forever.
  const { dir, log, file } = await pyRoot();
  const registry = new ToolRegistry();
  const mgr = await start(registry, dir, log, []);
  const diag = (message: string): Record<string, unknown> => ({
    range: {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 1 },
    },
    message,
    severity: 1,
  });
  try {
    const cl = await getOrStart(mgr, "python", dir);
    const uri = await ensureOpen(cl, file);
    handleDiagnostics(cl, { uri, version: 10, diagnostics: [diag("v10")] });
    assert.equal(cl.diags.get(uri)?.version, 10);
    // Simulate the server restarting: versions restart at 1.
    cl.versions.delete(uri);
    cl.openLang.delete(uri);
    await ensureOpen(cl, file);
    handleDiagnostics(cl, { uri, version: 1, diagnostics: [diag("v1")] });
    assert.equal(cl.diags.get(uri)?.version, 1);
    assert.equal(
      (cl.diags.get(uri)?.diagnostics[0] as { message?: string })?.message,
      "v1",
    );
  } finally {
    await stopLspServers(mgr);
  }
});

test("rust without Cargo.toml fails fast without spawning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arness-lsp-"));
  const file = join(dir, "main.rs");
  await writeFile(file, "fn main() {}\n");
  const registry = new ToolRegistry();
  const mgr = await startLspServers({ servers: {} }, registry);
  try {
    const out = await registry.run(
      "lsp.definition",
      { path: file, line: 1, character: 1 },
      ctx(dir),
    );
    assert.equal(out.ok, false);
    assert.match(out.output, /no Cargo\.toml/);
    assert.equal(mgr.clients.size, 0);
  } finally {
    await stopLspServers(mgr);
  }
});

test("serverForPath maps extensions, uriToPath strips file scheme", () => {
  assert.equal(serverForPath("a.rs"), "rust");
  assert.equal(serverForPath("a.go"), "go");
  assert.equal(serverForPath("a.cpp"), "clangd");
  assert.equal(serverForPath("a.ts"), "ts");
  assert.equal(serverForPath("a.py"), "python");
  assert.equal(serverForPath("a.zzz"), null);
  assert.equal(uriToPath("file:///x/y"), "/x/y");
});
