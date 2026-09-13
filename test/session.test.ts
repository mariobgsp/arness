import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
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

test("a complete event missing only its newline is kept, not discarded", async () => {
  // Regression: the torn-tail repair treated any newline-less tail as garbage,
  // so a crash one byte short of the newline silently dropped a committed event.
  const { session, events } = await fiveEvents();
  const complete = JSON.stringify({
    id: "03a4cafe1234",
    sessionId: session.id,
    branchId: ROOT_BRANCH,
    ts: "2026-01-01T00:00:00.000Z",
    seq: 6,
    kind: "note",
    data: { text: "committed, newline lost" },
  });
  await appendFile(session.path, complete); // no trailing newline

  const reopened = await openSession({ path: session.path, cwd: "/work" });
  assert.equal(
    reopened.events.length,
    6,
    "a complete newline-less event is an event, not a tear",
  );
  assert.equal(reopened.events.at(-1)?.data.text, "committed, newline lost");
  assert.deepEqual(
    reopened.events.slice(0, 5).map((e) => e.id),
    events.map((e) => e.id),
  );

  // and the file is left in a state where the next append cannot fuse onto it
  const appended = await reopened.appendEvent("user_message", {
    text: "after",
  });
  assert.equal(appended.seq, 7);
  const lines = (await readFile(session.path, "utf8")).trim().split("\n");
  assert.equal(lines.length, 7);
  for (const line of lines) JSON.parse(line);
});

test("a tear on a LIVE session cannot fuse the next append", async () => {
  // Opening repairs a torn tail, but a tear can appear afterwards (another
  // writer, another process). The append path must not fuse onto it.
  const { session } = await fiveEvents();
  await appendFile(session.path, '{"id":"beef0001","seq":9,"kind":"no');

  const appended = await session.appendEvent("user_message", {
    text: "after live tear",
  });
  assert.equal(typeof appended.seq, "number");

  const lines = (await readFile(session.path, "utf8")).trim().split("\n");
  for (const line of lines) JSON.parse(line); // every line is valid JSON
  const last = JSON.parse(lines.at(-1) ?? "{}") as {
    kind?: string;
    data?: { text?: string };
  };
  assert.equal(
    last.kind,
    "user_message",
    "the append is the last readable line",
  );
  assert.equal(last.data?.text, "after live tear");
});

test("a second tear does not erase the first salvage", async () => {
  const { session } = await fiveEvents();
  await appendFile(session.path, '{"id":"aaaa0001","seq":6,"kind":"no');
  await openSession({ path: session.path, cwd: "/work" });
  await appendFile(session.path, '{"id":"aaaa0002","seq":7,"kind":"no');
  await openSession({ path: session.path, cwd: "/work" });

  const bak = await readFile(`${session.path}.bak`, "utf8");
  assert.equal(
    bak,
    '{"id":"aaaa0001","seq":6,"kind":"no\n{"id":"aaaa0002","seq":7,"kind":"no\n',
    "each tear is salvaged exactly once, in order, one per line",
  );
});

test("repair is idempotent and never extends the file past EOF", async () => {
  // Covers the byte-accurate cut. With a string-derived offset this fragment is
  // mis-measured (invalid UTF-8 re-encodes longer), so the cut overshoots and a
  // past-EOF `truncate` NUL-extends the file. Mutation-tested: reverting the byte
  // cut left this suite green before this test existed.
  const { session } = await fiveEvents();
  const fragment = Buffer.concat([
    Buffer.from("é😀"),
    Buffer.from([0xff, 0xfe, 0x7b]), // invalid UTF-8, then an unbalanced brace
  ]);
  await appendFile(session.path, fragment);
  const before = (await stat(session.path)).size;

  await openSession({ path: session.path, cwd: "/work" });
  const afterFirst = (await stat(session.path)).size;
  await openSession({ path: session.path, cwd: "/work" });
  const afterSecond = (await stat(session.path)).size;

  assert.ok(afterFirst < before, "the torn fragment was removed");
  assert.equal(afterSecond, afterFirst, "a second repair changes nothing");
  const raw = await readFile(session.path);
  assert.equal(raw.includes(0x00), false, "the file was never NUL-extended");
  assert.equal(raw[raw.length - 1], 0x0a, "it ends on a line boundary");
});

test("a newline-less line that parses but is NOT an event is salvaged, not kept", async () => {
  // Covers delegating to the reader's own isEvent. A weaker local predicate (id +
  // kind only) would keep this line and append a newline, leaving a line on disk
  // that looks committed and that readEvents then silently skips, forever.
  const { session } = await fiveEvents();
  await appendFile(session.path, '{"id":"x","kind":"note"}');

  const reopened = await openSession({ path: session.path, cwd: "/work" });
  assert.equal(reopened.events.length, 5, "it is not an event");
  const raw = await readFile(session.path, "utf8");
  assert.equal(
    raw.includes('"id":"x"'),
    false,
    "and it is not left in the log",
  );
});

