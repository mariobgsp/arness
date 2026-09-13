/**
 * Step 1: the host surface is exactly the spec set — no more, no less —
 * and no extension file imports anything foreign.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { createHost, type HostDeps } from "../../src/ext/host.ts";
import { HOOK_NAMES } from "../../src/ext/types.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

function deps(over: Partial<HostDeps> = {}): HostDeps {
  return {
    owner: "fixture",
    registry: new ToolRegistry(),
    commands: new Map(),
    builtinCommands: ["/help", "/quit"],
    hooks: { add: () => {}, removeOwner: () => {} },
    config: { get: () => undefined },
    cwd: "/tmp",
    sessionId: "s1",
    log: () => {},
    disable: () => {},
    ...over,
  };
}

test("host keys are exactly the spec set", () => {
  const { host } = createHost(deps());
  assert.deepEqual(Object.keys(host).sort(), [
    "apiVersion",
    "config",
    "cwd",
    "log",
    "on",
    "registerCommand",
    "registerTool",
    "sessionId",
  ]);
  assert.equal(host.apiVersion, "1");
  assert.deepEqual(Object.keys(host.config).sort(), ["get"]);
  assert.equal(host.cwd, "/tmp");
  assert.equal(host.sessionId, "s1");
});

test("exactly seven hooks, unknown hook rejected", () => {
  assert.deepEqual([...HOOK_NAMES].sort(), [
    "after_tool",
    "before_tool",
    "session_end",
    "session_start",
    "stream_delta",
    "turn_end",
    "turn_start",
  ]);
  const { host } = createHost(deps());
  for (const name of HOOK_NAMES) host.on(name, () => {});
  assert.throws(() => host.on("message" as never, () => {}), /unknown hook/);
});

test("bad command names and collisions throw", () => {
  const d = deps({
    commands: new Map([
      [
        "taken",
        {
          description: "x",
          owner: "sib",
          handler: async () => ({ ok: true, text: "x" }),
        },
      ],
    ]),
  });
  const { host } = createHost(d);
  assert.throws(
    () =>
      host.registerCommand({
        name: "/crew",
        description: "x",
        handler: async () => ({ ok: true, text: "x" }),
      }),
    /no leading slash/,
  );
  assert.throws(
    () =>
      host.registerCommand({
        name: "help",
        description: "x",
        handler: async () => ({ ok: true, text: "x" }),
      }),
    /builtin/,
  );
  assert.throws(
    () =>
      host.registerCommand({
        name: "taken",
        description: "x",
        handler: async () => ({ ok: true, text: "x" }),
      }),
    /sibling/,
  );
  host.registerCommand({
    name: "crew",
    description: "x",
    handler: async () => ({ ok: true, text: "x" }),
  });
  assert.ok(d.commands.has("crew"));
});

test("duplicate tool registration throws, revoke rolls back", () => {
  const d = deps();
  const { host, revoke } = createHost(d);
  host.registerTool({
    name: "t_one",
    description: "x",
    parameters: { type: "object", properties: {} },
    run: async () => ({ ok: true, output: "1" }),
  });
  host.registerCommand({
    name: "gone",
    description: "x",
    handler: async () => ({ ok: true, text: "x" }),
  });
  let hooks = 0;
  const d2 = deps({
    registry: d.registry,
    commands: d.commands,
    hooks: {
      add: () => {
        hooks += 1;
      },
      removeOwner: () => {
        hooks = 0;
      },
    },
  });
  const h2 = createHost({ ...d2, owner: "fixture" });
  h2.host.on("turn_start", () => {});
  assert.equal(hooks, 1);
  assert.throws(
    () =>
      host.registerTool({
        name: "t_one",
        description: "y",
        parameters: { type: "object", properties: {} },
        run: async () => ({ ok: true, output: "y" }),
      }),
    /duplicate/,
  );
  revoke();
  assert.equal(d.registry.has("t_one"), false);
  assert.equal(d.commands.has("gone"), false);
  h2.revoke();
  assert.equal(hooks, 0);
});

test("hook payloads carry exactly the documented shapes", async () => {
  // Additive-only is structural here, not prose: a rename, removal, or reshape
  // of any payload fails this test. Drives a real turn with recorders on every
  // per-turn hook rather than asserting the bus in isolation.
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openSession } = await import("../../src/core/session.ts");
  const { loadConfig } = await import("../../src/core/config.ts");
  const { runTurn } = await import("../../src/core/loop.ts");
  const { HookBus } = await import("../../src/ext/hooks.ts");

  const root = await mkdtemp(join(tmpdir(), "arness-contract-"));
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  const registry = new ToolRegistry();
  registry.register({
    name: "probe",
    description: "probe",
    source: "core",
    parameters: { type: "object", properties: {} },
    run: async () => ({ ok: true, output: "p" }),
  });
  const bus = new HookBus();
  const seen: Record<string, unknown[]> = {};
  for (const name of ["turn_start", "before_tool", "after_tool", "turn_end"] as const) {
    bus.add("contract", name, (payload: unknown) => {
      seen[name] = [...(seen[name] ?? []), payload];
    });
  }
  const gate = {
    turnStart: (input: string) => bus.emit("turn_start", { input }),
    turnEnd: (usage: unknown, totals: unknown) =>
      bus.emit("turn_end", { usage, totals }),
    checkTool: (name: string, args: unknown) => bus.checkTool(name, args),
    noteTool: (name: string, ok: boolean, output: string) =>
      bus.noteTool(name, ok, output),
    noteStream: () => Promise.resolve(),
  };
  await runTurn(
    {
      provider: {
        id: "fake",
        supportsCacheBreakpoints: false,
        async stream(_req, _signal, _hooks) {
          return {
            content: "done",
            reasoning: "",
            toolCalls: [
              { id: "c1", name: "probe", args: "{}" },
            ],
            usage: null,
            stopReason: "stop",
            model: null,
            firstTokenAt: null,
            firstTokenKind: null,
            deltas: 0,
            chars: 0,
            terminated: true,
            aborted: false,
          };
        },
      },
      session,
      registry,
      config: cfg,
      cwd: root,
      ext: gate,
      systemPrompt: "test",
    },
    "go",
  );
  const keys = (v: unknown): string[] =>
    Object.keys(v as Record<string, unknown>).sort();
  assert.deepEqual(keys(seen.turn_start?.[0]), ["input"]);
  assert.deepEqual(keys(seen.before_tool?.[0]), ["args", "name"]);
  assert.deepEqual(keys(seen.after_tool?.[0]), ["name", "ok", "output"]);
  assert.deepEqual(keys(seen.turn_end?.[0]), ["totals", "usage"]);
});
