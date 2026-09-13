/**
 * The enforcement half of the todo capability: opt-in guard, opt-in close-out.
 * Every test here answers one question the operator's workflow depends on —
 * is it contained, is it off unless asked, does it fail open, can it deadlock.
 */

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { loadConfig } from "../src/core/config.ts";
import { runTurn } from "../src/core/loop.ts";
import { openSession, type Session } from "../src/core/session.ts";
import { HookBus } from "../src/ext/hooks.ts";
import {
  startTodoCapability,
  type TodoState,
} from "../src/capabilities/todo.ts";
import {
  countTodos,
  createTodoGuard,
  startTodoGuard,
} from "../src/capabilities/todo-guard.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type {
  Provider,
  StreamResult,
  WireToolCall,
} from "../src/providers/types.ts";

const tmpDirs: string[] = [];
after(async () => {
  for (const dir of tmpDirs) await rm(dir, { recursive: true, force: true });
});

async function scratchSession(): Promise<Session> {
  const dir = await mkdtemp(join(tmpdir(), "arness-todo-guard-"));
  tmpDirs.push(dir);
  return openSession({ dir, cwd: "/tmp/work" });
}

function stateWith(subjects: string[]): TodoState {
  return {
    items: subjects.map((subject, i) => ({
      id: i + 1,
      subject,
      description: "",
      status: "pending" as const,
      owner: null,
      activeForm: null,
      blockedBy: [],
    })),
    nextId: subjects.length + 1,
  };
}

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

describe("todo guard (armed)", () => {
  it("refuses the first non-read-only call of a turn while the list is empty", () => {
    const guard = createTodoGuard(true, () => []);
    guard.turnStart();
    const v = guard.beforeTool({ name: "write", args: {} });
    assert.equal(v?.veto, true);
    assert.match(v?.reason ?? "", /todo_add/);
  });

  it("stands down after one nudge and allows the rest of the turn", () => {
    const guard = createTodoGuard(true, () => []);
    guard.turnStart();
    assert.equal(guard.beforeTool({ name: "write" })?.veto, true);
    assert.equal(guard.beforeTool({ name: "edit" }), undefined);
    // A new turn re-arms the nudge.
    guard.turnStart();
    assert.equal(guard.beforeTool({ name: "bash" })?.veto, true);
  });

  it("never blocks read-only tools, lsp.*, or the tools that satisfy it", () => {
    const guard = createTodoGuard(true, () => []);
    for (const name of [
      "read",
      "grep",
      "find",
      "ls",
      "lsp.diagnostics",
      "lsp.definition",
      "todo_list",
      "todo_add",
      "todo_get",
      "crew_open",
      "crew_close",
      "crew_spawn",
    ]) {
      guard.turnStart();
      assert.equal(
        guard.beforeTool({ name }),
        undefined,
        `${name} must not be blocked`,
      );
    }
  });

  it("allows the call once a todo exists", () => {
    const guard = createTodoGuard(true, () => stateWith(["x"]).items);
    guard.turnStart();
    assert.equal(guard.beforeTool({ name: "write" }), undefined);
  });

  it("fails open when its state reader throws", () => {
    const guard = createTodoGuard(true, () => {
      throw new Error("torn state");
    });
    guard.turnStart();
    assert.equal(guard.beforeTool({ name: "write" }), undefined);
  });
});

describe("todo guard is opt-in", () => {
  it("is off by default in config", async () => {
    const root = await mkdtemp(join(tmpdir(), "arness-guard-cfg-"));
    tmpDirs.push(root);
    const cfg = await loadConfig({
      env: {},
      cwd: root,
      dirs: { configDir: join(root, "config"), stateDir: root },
    });
    assert.equal(cfg.todo.guard, false);
  });

  it("reads todo.guard from the file and lets env override it", async () => {
    const root = await mkdtemp(join(tmpdir(), "arness-guard-cfg2-"));
    tmpDirs.push(root);
    const configDir = join(root, "config");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "arness.json"),
      JSON.stringify({ todo: { guard: true } }),
    );
    const fromFile = await loadConfig({
      env: {},
      cwd: root,
      dirs: { configDir, stateDir: root },
    });
    assert.equal(fromFile.todo.guard, true);
    const overridden = await loadConfig({
      env: { ARNESS_TODO_GUARD: "0" },
      cwd: root,
      dirs: { configDir, stateDir: root },
    });
    assert.equal(overridden.todo.guard, false);
  });

  it("registers no tools and installs no hook when unarmed", async () => {
    const session = await scratchSession();
    const registry = new ToolRegistry();
    const todo = startTodoCapability(session, registry);
    const bus = new HookBus();
    startTodoGuard(false, todo, registry, bus);
    const names = registry.specs().map((t) => t.name);
    assert.equal(names.includes("crew_open"), false);
    assert.equal(names.includes("crew_close"), false);
    assert.deepEqual(bus.owners(), []);
  });
});