test("a torn final line moves to a .bak before the next append", async () => {
  const { session, events } = await fiveEvents();
  // a crash mid-append: a partial line with no trailing newline
  const torn = '{"id":"03a4deadbeef","seq":6,"kind":"assist';
  await appendFile(session.path, torn);

  const reopened = await openSession({ path: session.path, cwd: "/work" });
  assert.equal(reopened.events.length, 5, "a torn tail is not an event");
  const appended = await reopened.appendEvent("user_message", {
    text: "after the tear",
  });
  assert.equal(appended.seq, 6);

  // the append is readable back, and every line on disk parses
  const raw = await readFile(session.path, "utf8");
  const lines = raw.trim().split("\n");
  assert.equal(lines.length, 6);
  for (const line of lines) JSON.parse(line);

  const again = await openSession({ path: session.path, cwd: "/work" });
  assert.equal(again.events.length, 6);
  assert.equal(again.events.at(-1)?.data.text, "after the tear");
  assert.deepEqual(
    again.events.slice(0, 5).map((e) => e.id),
    events.map((e) => e.id),
    "the pre-existing events survive",
  );

  // the torn bytes are recoverable, and they are not in the log
  const bak = await readFile(`${session.path}.bak`, "utf8");
  assert.equal(bak.includes(torn), true, "the torn bytes are salvaged");
  assert.equal(raw.includes("03a4deadbeef"), false);
});

test("a rejected append does not poison the queue", async () => {
  const dir = await tempDir();
  const path = join(dir, "log.jsonl");
  const session = await openSession({ path, cwd: "/work" });
  await mkdir(path); // appendFile onto a directory fails
  await assert.rejects(
    () => session.appendEvent("user_message", { text: "nominal" }),
    /EISDIR|directory/i,
  );
  assert.equal(session.events.length, 0);

  await rm(path, { recursive: true });
  const ok = await session.appendEvent("user_message", {
    text: "after the failure",
  });
  assert.equal(ok.seq, 1);
  const reopened = await openSession({ path, cwd: "/work" });
  assert.deepEqual(
    reopened.events.map((e) => e.data.text),
    ["after the failure"],
  );
});

test("a fork point that is not an ancestor is refused, not silently wrong", async () => {
  const { session, events } = await fiveEvents();
  const third = events[2];
  const fifth = events[4];
  assert.ok(third && fifth);
  const branch = await session.forkBranch(third.id);
  await session.appendEvent("user_message", { text: "on the fork" });

  // event 5 lives on main, so it is not in this branch's chain
  await assert.rejects(() => session.forkBranch(fifth.id), /is not on branch/);

  // a hand-edited log can still contain one: it must fail loudly, never
  // truncate the parent chain into a silently wrong prefix
  await appendFile(
    session.path,
    `${JSON.stringify({
      id: "bad0001",
      seq: 99,
      ts: "2030-01-01T00:00:00.000Z",
      kind: "fork",
      branch: branch.id,
      data: {
        branchId: "bBAD",
        parentBranchId: branch.id,
        atEventId: fifth.id,
      },
    })}\n`,
  );
  const reopened = await openSession({ path: session.path, cwd: "/work" });
  assert.throws(() => reopened.eventsOf("bBAD"), /is not on parent branch/);
});

test("a fork of a fork shares its parent chain's prefix", async () => {
  const { session, events } = await fiveEvents();
  const third = events[2];
  assert.ok(third);
  const b = await session.forkBranch(third.id);
  const onB = await session.appendEvent("user_message", { text: "on b" });
  const c = await session.forkBranch(onB.id);
  const onC = await session.appendEvent("user_message", { text: "on c" });

  const chainB = session.eventsOf(b.id);
  const chainC = session.eventsOf(c.id);
  assert.deepEqual(chainC, [...chainB, onC]);
  assert.deepEqual(
    chainC.slice(0, 3).map((e) => e.id),
    events.slice(0, 3).map((e) => e.id),
    "the grandparent's prefix survives two forks",
  );
  assert.deepEqual(
    session.eventsOf(ROOT_BRANCH).map((e) => e.id),
    events.map((e) => e.id),
    "and neither fork touched main",
  );
});

test("readTail returns the last n events in order", async () => {
  const { session, events } = await fiveEvents();
  const tail = await readTail(session.path, 2);
  assert.deepEqual(
    tail.map((e) => e.id),
    [events[3]?.id, events[4]?.id],
  );
});
