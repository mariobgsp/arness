import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materialize } from "../src/core/context.ts";
import { openSession } from "../src/core/session.ts";
import type { Session } from "../src/core/session.ts";

async function fixture(): Promise<Session> {
  const dir = await mkdtemp(join(tmpdir(), "arness-context-"));
  const session = await openSession({ dir, cwd: "/work" });
  await session.appendEvent("user_message", { text: "list the files" });
  await session.appendEvent("assistant_message", {
    text: "",
    reasoning: "I should call ls",
  });
  await session.appendEvent("tool_call", {
    callId: "c1",
    name: "ls",
    args: { path: "." },
  });
  await session.appendEvent("tool_result", {
    callId: "c1",
    name: "ls",
    ok: true,
    output: "src\ntest",
  });
  await session.appendEvent("usage", { input: 10, output: 5 });
  await session.appendEvent("assistant_message", { text: "src and test." });
  return session;
}

test("fixture log materializes to the expected Msg[]", async () => {
  const session = await fixture();
  assert.deepEqual(materialize(session), [
    { role: "user", content: "list the files" },
    {
      role: "assistant",
      content: "",
      reasoning: "I should call ls",
      toolCalls: [{ id: "c1", name: "ls", args: '{"path":"."}' }],
    },
    { role: "tool", content: "src\ntest", toolCallId: "c1", name: "ls" },
    { role: "assistant", content: "src and test." },
  ]);
});

test("usage and control events never become messages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arness-context-"));
  const session = await openSession({ dir, cwd: "/work" });
  await session.appendEvent("user_message", { text: "one" });
  await session.appendEvent("note", { text: "remember this" });
  await session.appendEvent("error", { message: "nope" });
  await session.appendEvent("usage", { input: 1 });
  await session.forkBranch();
  assert.deepEqual(materialize(session), [{ role: "user", content: "one" }]);
});

test("a tool_call with no preceding assistant still becomes a valid assistant turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arness-context-"));
  const session = await openSession({ dir, cwd: "/work" });
  await session.appendEvent("tool_call", {
    callId: "c9",
    name: "read",
    args: '{"path":"a"}',
  });
  assert.deepEqual(materialize(session), [
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c9", name: "read", args: '{"path":"a"}' }],
    },
  ]);
});

test("fork prefix equality: messages up to the fork point are deep-equal", async () => {
  const session = await fixture();
  const events = session.eventsOf();
  const forkAt = events[2];
  assert.ok(forkAt);
  const branch = await session.forkBranch(forkAt.id);

  const parent = materialize(session, "main");
  const forked = materialize(session, branch.id);
  assert.equal(forked.length, 2); // user + the assistant turn carrying the tool_call
  assert.deepEqual(forked, parent.slice(0, 2));

  // appending on the fork extends it and leaves the parent byte-identical
  await session.appendEvent("user_message", { text: "now edit it" });
  assert.deepEqual(
    materialize(session, branch.id).slice(0, 2),
    parent.slice(0, 2),
  );
  assert.equal(materialize(session, branch.id).length, 3);
  assert.deepEqual(parent, materialize(session, "main"));
});

test("a fork of a fork keeps the grandparent's prefix, and neither branch drifts", async () => {
  const session = await fixture();
  const main = materialize(session, "main");
  const events = session.eventsOf();
  const forkAt = events[2];
  assert.ok(forkAt);
  const b = await session.forkBranch(forkAt.id);
  const atFork = materialize(session, b.id);
  assert.deepEqual(atFork, main.slice(0, 2));

  // a fork point on the fork itself: the parent chain is now two deep
  const onB = await session.appendEvent("user_message", { text: "on b" });
  const bMsgs = materialize(session, b.id);
  assert.deepEqual(bMsgs, [...atFork, { role: "user", content: "on b" }]);
  const c = await session.forkBranch(onB.id);
  const cMsgs = materialize(session, c.id);
  assert.deepEqual(cMsgs, bMsgs, "c inherits b's chain at the fork point");

  await session.appendEvent("user_message", { text: "on c" });
  assert.deepEqual(
    materialize(session, c.id).slice(0, cMsgs.length),
    cMsgs,
    "the grandchild's prefix is stable as it grows",
  );
  assert.deepEqual(materialize(session, b.id), bMsgs);
  assert.deepEqual(
    materialize(session, "main"),
    main,
    "and no fork mutation reached main",
  );
});

// (the old "materialize is deterministic" test compared two calls of a pure
// function inside the same millisecond: nothing could make it fail)
