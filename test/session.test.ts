import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSession, readTail, ROOT_BRANCH } from "../src/core/session.ts";
import type { Event } from "../src/core/events.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "arness-session-"));
}

const FIVE: Array<[string, Record<string, unknown>]> = [
  ["user_message", { text: "hello" }],
  ["assistant_message", { text: "hi" }],
  ["tool_call", { callId: "c1", name: "ls", args: {} }],
  ["tool_result", { callId: "c1", name: "ls", ok: true, output: "src" }],
  ["usage", { input: 3, output: 4 }],
];

async function fiveEvents() {
  const dir = await tempDir();
  const session = await openSession({ dir, cwd: "/work" });
  const events: Event[] = [];
  for (const [kind, data] of FIVE)
    events.push(await session.appendEvent(kind, data));
  return { dir, session, events };
}

test("five appends survive a reopen and replay equal", async () => {
  const { session, events } = await fiveEvents();
  assert.equal(session.events.length, 5);
  assert.deepEqual(
    events.map((e) => e.seq),
    [1, 2, 3, 4, 5],
  );
  assert.equal(session.events[0]?.data.text, "hello");

  const reopened = await openSession({ path: session.path, cwd: "/work" });
  assert.deepEqual(reopened.events, session.events);
  assert.deepEqual(reopened.branches, session.branches);
  assert.equal(reopened.currentBranchId, ROOT_BRANCH);
  assert.deepEqual(reopened.eventsOf(), session.eventsOf());
});

test("the file is JSONL, one event per line, append-only", async () => {
  const { session } = await fiveEvents();
  const lines = (await readFile(session.path, "utf8")).trim().split("\n");
  assert.equal(lines.length, 5);
  assert.equal(JSON.parse(lines[0] ?? "{}").kind, "user_message");
});

test("forkBranch(at=event3): head is event3, the parent is untouched, prefixes match", async () => {
  const { session, events } = await fiveEvents();
  const third = events[2];
  assert.ok(third);
  const branch = await session.forkBranch(third.id);

  assert.equal(branch.headEventId, third.id);
  assert.equal(branch.forkedAtEventId, third.id);
  assert.equal(branch.parentBranchId, ROOT_BRANCH);
  const parent = session.branch(ROOT_BRANCH);
  assert.equal(parent.headEventId, events[4]?.id);
  assert.equal(session.currentBranchId, branch.id);
  assert.equal(session.eventsOf(branch.id).length, 3);
  assert.deepEqual(
    session.eventsOf(branch.id),
    session.eventsOf(ROOT_BRANCH).slice(0, 3),
  );

  // continuing on the fork does not touch the parent
  const after = await session.appendEvent("user_message", {
    text: "on the fork",
  });
  assert.equal(session.branch(branch.id).headEventId, after.id);
  assert.equal(session.branch(ROOT_BRANCH).headEventId, events[4]?.id);

  // both replays from disk agree, and share an identical prefix
  const reopened = await openSession({ path: session.path, cwd: "/work" });
  const a = reopened.eventsOf(reopened.currentBranchId);
  const b = reopened.eventsOf(ROOT_BRANCH);
  assert.deepEqual(reopened.branches, session.branches);
  assert.deepEqual(a.slice(0, 3), b.slice(0, 3));
  assert.deepEqual(
    a.map((e) => e.id),
    session.eventsOf(branch.id).map((e) => e.id),
  );
});

test("switchBranch moves the head pointer without copying events", async () => {
  const { session, events } = await fiveEvents();
  const third = events[2];
  assert.ok(third);
  const fork = await session.forkBranch(third.id);
  await session.switchBranch(ROOT_BRANCH);
  assert.equal(session.currentBranchId, ROOT_BRANCH);
  assert.equal(session.eventsOf(ROOT_BRANCH).length, 5);
  assert.equal(session.branch(ROOT_BRANCH).headEventId, events[4]?.id);
  assert.equal(session.branch(fork.id).headEventId, third.id);

  const reopened = await openSession({ path: session.path, cwd: "/work" });
  assert.equal(reopened.currentBranchId, ROOT_BRANCH);
  assert.equal(reopened.branches.size, 2);
});

test("an unknown kind is tolerated on read and still advances the head", async () => {
  const { session } = await fiveEvents();
  await appendFile(
    session.path,
    `${JSON.stringify({
      id: "deadbeef0001",
      seq: 6,
      ts: "2030-01-01T00:00:00.000Z",
      kind: "invented_by_a_future_version",
      branch: ROOT_BRANCH,
      data: { mystery: true, nested: { ok: 1 } },
    })}\n`,
  );
  const reopened = await openSession({ path: session.path, cwd: "/work" });
  assert.equal(reopened.events.length, 6);
  assert.equal(reopened.events[5]?.kind, "invented_by_a_future_version");
  assert.equal(reopened.events[5]?.data.mystery, true);
  assert.equal(reopened.branch(ROOT_BRANCH).headEventId, "deadbeef0001");
});

test("a malformed line is skipped, not fatal", async () => {
  const { session } = await fiveEvents();
  await appendFile(session.path, "{not json at all\n");
  const reopened = await openSession({ path: session.path, cwd: "/work" });
  assert.equal(reopened.events.length, 5);
});

test("readTail returns the last n events in order", async () => {
  const { session, events } = await fiveEvents();
  const tail = await readTail(session.path, 2);
  assert.deepEqual(
    tail.map((e) => e.id),
    [events[3]?.id, events[4]?.id],
  );
});