describe("before_tool contract is fail-open", () => {
  it("a hook that throws allows the call", async () => {
    const bus = new HookBus();
    bus.add("broken", "before_tool", () => {
      throw new Error("boom");
    });
    const verdict = await bus.checkTool("write", {});
    assert.equal(verdict.veto, false);
  });

  it("a hook that times out allows the call", async () => {
    const bus = new HookBus();
    bus.add("slow", "before_tool", async () => {
      await new Promise((r) => setTimeout(r, 600));
    });
    const verdict = await bus.checkTool("write", {});
    assert.equal(verdict.veto, false);
  });
});

describe("crew close-out", () => {
  async function armed() {
    const session = await scratchSession();
    const registry = new ToolRegistry();
    const todo = startTodoCapability(session, registry);
    startTodoGuard(true, todo, registry, null);
    return { registry, todo };
  }

  it("crew_open reports the list and the counts", async () => {
    const { registry } = await armed();
    await registry.get("todo_add")?.run({ subject: "a" }, { cwd: "/tmp" });
    await registry.get("todo_add")?.run({ subject: "b" }, { cwd: "/tmp" });
    await registry
      .get("todo_update")
      ?.run({ id: 1, status: "completed" }, { cwd: "/tmp" });
    const opened = await registry.get("crew_open")?.run({}, { cwd: "/tmp" });
    assert.equal(opened?.ok, true);
    assert.match(opened?.output ?? "", /todo 1\/2 completed/);
    assert.match(opened?.output ?? "", /1 pending, 0 in_progress, 1 completed/);
  });

  it("crew_close refuses while a todo is pending and names the id", async () => {
    const { registry } = await armed();
    await registry.get("todo_add")?.run({ subject: "a" }, { cwd: "/tmp" });
    await registry.get("todo_add")?.run({ subject: "b" }, { cwd: "/tmp" });
    await registry
      .get("todo_update")
      ?.run({ id: 1, status: "completed" }, { cwd: "/tmp" });
    const closed = await registry.get("crew_close")?.run({}, { cwd: "/tmp" });
    assert.equal(closed?.ok, false);
    assert.match(closed?.output ?? "", /2 \(pending\)/);
    assert.doesNotMatch(closed?.output ?? "", /\b1 \(/);
  });

  it("crew_close succeeds once every task is completed", async () => {
    const { registry } = await armed();
    await registry.get("todo_add")?.run({ subject: "a" }, { cwd: "/tmp" });
    await registry
      .get("todo_update")
      ?.run({ id: 1, status: "completed" }, { cwd: "/tmp" });
    const closed = await registry.get("crew_close")?.run({}, { cwd: "/tmp" });
    assert.equal(closed?.ok, true);
    assert.match(closed?.output ?? "", /every task is completed/);
  });

  it("counts only live tasks", () => {
    const counts = countTodos([
      ...stateWith(["a", "b"]).items,
      {
        id: 3,
        subject: "gone",
        description: "",
        status: "deleted",
        owner: null,
        activeForm: null,
        blockedBy: [],
      },
    ]);
    assert.deepEqual(counts, { pending: 2, in_progress: 0, completed: 0 });
  });
});

describe("guard through a real turn", () => {
  it("nudges, exempts todo_*/read, and never deadlocks", async () => {
    const session = await scratchSession();
    const registry = new ToolRegistry();
    const todo = startTodoCapability(session, registry);
    const seen: string[] = [];
    for (const name of ["read", "bash"]) {
      registry.register({
        name,
        description: `${name} tool`,
        source: "core",
        parameters: { type: "object", properties: {} },
        run: async () => {
          seen.push(name);
          return { ok: true, output: `${name} ran` };
        },
      });
    }
    const bus = new HookBus();
    startTodoGuard(true, todo, registry, bus);
    assert.ok(bus.owners().includes("todo-guard"));

    const calls: WireToolCall[] = [
      { id: "c1", name: "read", args: "{}" },
      { id: "c2", name: "bash", args: "{}" },
      { id: "c3", name: "todo_add", args: '{"subject":"x"}' },
      { id: "c4", name: "bash", args: "{}" },
    ];
    await runTurn(
      {
        provider: fakeProvider([
          { toolCalls: calls, stopReason: "tool_calls" },
          { content: "done", stopReason: "stop" },
        ]),
        session,
        registry,
        config: await loadConfig({
          env: {},
          cwd: "/tmp/work",
          dirs: { configDir: "/tmp/cfg", stateDir: "/tmp/state" },
        }),
        cwd: "/tmp/work",
        ext: gate(bus),
        systemPrompt: "test",
      },
      "go",
    );

    const results = session.eventsOf().filter((e) => e.kind === "tool_result");
    const bashResults = results.filter((e) => e.data.name === "bash");
    assert.equal(bashResults.length, 2);
    assert.equal(bashResults[0]?.data.ok, false, "first bash is nudged");
    assert.match(String(bashResults[0]?.data.output), /todo guard/);
    assert.equal(bashResults[1]?.data.ok, true, "bash runs once a todo exists");
    const readResult = results.find((e) => e.data.name === "read");
    assert.equal(readResult?.data.ok, true, "read is never blocked");
    const addResult = results.find((e) => e.data.name === "todo_add");
    assert.equal(addResult?.data.ok, true, "todo_add always runs");
    assert.deepEqual(seen, ["read", "bash"]);
  });
});
