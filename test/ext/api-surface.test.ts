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
