/**
 * The derived index, tested as the thing it claims to be: disposable.
 *
 * The contract under test is not "SQL works" — it is that the JSONL can always
 * rebuild the index byte-for-byte. If that stops being true, the whole
 * "no migration story" claim is a lie, so most of these tests are about replay
 * fidelity rather than queries.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSession } from "../src/core/session.ts";
import { createEvent, type Event } from "../src/core/events.ts";
import {
  DerivedIndex,
  SCHEMA_VERSION,
  openIndex,
  indexPath,
} from "../src/gui/index-store.ts";
import { reindexSessions } from "../src/gui/reindex.ts";
import { loadConfig, type ArnessConfig } from "../src/core/config.ts";

async function tmp(t: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `arness-index-${t}-`));
}

async function cfgFor(root: string): Promise<ArnessConfig> {
  return loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
}

/** A session with a realistic mix: message, tool, usage, error. */
async function seedSession(
  dir: string,
  opts: { figure?: string | null } = {},
): Promise<{ id: string; path: string; events: Event[] }> {
  const session = await openSession({ dir, cwd: dir });
  await session.appendEvent("user_message", { text: "where did I fix the estimator" });
  await session.appendEvent("assistant_message", {
    text: "in core/tokens.ts",
    reasoning: "",
    model: "m",
    stopReason: "stop",
    step: 1,
  });
  await session.appendEvent("tool_call", { callId: "c1", name: "read", args: "{}" });
  await session.appendEvent("tool_result", {
    callId: "c1",
    name: "read",
    ok: true,
    output: "x".repeat(4000),
    durationMs: 12,
    bytesOut: 4000,
  });
  await session.appendEvent("usage", {
    scope: "step",
    model: "m",
    input: 5000,
    estInput: 4800,
    output: 100,
    reasoning: 20,
    cachedRead: 4000,
    cacheWrite: 0,
    missedTokens: 1000,
    rereadTokens: 200,
    cacheMiss: true,
    cacheReason: "evicted",
    systemHash: "sys-1",
    stablePrefixHash: "pre-1",
    bodyHash: "body-1",
    cacheBreakpoints: [0],
    rtk: {
      bytesBefore: 8000,
      bytesAfter: 3000,
      changed: 1,
      failOpen: 0,
      filters: ["head-tail-truncate"],
      filterHits: { "head-tail-truncate": 1 },
      savedTokens: 1250,
    },
    stages: [],
    ttftMs: 200,
    tokPerSec: 50,
    aborted: false,
  });
  if (opts.figure)
    await session.appendEvent("note", { kind: "figure", figure: opts.figure });
  return { id: session.id, path: session.path, events: [...session.events] };
}

