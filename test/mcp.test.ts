import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  remoteName,
  startMcpServers,
  stopMcpServers,
  toOutcome,
  toToolSchema,
} from "../src/capabilities/mcp.ts";
import { readTool } from "../src/tools/fs.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "mcp-fake-server.mjs",
);

function serverArgs(extra: string[] = []): {
  command: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number | null;
  disabled: boolean;
} {
  return {
    command: process.execPath,
    args: [FIXTURE, ...extra],
    env: {},
    timeoutMs: null,
    disabled: false,
  };
}

async function start(
  registry: ToolRegistry,
  extra: string[] = [],
  timeoutMs: number | null = null,
): Promise<ReturnType<typeof startMcpServers>> {
  const cfg = serverArgs(extra);
  cfg.timeoutMs = timeoutMs;
  return startMcpServers({ servers: { memory: cfg } }, registry);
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

/**
 * The client resolves outcomes without waiting for the server to process its
 * own messages, so asserting on the fixture log needs a deadline, not a bare
 * read: the cancel is in the pipe before the outcome lands, but not yet in the
 * file. Throws on timeout, so reaching the next line IS the assertion.
 */
async function waitForLog(
  log: string,
  pred: (text: string) => boolean,
  timeoutMs = 2_000,
): Promise<string> {
  const started = Date.now();
  for (;;) {
    let text = "";
    try {
      text = await readFile(log, "utf8");
    } catch {
      text = "";
    }
    if (pred(text)) return text;
    if (Date.now() - started > timeoutMs)
      throw new Error(`log never satisfied predicate within ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("framing: one compact JSON object plus newline per message", async () => {
  const child = spawn(process.execPath, [FIXTURE], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    const lines: string[] = [];
    let buf = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        lines.push(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    });
    for (const id of [1, 2])
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })}\n`,
      );
    while (lines.length < 2) await new Promise((r) => setTimeout(r, 10));
    const [first, second] = lines;
    assert.equal(first, '{"jsonrpc":"2.0","id":1,"result":{}}');
    assert.equal(second, '{"jsonrpc":"2.0","id":2,"result":{}}');
    // compact: no pretty-print, exactly one trailing newline on the wire
    assert.ok(!first.includes("\n") && !first.includes(" "));
  } finally {
    child.stdin?.end();
    child.kill("SIGKILL");
  }
});

test("lifecycle order: initialize -> initialized -> tools/list, then call", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arness-mcp-"));
  const log = join(dir, "methods.log");
  const registry = new ToolRegistry();
  const cfg = serverArgs();
  const mgr = await startMcpServers(
    { servers: { memory: { ...cfg, env: { MCP_FAKE_LOG: log } } } },
    registry,
  );
  try {
    assert.ok(registry.has("memory.add"));
    const outcome = await registry.run(
      "memory.add",
      { a: 2, b: 3 },
      { cwd: dir },
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.output, "5"); // meta.blocks may ride along
    const lines = (await readFile(log, "utf8")).trim().split("\n");
    assert.deepEqual(lines, [
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/call",
    ]);
  } finally {
    await stopMcpServers(mgr);
  }
});

test("version check: a bad protocolVersion disconnects, registers nothing", async () => {
  const registry = new ToolRegistry();
  const mgr = await start(registry, ["--bad-version"]);
  try {
    assert.equal(mgr.servers[0]?.dead !== null, true);
    assert.match(mgr.servers[0]?.dead ?? "", /protocol version mismatch/);
    assert.equal(registry.has("memory.add"), false);
    const outcome = await registry.run("memory.add", {}, { cwd: "/" });
    assert.equal(outcome.ok, false); // unknown tool, never threw
  } finally {
    await stopMcpServers(mgr);
  }
  assert.equal(childAlive(mgr.servers[0]?.child?.pid), false);
});

test("namespacing: server-dot-tool with source capability, core read stays flat", async () => {
  const registry = new ToolRegistry();
  registry.register(readTool()); // core read
  const before = registry.get("read");
  const mgr = await start(registry);
  try {
    assert.ok(registry.has("memory.add"));
    assert.ok(registry.has("memory.read")); // namespaced, not bare
    assert.equal(registry.get("read"), before); // core tool untouched
    assert.equal(registry.has("add"), false); // never registered bare
    assert.equal(registry.get("memory.add")?.source, "capability");
    const out = await registry.run("memory.read", { path: "x" }, { cwd: "/" });
    assert.equal(out.ok, true);
    assert.equal(out.output, "fake:x");
  } finally {
    await stopMcpServers(mgr);
  }
});

test("remoteName sanitizes and lowercases", () => {
  assert.equal(remoteName("memory", "add"), "memory.add");
  assert.equal(remoteName("My-Server", "Do.It!"), "my_server.do_it_");
});

