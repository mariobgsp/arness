import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  addItem,
  clearItems,
  deleteItem,
  parseStatus,
  renderList,
  restoreTodo,
  startTodoCapability,
  updateItem,
  type TodoState,
} from "../src/capabilities/todo.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { openSession, type Session } from "../src/core/session.ts";

const tmpDirs: string[] = [];
after(async () => {
  for (const dir of tmpDirs) await rm(dir, { recursive: true, force: true });
});

async function scratchSession(): Promise<Session> {
  const dir = await mkdtemp(join(tmpdir(), "arness-todo-"));
  tmpDirs.push(dir);
  return openSession({ dir, cwd: "/tmp/work" });
}

/** addItem always succeeds for these; the cast keeps the tests readable. */
function seed(subjects: string[]): TodoState {
  let state: TodoState = { items: [], nextId: 1 };
  for (const subject of subjects) {
    const res = addItem(state, { subject });
    assert.equal(res.error, undefined);
    state = res.state;
  }
  return state;
}

describe("todo state machine", () => {
  it("numbers items from 1 and renders progress", () => {
    const state = seed(["recon", "plan"]);
    assert.deepEqual(
      state.items.map((i) => i.id),
      [1, 2],
    );
    const text = renderList(state);
    assert.match(text, /^todo 0\/2 completed/);
    assert.match(text, /\[ \] 1\. recon/);
    assert.match(text, /next: 1\. recon/);
  });

  it("rejects an empty subject rather than creating a blank row", () => {
    const res = addItem({ items: [], nextId: 1 }, { subject: "   " });
    assert.match(res.error ?? "", /subject is required/);
    assert.equal(res.state.items.length, 0);
  });

  it("refuses a blockedBy id that does not exist", () => {
    const res = addItem(seed(["a"]), { subject: "b", blockedBy: [99] });
    assert.match(res.error ?? "", /not an existing id/);
  });

  it("keeps exactly one item in progress, parking the previous one", () => {
    let state = seed(["a", "b"]);
    state = updateItem(state, { id: 1, status: "in_progress" }).state;
    const res = updateItem(state, { id: 2, status: "in_progress" });
    state = res.state;
    assert.equal(state.items[0]?.status, "pending", "first is parked");
    assert.equal(state.items[1]?.status, "in_progress");
    assert.match(res.note ?? "", /parked 1/);
    // The list itself must show the change, not just the note.
    assert.match(renderList(state), /\[~\] 2\. b/);
  });

  it("refuses to start or complete a blocked task and says which id blocks it", () => {
    let state = seed(["a", "b"]);
    state = updateItem(state, { id: 2, addBlockedBy: [1] }).state;
    const start = updateItem(state, { id: 2, status: "in_progress" });
    assert.match(start.error ?? "", /cannot start 2: blocked by 1/);
    const done = updateItem(state, { id: 2, status: "completed" });
    assert.match(done.error ?? "", /cannot complete 2: blocked by 1/);
    // Completing the blocker unblocks the dependent.
    state = updateItem(state, { id: 1, status: "completed" }).state;
    assert.equal(
      updateItem(state, { id: 2, status: "in_progress" }).error,
      undefined,
    );
  });

  it("rejects self-blocking, unknown ids, and unknown statuses", () => {
    const state = seed(["a"]);
    assert.match(
      updateItem(state, { id: 1, addBlockedBy: [1] }).error ?? "",
      /cannot block itself/,
    );
    assert.match(updateItem(state, { id: 7 }).error ?? "", /no todo with id 7/);
    assert.match(
      updateItem(state, { id: 1, status: "done" }).error ?? "",
      /status must be one of/,
    );
  });

  it("tombstones rather than erases, and hides tombstones by default", () => {
    let state = seed(["a", "b"]);
    state = deleteItem(state, { id: 1 }).state;
    assert.equal(state.items.length, 2, "row survives");
    assert.equal(state.items[0]?.status, "deleted");
    assert.doesNotMatch(renderList(state), /1\. a/);
    assert.match(renderList(state, { includeDeleted: true }), /\[-\] 1\. a/);
  });

  it("clear tombstones every row without losing the count", () => {
    const res = clearItems(seed(["a", "b"]));
    assert.equal(res.state.items.length, 2);
    assert.ok(res.state.items.every((i) => i.status === "deleted"));
  });

  it("parses only real statuses", () => {
    assert.equal(parseStatus("in_progress"), "in_progress");
    assert.equal(parseStatus("deleted"), "deleted");
    assert.equal(parseStatus("IN_PROGRESS"), null);
    assert.equal(parseStatus(3), null);
  });

  it("carries a metadata bag: add sets it, update extends it, restore keeps it", () => {
    let state = addItem({ items: [], nextId: 1 }, {
      subject: "a",
      metadata: { pr: 7 },
    }).state;
    assert.deepEqual(state.items[0]?.metadata, { pr: 7 });
    state = updateItem(state, { id: 1, metadata: { branch: "main" } }).state;
    assert.deepEqual(state.items[0]?.metadata, { pr: 7, branch: "main" });
    const restored = restoreTodo([
      { kind: "note", data: { kind: "todo", snapshot: state } },
    ]);
    assert.deepEqual(restored.items[0]?.metadata, { pr: 7, branch: "main" });
  });
});

