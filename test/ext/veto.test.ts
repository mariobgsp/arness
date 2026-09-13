/**
 * Step 3: before_tool is the sole veto gate — a veto skips exactly one call
 * with its reason, siblings run, and a hook timeout allows (fail-open).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../../src/core/config.ts";
import { runTurn } from "../../src/core/loop.ts";
import { openSession } from "../../src/core/session.ts";
import { HookBus } from "../../src/ext/hooks.ts";
import { ExtensionLoader } from "../../src/ext/loader.ts";
import type { CommandRecord } from "../../src/ext/host.ts";
import type {
  Provider,
  StreamResult,
  WireToolCall,
} from "../../src/providers/types.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

function result(partial: Partial<StreamResult>): StreamResult {
  return {
    content: "",
    reasoning: "",
    toolCalls: [],
    usage: {
      input: 10,
      output: 5,
      total: 15,
      cachedRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    },
    stopReason: "stop",
    model: "fake/model",
    firstTokenAt: null,
    firstTokenKind: "text",
    deltas: 0,
    chars: 0,
    terminated: true,
    aborted: false,
    ...partial,
  };
}

const fakeProvider = (steps: Array<Partial<StreamResult>>): Provider => {
  let n = 0;
  return {
    id: "fake",
    supportsCacheBreakpoints: false,
    async stream(req, _signal, _hooks) {
      const step = steps[Math.min(n, steps.length - 1)] ?? {};
      n += 1;
      void req;
      return result(step);
    },
  };
};

async function rig() {
  const root = await mkdtemp(join(tmpdir(), "arness-veto-"));
  const bundled = join(root, "bundled");
  const user = join(root, "user");
  await mkdir(bundled, { recursive: true });
  await mkdir(user, { recursive: true });
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  const registry = new ToolRegistry();
  const seen: string[] = [];
  for (const name of ["probe", "other"]) {
    registry.register({
      name,
      description: `${name} tool`,
      source: "core",
      parameters: {
        type: "object",
        properties: { n: { type: "number" } },
        required: ["n"],
      },
      run: async (args) => {
        seen.push(name);
        return { ok: true, output: `${name} saw n=${String(args.n)}` };
      },
    });
  }
  const commands = new Map<string, CommandRecord>();
  const bus = new HookBus();
  const loader = new ExtensionLoader({
    bundledDir: bundled,
    userDir: user,
    registry,
    commands,
    builtinCommands: [],
    bus,
    config: cfg,
    sessionId: session.id,
    log: () => {},
  });
  return { root, bundled, session, cfg, registry, seen, bus, loader };
}

function gate(bus: HookBus) {
  return {
    turnStart: (input: string) => bus.emit("turn_start", { input }),
    turnEnd: (usage: unknown, totals: unknown) =>
      bus.emit("turn_end", { usage, totals }),
    checkTool: (name: string, args: unknown) => bus.checkTool(name, args),
    noteTool: (name: string, ok: boolean, output: string) =>
      bus.noteTool(name, ok, output),
    noteStream: (d: {
      kind: "text" | "reasoning" | "tool_call";
      chars: number;
      atMs: number;
    }) => bus.noteStream(d.kind, d.chars, d.atMs),
  };
}

const VETO_EXT = `export default async function setup(host) {
  host.on("before_tool", (p) => {
    if (p.name === "probe") return { veto: true, reason: "demo veto: probe is blocked" };
  });
}`;

test("a veto skips exactly one call and leaves the sibling running", async () => {
  const r = await rig();
  await mkdir(join(r.bundled, "veto"), { recursive: true });
  await writeFile(join(r.bundled, "veto", "index.ts"), VETO_EXT);
  await r.loader.load();
  const calls: WireToolCall[] = [
    { id: "call_1", name: "probe", args: '{"n":1}' },
    { id: "call_2", name: "other", args: '{"n":2}' },
  ];
  const turn = await runTurn(
    {
      provider: fakeProvider([
        { toolCalls: calls, stopReason: "tool_calls" },
        { content: "done", stopReason: "stop" },
      ]),
      session: r.session,
      registry: r.registry,
      config: r.cfg,
      cwd: r.root,
      ext: gate(r.bus),
      systemPrompt: "test",
    },
    "go",
  );
  assert.equal(turn.text, "done");
  assert.deepEqual(r.seen, ["other"], "only the sibling ran");
  const results = r.session.eventsOf().filter((e) => e.kind === "tool_result");
  assert.equal(results.length, 2, "every declared call has exactly one result");
  const vetoed = results.find((e) => e.data.name === "probe");
  const sibling = results.find((e) => e.data.name === "other");
  assert.equal(vetoed?.data.ok, false);
  assert.match(String(vetoed?.data.output), /demo veto: probe is blocked/);
  assert.equal(sibling?.data.ok, true);
  assert.equal(sibling?.data.output, "other saw n=2");
});

test("a before_tool timeout allows the call", async () => {
  const r = await rig();
  await mkdir(join(r.bundled, "slow-veto"), { recursive: true });
  await writeFile(
    join(r.bundled, "slow-veto", "index.ts"),
    `export default async function setup(host) {
    host.on("before_tool", async () => {
      await new Promise((rr) => setTimeout(rr, 600));
    });
  }`,
  );
  await r.loader.load();
  const turn = await runTurn(
    {
      provider: fakeProvider([
        {
          toolCalls: [{ id: "call_1", name: "probe", args: '{"n":9}' }],
          stopReason: "tool_calls",
        },
        { content: "done", stopReason: "stop" },
      ]),
      session: r.session,
      registry: r.registry,
      config: r.cfg,
      cwd: r.root,
      ext: gate(r.bus),
      systemPrompt: "test",
    },
    "go",
  );
  assert.equal(turn.text, "done");
  assert.deepEqual(r.seen, ["probe"], "the timed-out gate allowed the call");
  const vetoed = r.session.eventsOf().find((e) => e.kind === "tool_result");
  assert.equal(vetoed?.data.ok, true);
  assert.equal(
    r.loader.list().length,
    0,
    "the timed-out owner was still disabled",
  );
});