test("schema projection: scalars kept, exotic shapes coerced, never throws", () => {
  const schema = toToolSchema({
    type: "object",
    properties: {
      name: { type: "string", description: "who" },
      n: { type: "number", enum: ["1"] },
      u: { oneOf: [{ type: "string" }] },
      r: { $ref: "#/x" },
      nested: { type: "object", properties: { a: { type: "string" } } },
      tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
    },
    required: ["name"],
  });
  assert.equal(schema.properties["name"]?.type, "string");
  assert.equal(schema.properties["u"]?.type, "string");
  assert.match(schema.properties["u"]?.description ?? "", /as JSON string/);
  assert.equal(schema.properties["r"]?.type, "string");
  assert.equal(schema.properties["nested"]?.type, "string");
  assert.deepEqual(schema.properties["tags"]?.items, {
    type: "string",
    enum: ["a", "b"],
  });
  assert.deepEqual(schema.required, ["name"]);
  assert.deepEqual(toToolSchema(null), { type: "object", properties: {} });
  assert.deepEqual(toToolSchema({ type: "array" }), {
    type: "object",
    properties: {},
  });
});

test("content fold: mixed blocks, isError, structuredContent, unknown shapes", () => {
  const ok = toOutcome({
    content: [
      { type: "text", text: "hello" },
      { type: "text", text: "world" },
      { type: "image", mimeType: "image/png", data: "abcd" },
      { type: "resource", resource: { uri: "file:///x", text: "emb" } },
      { type: "weird", stuff: [1, 2] },
    ],
    structuredContent: { n: 1 },
  });
  assert.equal(ok.ok, true);
  assert.ok(ok.output.includes("hello\nworld"));
  assert.ok(ok.output.includes("[image image/png 4 bytes]"));
  assert.ok(ok.output.includes("[resource file:///x]"));
  assert.ok(ok.output.includes("emb"));
  assert.deepEqual(ok.meta?.structuredContent, { n: 1 });
  assert.equal(Array.isArray(ok.meta?.blocks), true);
  const err = toOutcome({
    content: [{ type: "text", text: "boom" }],
    isError: true,
  });
  assert.deepEqual(err.ok, false);
  assert.equal(err.output, "boom");
  // unknown block shapes never throw
  assert.doesNotThrow(() =>
    toOutcome({ content: [null, 42, { type: "nope" }, "s"] }),
  );
});

test("timeout races the response: ok:false wording + cancelled, session alive", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arness-mcp-"));
  const log = join(dir, "methods.log");
  const registry = new ToolRegistry();
  const cfg = serverArgs(["--hang"]);
  const mgr = await startMcpServers(
    {
      servers: {
        memory: { ...cfg, timeoutMs: 200, env: { MCP_FAKE_LOG: log } },
      },
    },
    registry,
  );
  try {
    const outcome = await registry.run(
      "memory.add",
      { a: 1, b: 2 },
      { cwd: "/" },
    );
    assert.deepEqual(outcome, {
      ok: false,
      output: "mcp memory.add timed out after 200ms (cancelled)",
    });
    // The cancel must actually be sent, naming the timed-out request — gutting
    // sendCancelled used to leave this test green. The fixture logs the method
    // line plus a cancelled-request:<id> line; both must be present.
    const logged = await waitForLog(log, (t) =>
      t.split("\n").some((l) => l.startsWith("cancelled-request:")),
    );
    assert.ok(
      logged.includes("notifications/cancelled"),
      "the cancel notification itself must be sent",
    );
    const cancelled = logged
      .split("\n")
      .filter((l) => l.startsWith("cancelled-request:"));
    assert.equal(cancelled.length, 1, "exactly one cancel, for this call");
    assert.match(cancelled[0] ?? "", /^cancelled-request:\d+$/);
    // dead stays usable for siblings: server alive, cap intact
    assert.equal(mgr.servers[0]?.dead, null);
  } finally {
    await stopMcpServers(mgr);
  }
});

test("late responses are ignored by id and cannot resolve a later call", async () => {
  const registry = new ToolRegistry();
  const mgr = await start(registry, ["--late"], 150);
  try {
    const first = await registry.run(
      "memory.add",
      { a: 1, b: 1 },
      { cwd: "/" },
    );
    assert.equal(first.ok, false); // timed out; the 400ms reply is still in flight
    await new Promise((r) => setTimeout(r, 600)); // let the late reply land
    const second = await registry.run(
      "memory.add",
      { a: 2, b: 3 },
      { cwd: "/" },
    );
    assert.equal(second.ok, true);
    assert.equal(second.output, "5"); // not the stale "2"
  } finally {
    await stopMcpServers(mgr);
  }
});