describe("todo restore", () => {
  it("returns an empty list when the branch has no snapshot", () => {
    assert.deepEqual(restoreTodo([]), { items: [], nextId: 1 });
  });

  it("takes the newest snapshot and ignores unrelated notes", () => {
    const events = [
      {
        kind: "note",
        data: {
          kind: "todo",
          snapshot: {
            items: [{ id: 1, subject: "old", status: "pending" }],
            nextId: 2,
          },
        },
      },
      { kind: "note", data: { kind: "other", snapshot: { items: [] } } },
      { kind: "user_message", data: { text: "hi" } },
      {
        kind: "note",
        data: {
          kind: "todo",
          snapshot: {
            items: [{ id: 1, subject: "new", status: "completed" }],
            nextId: 2,
          },
        },
      },
    ];
    const state = restoreTodo(events);
    assert.equal(state.items[0]?.subject, "new");
    assert.equal(state.items[0]?.status, "completed");
  });

  it("survives a torn or foreign snapshot instead of throwing", () => {
    const events = [
      { kind: "note", data: { kind: "todo", snapshot: "not an object" } },
      {
        kind: "note",
        data: { kind: "todo", snapshot: { items: [null, 3, { id: 4 }] } },
      },
    ];
    const state = restoreTodo(events);
    assert.equal(state.items.length, 1);
    assert.equal(state.items[0]?.id, 4);
    assert.equal(state.items[0]?.status, "pending");
    assert.equal(state.items[0]?.blockedBy.length, 0);
  });
});

describe("todo capability over a real session", () => {
  it("registers the five tools as capability-source and drops them on stop", async () => {
    const session = await scratchSession();
    const registry = new ToolRegistry();
    const manager = startTodoCapability(session, registry);
    const names = registry
      .specs()
      .map((t) => t.name)
      .sort();
    assert.deepEqual(names, [
      "todo_add",
      "todo_clear",
      "todo_delete",
      "todo_get",
      "todo_list",
      "todo_update",
    ]);
    // source lives on Tool, not on the spec projection the model sees.
    assert.ok(registry.list().every((t) => t.source === "capability"));
    manager.stop();
    assert.equal(registry.specs().length, 0);
  });

  it("persists a snapshot event and restores it in a fresh capability", async () => {
    const session = await scratchSession();
    const registry = new ToolRegistry();
    const manager = startTodoCapability(session, registry);
    await registry
      .get("todo_add")
      ?.run({ subject: "port skills" }, { cwd: "/tmp" });
    await registry
      .get("todo_add")
      ?.run({ subject: "build memory" }, { cwd: "/tmp" });
    await registry
      .get("todo_update")
      ?.run(
        { id: 1, status: "in_progress", activeForm: "porting skills" },
        { cwd: "/tmp" },
      );
    manager.stop();

    // A second capability over the same session sees the same list: that is the
    // whole point of persisting in the event log rather than in memory.
    const reopened = new ToolRegistry();
    startTodoCapability(session, reopened);
    const listed = await reopened.get("todo_list")?.run({}, { cwd: "/tmp" });
    assert.equal(listed?.ok, true);
    assert.match(listed?.output ?? "", /todo 0\/2 completed/);
    assert.match(
      listed?.output ?? "",
      /\[~\] 1\. port skills \(doing: porting skills\)/,
    );
    assert.match(listed?.output ?? "", /next: 2\. build memory/);
  });

  it("reports a refusal as an unsuccessful outcome, not a throw", async () => {
    const session = await scratchSession();
    const registry = new ToolRegistry();
    startTodoCapability(session, registry);
    await registry.get("todo_add")?.run({ subject: "a" }, { cwd: "/tmp" });
    const bad = await registry
      .get("todo_update")
      ?.run(
        {
          id: 1,
          status: "completed",
          addBlockedBy: undefined,
          removeBlockedBy: undefined,
        },
        { cwd: "/tmp" },
      );
    assert.equal(bad?.ok, true, "a valid transition still succeeds");
    const refused = await registry
      .get("todo_update")
      ?.run({ id: 42, status: "completed" }, { cwd: "/tmp" });
    assert.equal(refused?.ok, false);
    assert.match(refused?.output ?? "", /todo failed: no todo with id 42/);
  });

  it("todo_get returns one item with its metadata, and refuses an unknown id", async () => {
    const session = await scratchSession();
    const registry = new ToolRegistry();
    startTodoCapability(session, registry);
    await registry
      .get("todo_add")
      ?.run({ subject: "a", metadata: { pr: 7 } }, { cwd: "/tmp" });
    const got = await registry.get("todo_get")?.run({ id: 1 }, { cwd: "/tmp" });
    assert.equal(got?.ok, true);
    assert.match(got?.output ?? "", /"pr": 7/);
    const missing = await registry
      .get("todo_get")
      ?.run({ id: 9 }, { cwd: "/tmp" });
    assert.equal(missing?.ok, false);
    assert.match(missing?.output ?? "", /no todo with id 9/);
  });
});