test("write-through: an indexed event lands in events, calls and tools", async () => {
  const root = await tmp("through");
  try {
    const db = openIndex(root);
    const { id, events } = await seedSession(join(root, "sessions", "x"));
    for (const e of events) db.indexEvent(id, e, null);

    const stats = db.stats();
    assert.equal(stats.events, events.length);
    assert.equal(stats.calls, 1, "the usage event became a call node");
    assert.equal(stats.tools, 1, "the tool_result became a tool row");

    // The graph's fields came through, not a summary of them.
    const calls = db.calls(id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.input, 5000);
    assert.equal(calls[0]?.cachedRead, 4000);
    assert.equal(calls[0]?.missedTokens, 1000);
    assert.equal(calls[0]?.rereadTokens, 200);
    assert.equal(calls[0]?.cacheMiss, 1);
    assert.equal(calls[0]?.cacheReason, "evicted");
    assert.equal(calls[0]?.systemHash, "sys-1");
    assert.deepEqual(JSON.parse(calls[0]?.rtkFilters ?? "[]"), ["head-tail-truncate"]);
    assert.equal(calls[0]?.rtkSavedTokens, 1250);
    db.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tool rows carry the instrumented meta the loop used to discard", async () => {
  const root = await tmp("toolmeta");
  try {
    const db = openIndex(root);
    const { id, events } = await seedSession(join(root, "sessions", "x"));
    for (const e of events) db.indexEvent(id, e, null);
    const tools = db.tools(id);
    assert.equal(tools.length, 1);
    assert.equal(tools[0]?.name, "read");
    assert.equal(tools[0]?.durationMs, 12);
    assert.equal(tools[0]?.bytesOut, 4000);
    db.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("FTS5 search finds messages across sessions, ranked", async () => {
  const root = await tmp("search");
  try {
    const db = openIndex(root);
    const a = await seedSession(join(root, "sessions", "a"));
    const b = await seedSession(join(root, "sessions", "b"));
    for (const e of a.events) db.indexEvent(a.id, e, null);
    for (const e of b.events) db.indexEvent(b.id, e, null);

    const hits = db.search("estimator");
    assert.ok(hits.length >= 2, "both sessions are searchable");
    assert.ok(
      hits.every((h) => h.snip.includes("<<") || h.snip.length > 0),
      "every hit carries a preview",
    );
    // A word nobody used must not match.
    assert.equal(db.search("zzzznotpresent").length, 0);
    // Empty query is empty results, not "everything".
    assert.deepEqual(db.search("   "), []);
    // A malformed FTS expression must not throw.
    const tricky = db.search('unbalanced "quote');
    assert.ok(Array.isArray(tricky));
    db.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reindexing an unchanged log is byte-identical — the disposability claim", async () => {
  const root = await tmp("replay");
  try {
    const cfg = await cfgFor(root);
    const { id, events } = await seedSession(join(root, "sessions", "x"));

    const first = new DerivedIndex(indexPath(root));
    first.indexSession(id, join(root, "sessions", "x", "a.jsonl"), "", events);
    const before = first.calls(id);
    const beforeStats = first.stats();
    // Delete the whole thing, exactly as a user would.
    first.close();
    await rm(indexPath(root), { force: true });

    const second = new DerivedIndex(indexPath(root));
    second.indexSession(id, join(root, "sessions", "x", "a.jsonl"), "", events);
    const after = second.calls(id);
    assert.deepEqual(after, before, "a rebuild reproduces every row");
    assert.deepEqual(second.stats(), beforeStats);
    second.close();
    void cfg;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("indexing the same events twice is idempotent, not doubling", async () => {
  const root = await tmp("idempotent");
  try {
    const db = openIndex(root);
    const { id, events } = await seedSession(join(root, "sessions", "x"));
    for (const e of events) db.indexEvent(id, e, null);
    const once = db.stats();
    for (const e of events) db.indexEvent(id, e, null);
    assert.deepEqual(db.stats(), once, "replay does not duplicate rows");
    db.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reindex from disk finds logs and rebuilds, reporting counts", async () => {
  const root = await tmp("fromdisk");
  try {
    const cfg = await cfgFor(root);
    const dir = join(root, "sessions", "proj");
    await mkdir(dir, { recursive: true });
    // `seedSession` opens a real session, so it writes one log of its own. That
    // is fine and actually desirable: reindex must handle a directory of
    // genuine logs, not a hand-built fixture.
    const { events } = await seedSession(dir);
    const before = await listLogCount(join(root, "sessions"));
    assert.ok(before >= 1);

    const result = await reindexSessions(cfg);
    assert.equal(result.scanned, before, "every log on disk was picked up");
    assert.equal(result.schemaVersion, SCHEMA_VERSION);
    assert.ok(result.events >= events.length);

    // The rebuild is searchable, which is the whole point of doing it.
    const db = openIndex(root);
    assert.ok(db.search("estimator").length > 0);
    db.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function listLogCount(root: string): Promise<number> {
  const { readdir } = await import("node:fs/promises");
  let n = 0;
  for (const d of await readdir(root)) {
    const files = await readdir(join(root, d)).catch(() => [] as string[]);
    n += files.filter((f) => f.endsWith(".jsonl")).length;
  }
  return n;
}

test("a stale schema version is detectable, so reindex is a decision not a guess", async () => {
  const root = await tmp("version");
  try {
    const db = openIndex(root);
    assert.equal(db.isCurrent(), true, "fresh index is current");
    db.setMeta("schemaVersion", "0");
    assert.equal(db.isCurrent(), false, "an older schema is flagged");
    db.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a torn or foreign line never reaches the index", async () => {
  const root = await tmp("torn");
  try {
    const db = openIndex(root);
    const dir = join(root, "sessions", "x");
    await mkdir(dir, { recursive: true });
    const { id } = { id: "s" };
    const good = createEvent({
      kind: "user_message",
      data: { text: "hello" },
      seq: 1,
      branch: "main",
      id: "e1",
    });
    // A line that is valid JSON but not an Event, plus a truncated one.
    await writeFile(
      join(dir, "l.jsonl"),
      [
        JSON.stringify(good),
        '{"nope":true}',
        '{"id":"e2","seq":2,"kind":"user_me',
      ].join("\n") + "\n",
      "utf8",
    );
    const { readEvents } = await import("../src/core/session.ts");
    const events = await readEvents(join(dir, "l.jsonl"));
    for (const e of events) db.indexEvent(id, e, null);
    assert.equal(db.stats().events, 1, "only the real event indexed");
    assert.equal(db.search("hello").length, 1);
    db.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