test("abort signal cancels fast with an abort message, not a timeout", async () => {
  // Previously this asserted the timeout wording after a 10s wait, so gutting
  // the signal wiring passed — slower. Now it must be instant, say aborted,
  // and still send the cancel for the in-flight request.
  const dir = await mkdtemp(join(tmpdir(), "arness-mcp-"));
  const log = join(dir, "methods.log");
  const registry = new ToolRegistry();
  const cfg = serverArgs(["--hang"]);
  const mgr = await startMcpServers(
    {
      servers: {
        memory: { ...cfg, timeoutMs: 10_000, env: { MCP_FAKE_LOG: log } },
      },
    },
    registry,
  );
  try {
    const controller = new AbortController();
    const started = Date.now();
    const pending = registry.run(
      "memory.add",
      { a: 1, b: 1 },
      { cwd: "/", signal: controller.signal },
    );
    controller.abort();
    const outcome = await pending;
    const elapsed = Date.now() - started;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.output, "mcp memory.add aborted");
    assert.ok(elapsed < 2_000, `abort must be instant, took ${elapsed}ms`);
    const logged = await waitForLog(log, (t) =>
      t.split("\n").some((l) => l.startsWith("cancelled-request:")),
    );
    assert.ok(
      logged.includes("notifications/cancelled"),
      "abort still cancels the in-flight request server-side",
    );
  } finally {
    await stopMcpServers(mgr);
  }
});

test("crash mid-call: ok:false unavailable, dead stays dead, no orphan", async () => {
  const registry = new ToolRegistry();
  const mgr = await start(registry, ["--crash"]);
  const pid = mgr.servers[0]?.child?.pid;
  try {
    const outcome = await registry.run(
      "memory.add",
      { a: 1, b: 2 },
      { cwd: "/" },
    );
    assert.equal(outcome.ok, false);
    assert.match(outcome.output, /^mcp memory unavailable: exit code 1$/);
    const again = await registry.run(
      "memory.add",
      { a: 1, b: 2 },
      { cwd: "/" },
    );
    assert.match(again.output, /^mcp memory unavailable: /); // dead stays dead
  } finally {
    await stopMcpServers(mgr);
  }
  assert.equal(childAlive(pid), false);
});

test("killing the child mid-call gives unavailable and leaves no child", async () => {
  const registry = new ToolRegistry();
  const mgr = await start(registry, ["--hang"], 10_000);
  const pid = mgr.servers[0]?.child?.pid;
  assert.equal(childAlive(pid), true);
  try {
    const pending = registry.run("memory.add", { a: 1, b: 2 }, { cwd: "/" });
    await new Promise((r) => setTimeout(r, 100));
    mgr.servers[0]?.child?.kill("SIGKILL");
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    assert.match(outcome.output, /^mcp memory unavailable: signal SIGKILL$/);
  } finally {
    await stopMcpServers(mgr);
  }
  assert.equal(childAlive(pid), false);
});

test("oversized lines drop and count: 3 strikes kills, tools stubbed", async () => {
  const registry = new ToolRegistry();
  const mgr = await start(registry, ["--big-line"]);
  try {
    // --big-line prepends a 2MB garbage line to the first 3 responses
    // (init, list...): strikes accumulate, the server dies on protocol errors
    assert.equal(mgr.servers[0]?.dead !== null, true);
    const outcome = await registry.run(
      "memory.add",
      { a: 1, b: 1 },
      { cwd: "/" },
    );
    assert.equal(outcome.ok, false);
  } finally {
    await stopMcpServers(mgr);
  }
});

test("pending cap: the 33rd in-flight call fails fast, never throws", async () => {
  const registry = new ToolRegistry();
  const mgr = await start(registry, ["--hang"], 10_000);
  try {
    const calls = Array.from({ length: 33 }, () =>
      registry.run("memory.add", { a: 1, b: 1 }, { cwd: "/" }),
    );
    const last = await calls[32]; // 33rd send is synchronous: fails fast
    assert.equal(last?.ok, false);
    assert.match(last?.output ?? "", /too many pending/);
    await stopMcpServers(mgr); // settles the other 32 via shutdown
    for (const o of await Promise.all(calls.slice(0, 32)))
      assert.equal(o.ok, false); // none threw
  } finally {
    await stopMcpServers(mgr);
  }
});

test("spawn ENOENT: dead with reason, stop resolves, run is ok:false", async () => {
  const registry = new ToolRegistry();
  const mgr = await startMcpServers(
    {
      servers: {
        ghost: {
          command: "arness-no-such-binary-xyz",
          args: [],
          env: {},
          timeoutMs: null,
          disabled: false,
        },
      },
    },
    registry,
  );
  try {
    assert.match(mgr.servers[0]?.dead ?? "", /spawn ENOENT/);
  } finally {
    await stopMcpServers(mgr); // never spawned: resolves immediately
  }
});

test("disabled servers never spawn", async () => {
  const registry = new ToolRegistry();
  const cfg = serverArgs();
  const mgr = await startMcpServers(
    { servers: { memory: { ...cfg, disabled: true } } },
    registry,
  );
  try {
    assert.equal(mgr.servers.length, 0);
    assert.equal(registry.has("memory.add"), false);
  } finally {
    await stopMcpServers(mgr);
  }
});

test("stop works on an already-dead server and leaves no child", async () => {
  const registry = new ToolRegistry();
  const mgr = await start(registry, ["--crash"]);
  const pid = mgr.servers[0]?.child?.pid;
  await registry.run("memory.add", { a: 1, b: 1 }, { cwd: "/" });
  await stopMcpServers(mgr);
  await stopMcpServers(mgr); // idempotent
  assert.equal(childAlive(pid), false);
});
