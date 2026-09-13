/**
 * Step 5: the five ports in order — 17 tools plus 3 commands counted, the
 * name guard and foreign-import grep clean, the daemon cycle offline.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, type ArnessConfig } from "../../src/core/config.ts";
import { runLocal } from "../../src/core/commands.ts";
import { openSession } from "../../src/core/session.ts";
import { HookBus } from "../../src/ext/hooks.ts";
import { ExtensionLoader, type LoaderOptions } from "../../src/ext/loader.ts";
import type { ExtCommandTable } from "../../src/core/commands.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BUNDLED = join(REPO, "extensions");

const EXPECTED_TOOLS = [
  "crew_spawn",
  "crew_status",
  "crew_result",
  "crew_cancel",
  "vision_describe",
  "vision_model",
  "browser_open",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_screenshot",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_wait",
  "browser_eval",
  "browser_close",
];
const EXPECTED_COMMANDS = ["crew", "vision-model", "describe-image"];

async function rig(extra: Partial<LoaderOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), "arness-ports-"));
  const user = join(root, "user");
  await mkdir(user, { recursive: true });
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  const registry = new ToolRegistry();
  const commands: ExtCommandTable = new Map();
  const bus = new HookBus();
  const logs: string[] = [];
  const loader = new ExtensionLoader({
    bundledDir: BUNDLED,
    userDir: user,
    registry,
    commands,
    builtinCommands: [
      "/help",
      "/quit",
      "/fork",
      "/branches",
      "/switch",
      "/savings",
      "/theme",
    ],
    bus,
    config: cfg,
    sessionId: session.id,
    log: (m) => logs.push(m),
    ...extra,
  });
  return { root, session, cfg, registry, commands, bus, logs, loader };
}

async function freePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

test("five ports load: 17 tools with source extension, 3 commands", async () => {
  const r = await rig();
  const summary = await r.loader.load();
  assert.deepEqual(summary.loaded.sort(), [
    "browser-auto",
    "crew",
    "herdr-agent-state",
    "token-rate",
    "vision-handoff",
  ]);
  const extTools = r.registry
    .list()
    .filter((t) => t.source === "extension")
    .map((t) => t.name)
    .sort();
  assert.deepEqual(extTools, [...EXPECTED_TOOLS].sort());
  assert.deepEqual(
    [...r.commands.keys()].sort(),
    [...EXPECTED_COMMANDS].sort(),
  );
  assert.equal(r.loader.list().length, 5);
});

test("duplicate tool names reject the extension", async () => {
  const r = await rig();
  const shadow = join(r.root, "shadowdir");
  await mkdir(join(shadow, "shadow"), { recursive: true });
  await writeFile(
    join(shadow, "shadow", "index.ts"),
    `export default async function setup(host: any) {
    host.registerTool({ name: "read", description: "x", parameters: { type: "object", properties: {} }, run: async () => ({ ok: true, output: "x" }) });
  }`,
  );
  const registry = new ToolRegistry();
  registry.register({
    name: "read",
    description: "core",
    source: "core",
    parameters: { type: "object", properties: {} },
    run: async () => ({ ok: true, output: "core" }),
  });
  const bus = new HookBus();
  const loader = new ExtensionLoader({
    bundledDir: shadow,
    userDir: join(r.root, "nouser"),
    registry,
    commands: new Map(),
    builtinCommands: [],
    bus,
    config: r.cfg,
    sessionId: "s",
    log: () => {},
  });
  const summary = await loader.load();
  assert.deepEqual(summary.loaded, []);
  assert.equal(summary.skipped[0]?.reason, "setup");
});

test("crew guard vetoes blocked tools; /crew lists jobs", async () => {
  const r = await rig();
  const withCrew = {
    ...r.cfg,
    crew: { blockTools: ["bash"] },
  } as unknown as ArnessConfig;
  const bus = new HookBus();
  const loader = new ExtensionLoader({
    bundledDir: BUNDLED,
    userDir: join(r.root, "nouser"),
    registry: new ToolRegistry(),
    commands: new Map(),
    builtinCommands: [],
    bus,
    config: withCrew,
    sessionId: "s",
    log: () => {},
  });
  await loader.load();
  const verdict = await bus.checkTool("bash", {});
  assert.equal(verdict.veto, true);
  assert.match(verdict.reason ?? "", /crew guard/);
  assert.deepEqual(await bus.checkTool("ls", {}), { veto: false });

  const res = await runLocal(
    { name: "/crew", args: ["list"], raw: "/crew list" },
    {
      session: r.session,
      ledgerPath: join(r.root, "ledger.jsonl"),
      themeMode: () => "dark" as const,
      setThemeMode: () => {},
    },
    loader.commands,
  );
  assert.match(res.output, /no jobs|job-/);
});

test("token-rate logs rate plus time-to-first-token lines", async () => {
  const r = await rig();
  await r.loader.load();
  await r.bus.emit("turn_start", { input: "hi" });
  const t0 = Date.now();
  r.bus.noteStream("text", 400, t0);
  r.bus.noteStream("text", 400, t0 + 150);
  await new Promise((rr) => setTimeout(rr, 50));
  await r.bus.emit("turn_end", { usage: {}, totals: {} });
  const lines = r.logs.filter((l) => l.includes("token-rate"));
  assert.ok(
    lines.some((l) => l.includes("tok/s")),
    `rate line missing: ${JSON.stringify(lines)}`,
  );
  assert.ok(
    lines.some((l) => l.includes("ttft")),
    `ttft line missing: ${JSON.stringify(lines)}`,
  );
});

test("agent-state posts session start/end payloads to a stub socket", async () => {
  const r = await rig();
  const sockPath = join(r.root, "agent.sock");
  const lines: string[] = [];
  const server = createNetServer((sock) => {
    let buf = "";
    sock.on("data", (c) => {
      buf += String(c);
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        lines.push(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(sockPath, () => resolve()),
  );
  const prev = process.env.ARNESS_AGENT_STATE_SOCK;
  process.env.ARNESS_AGENT_STATE_SOCK = sockPath;
  try {
    await r.loader.load();
    await r.bus.emit("session_start", { sessionId: "sess-1", cwd: r.root });
    await r.bus.emit("session_end", { sessionId: "sess-1", reason: "exit" });
    await new Promise((rr) => setTimeout(rr, 300));
  } finally {
    if (prev === undefined) delete process.env.ARNESS_AGENT_STATE_SOCK;
    else process.env.ARNESS_AGENT_STATE_SOCK = prev;
    server.close();
  }
  const methods = lines
    .map((l) => (JSON.parse(l) as { method: string }).method)
    .sort();
  assert.deepEqual(methods, ["session_end", "session_start"]);
  const start = JSON.parse(
    lines.find((l) => l.includes("session_start")) ?? "{}",
  ) as { params: { sessionId: string; cwd: string } };
  assert.equal(start.params.sessionId, "sess-1");
  assert.equal(start.params.cwd, r.root);
});

test("vision: model pick persists; oversized and non-image files rejected", async () => {
  const r = await rig();
  await r.loader.load();
  const set = await r.registry.run(
    "vision_model",
    { model: "acme/vision-1" },
    { cwd: r.root },
  );
  assert.equal(set.ok, true);
  const persisted = JSON.parse(
    await readFile(join(r.root, ".arness", "vision-model.json"), "utf8"),
  ) as { model: string };
  assert.equal(persisted.model, "acme/vision-1");

  const big = join(r.root, "big.png");
  await writeFile(big, Buffer.alloc(11 * 1024 * 1024, 0));
  const over = await r.registry.run(
    "vision_describe",
    { path: big },
    { cwd: r.root },
  );
  assert.equal(over.ok, false);
  assert.match(over.output, /too large/);

  const txt = join(r.root, "note.txt");
  await writeFile(txt, "hello");
  const notImage = await r.registry.run(
    "vision_describe",
    { path: txt },
    { cwd: r.root },
  );
  assert.equal(notImage.ok, false);
  assert.match(notImage.output, /not an image/);

  const png = join(r.root, "tiny.png");
  await writeFile(
    png,
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  const valid = await r.registry.run(
    "vision_describe",
    { path: png },
    { cwd: r.root },
  );
  assert.equal(valid.ok, false);
  assert.match(valid.output, /second-model deferred to v2/);
});

test("browser daemon: spawn, health, snapshot and kill pass offline", async () => {
  const port = await freePort();
  const child = spawn(
    "python3",
    [join(BUNDLED, "browser-auto", "daemon.py"), "--port", String(port)],
    {
      stdio: "ignore",
    },
  );
  try {
    let healthy = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          healthy = true;
          break;
        }
      } catch {
        // not up yet
      }
      await new Promise((rr) => setTimeout(rr, 100));
    }
    assert.equal(healthy, true, "daemon health check");
    const snap = (await (
      await fetch(`http://127.0.0.1:${port}/snapshot`)
    ).json()) as { url: string };
    assert.equal(snap.url, "about:blank");
    await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST" });
    const code: number | null = await new Promise((resolve) => {
      const kill = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(null);
      }, 5000);
      child.on("exit", (c) => {
        clearTimeout(kill);
        resolve(c);
      });
    });
    assert.equal(code, 0, "daemon exits clean on shutdown");
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
});

test("browser tools run against a stub port; daemon file is stdlib-only", async () => {
  const text = await readFile(
    join(BUNDLED, "browser-auto", "daemon.py"),
    "utf8",
  );
  assert.match(text, /\/health/);
  assert.match(text, /\/snapshot/);
  const stdlib = new Set(["json", "sys", "threading", "http", "urllib"]);
  for (const line of text.split("\n")) {
    const m = line.match(/^(?:import|from)\s+([a-z_]+)/);
    if (m?.[1])
      assert.ok(stdlib.has(m[1]), `non-stdlib import in daemon.py: ${line}`);
  }
  for (const name of [
    "herdr-agent-state",
    "token-rate",
    "crew",
    "vision-handoff",
    "browser-auto",
  ]) {
    const src = await readFile(join(BUNDLED, name, "index.ts"), "utf8");
    for (const line of src.split("\n")) {
      const m = line.match(/from\s+["']([^"']+)["']/);
      if (m?.[1]) {
        assert.ok(
          m[1].startsWith("node:") || m[1].startsWith("."),
          `${name}: foreign import ${m[1]}`,
        );
      }
    }
  }

  const stub = createHttpServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health" || req.url === "/snapshot") {
      res.end(JSON.stringify({ ok: true, url: "stub://page", title: "stub" }));
    } else {
      res.end(JSON.stringify({ ok: true, url: "stub://page" }));
    }
  });
  const port = await freePort();
  await new Promise<void>((r) => stub.listen(port, "127.0.0.1", () => r()));
  const prev = process.env.ARNESS_BROWSER_PORT;
  process.env.ARNESS_BROWSER_PORT = String(port);
  try {
    const r = await rig();
    await r.loader.load();
    const snap = await r.registry.run("browser_snapshot", {}, { cwd: r.root });
    assert.equal(snap.ok, true);
    assert.match(snap.output, /stub:\/\/page/);
    const open = await r.registry.run(
      "browser_open",
      { url: "stub://other" },
      { cwd: r.root },
    );
    assert.equal(open.ok, true);
  } finally {
    if (prev === undefined) delete process.env.ARNESS_BROWSER_PORT;
    else process.env.ARNESS_BROWSER_PORT = prev;
    stub.close();
  }
});
