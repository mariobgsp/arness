/**
 * Auto-learn review branch: the fork, the fact filter, the caps, the skip rules,
 * fail-open, and the ledger row.
 *
 * Two properties are load-bearing and every test here is written to keep them
 * visible: the review never writes to the working branch, and the default
 * configuration never forks and never spends a token. Both stores are temp dirs
 * — the real ~/.local/state/arness paths are never touched.
 *
 * Fixture provider only: no test here reaches the network.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadConfig,
  type ArnessConfig,
  type ReviewConfig,
} from "../src/core/config.ts";
import {
  helpText,
  parseSlash,
  runLocal,
  SLASH_COMMANDS,
  type ParsedSlash,
} from "../src/core/commands.ts";
import { openSession, type Session } from "../src/core/session.ts";
import { optimizeOptions } from "../src/core/loop.ts";
import { buildRequest } from "../src/optimizer/index.ts";
import { ledgerPath, readLedger } from "../src/optimizer/report.ts";
import { ToolRegistry, type ToolContext } from "../src/tools/registry.ts";
import {
  startMemoryCapability,
  type MemoryManager,
} from "../src/capabilities/memory.ts";
import {
  findSecret,
  formatReview,
  REVIEW_PROMPT,
  startReviewCapability,
  type ReviewCaps,
  type ReviewManager,
  type ReviewOutcome,
} from "../src/capabilities/review.ts";
import type {
  Provider,
  ProviderRequest,
  StreamResult,
  WireToolCall,
} from "../src/providers/types.ts";

function result(partial: Partial<StreamResult> = {}): StreamResult {
  return {
    content: "",
    reasoning: "",
    toolCalls: [],
    usage: {
      input: 100,
      output: 20,
      total: 120,
      cachedRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    },
    stopReason: "stop",
    model: "fixture/model",
    firstTokenAt: null,
    firstTokenKind: "text",
    deltas: 0,
    chars: 0,
    terminated: true,
    aborted: false,
    ...partial,
  };
}

interface Fake {
  provider: Provider;
  requests: ProviderRequest[];
}

/** The last step repeats, so the final step must be a tool-call-free answer —
 *  that is what ends the extraction turn. */
function fakeProvider(
  steps: Partial<StreamResult>[],
  opts: { fail?: string; hold?: Promise<void> } = {},
): Fake {
  let n = 0;
  const requests: ProviderRequest[] = [];
  return {
    requests,
    provider: {
      id: "fixture",
      supportsCacheBreakpoints: false,
      async stream(req) {
        requests.push(req);
        if (opts.hold !== undefined) await opts.hold;
        if (opts.fail !== undefined) throw new Error(opts.fail);
        const step = steps[Math.min(n, steps.length - 1)] ?? {};
        n += 1;
        return result(step);
      },
    },
  };
}

function addCall(
  id: string,
  title: string,
  text: string,
  target: "memory" | "user" = "memory",
): WireToolCall {
  return {
    id,
    name: "memory_add",
    args: JSON.stringify({ target, title, text }),
  };
}

function calls(...tools: WireToolCall[]): Partial<StreamResult> {
  return { toolCalls: tools, stopReason: "tool_calls" };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface Fixture {
  root: string;
  session: Session;
  cfg: ArnessConfig;
  registry: ToolRegistry;
  memory: MemoryManager;
  store: string;
  ledger: string;
}

async function fixture(opts: { preStore?: string } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "arness-review-"));
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  const registry = new ToolRegistry();
  const memoryDir = join(root, "memory");
  const store = join(memoryDir, "MEMORY.md");
  if (opts.preStore !== undefined) {
    await mkdir(memoryDir, { recursive: true });
    await writeFile(store, opts.preStore, "utf8");
  }
  const memory = await startMemoryCapability(cfg.memory, registry, {
    session,
    dir: memoryDir,
  });
  return {
    root,
    session,
    cfg,
    registry,
    memory,
    store,
    ledger: ledgerPath(cfg.stateDir),
  };
}

/** Enough events on the working branch to clear the review's own event floor. */
async function seed(session: Session, turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await session.appendEvent("user_message", {
      text: `turn ${i}: do the thing`,
    });
    await session.appendEvent("assistant_message", { text: `done ${i}` });
  }
}

function start(
  f: Fixture,
  fake: Fake,
  opts: { caps?: Partial<ReviewCaps>; reviewCfg?: Partial<ReviewConfig> } = {},
): ReviewManager {
  return startReviewCapability(
    { everyTurns: 0, onSessionEnd: false, ...opts.reviewCfg },
    {
      session: f.session,
      provider: fake.provider,
      registry: f.registry,
      memory: f.memory,
      config: f.cfg,
      systemPrompt: "SYSTEM HEAD",
      ledgerPath: f.ledger,
      ...(opts.caps === undefined ? {} : { caps: opts.caps }),
    },
  );
}

const CTX = (f: Fixture): ToolContext => ({ cwd: f.root });

/** The store file as text, "" when it does not exist yet. */
async function storeText(f: Fixture): Promise<string> {
  return readFile(f.store, "utf8").catch(() => "");
}

function occurrences(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

/* ------------------------------------------------------------------ */
/* the fork                                                            */
/* ------------------------------------------------------------------ */

test("a review forks: the working branch keeps its event count and its last event", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const fake = fakeProvider([
    calls(
      addCall("c1", "gate", "node --run verify is the gate before a commit"),
    ),
    {},
  ]);
  const before = f.session.eventsOf("main");
  const outcome = await start(f, fake).run("manual");

  assert.equal(outcome.status, "learned");
  assert.deepEqual(outcome.facts, ["gate"]);
  assert.equal(fake.requests.length, 2, "the extraction turn, then its answer");

  const after = f.session.eventsOf("main");
  assert.deepEqual(
    after.map((e) => e.id),
    before.map((e) => e.id),
  );
  assert.equal(after.length, before.length);
  assert.equal(after[after.length - 1]?.id, before[before.length - 1]?.id);
  // The review's own instruction and probing are not in the working context.
  assert.ok(!JSON.stringify(after).includes(REVIEW_PROMPT.slice(0, 40)));

  // It did run on a real branch, and the session came back to the working one.
  assert.notEqual(outcome.branchId, "main");
  assert.ok(
    f.session.eventsOf(outcome.branchId ?? "").length > after.length,
    "the review branch carries the extraction turn",
  );
  assert.equal(f.session.currentBranchId, "main");

  // The fact landed, remembered as having come from the review branch.
  assert.match(
    await storeText(f),
    /node --run verify is the gate before a commit/,
  );
  assert.equal(
    f.memory.facts("memory")[0]?.provenance?.branch,
    outcome.branchId,
  );
  assert.match(formatReview(outcome), /learned 1 fact · cost /);
});

test("the review's fork keeps the session's head: its prefix is the parent's", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const parent = buildRequest(f.session, "main", {
    ...optimizeOptions(f.cfg),
    systemPrompt: "SYSTEM HEAD",
    tools: [],
    stream: true,
  });
  const fake = fakeProvider([{}, {}]);
  const outcome = await start(f, fake).run("manual");

  assert.equal(outcome.status, "empty");
  assert.equal(fake.requests.length, 1);
  const sent = fake.requests[0]?.messages ?? [];
  assert.equal(sent[0]?.content, "SYSTEM HEAD");
  // Warm cache by construction: the fork's prefix IS the working branch's own
  // request, so forking invalidates nothing behind it.
  assert.deepEqual(
    sent.slice(0, parent.request.messages.length),
    parent.request.messages,
  );
});

/* ------------------------------------------------------------------ */
/* the fact filter                                                     */
/* ------------------------------------------------------------------ */

test("a duplicate candidate is refused by memory and the fact is still stored once", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const text = "node --run verify is the gate before a commit";
  const stored = await f.registry.run(
    "memory_add",
    { target: "memory", title: "gate", text },
    CTX(f),
  );
  assert.equal(stored.ok, true);

  const fake = fakeProvider([calls(addCall("c1", "gate", text)), {}]);
  const outcome = await start(f, fake).run("manual");

  assert.equal(outcome.status, "empty");
  assert.deepEqual(outcome.facts, []);
  assert.equal(outcome.rejected.length, 1);
  assert.match(outcome.rejected[0] ?? "", /exact duplicate|already stored/);
  assert.equal(occurrences(await storeText(f), text), 1, "stored exactly once");
  assert.equal(f.memory.facts("memory").length, 1);
});

test("an empty candidate is rejected, and says why", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const fake = fakeProvider([calls(addCall("c1", "empty", "")), {}]);
  const outcome = await start(f, fake).run("manual");

  assert.equal(outcome.status, "empty");
  assert.equal(outcome.rejected.length, 1);
  assert.match(outcome.rejected[0] ?? "", /text is required/);
  assert.equal(await storeText(f), "");
});

test("a secret-shaped candidate is dropped with a note and never stored", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const token = "ghp_AbCdEfGhIjKlMnOpQrStUvWx0345";
  const fake = fakeProvider([
    calls(
      addCall("c1", "ci", `the CI token is ${token}, keep it out of the repo`),
    ),
    {},
  ]);
  const outcome = await start(f, fake).run("manual");

  assert.equal(outcome.status, "empty");
  assert.equal(outcome.dropped.length, 1);
  assert.match(outcome.dropped[0] ?? "", /credential prefix/);
  const raw = await storeText(f);
  assert.ok(!raw.includes(token), "the credential is not in the store");
  assert.ok(
    !raw.includes("the CI token is"),
    "the candidate itself is not in the store",
  );

  // The note lives on the review branch, names the shape, and does not echo it.
  const notes = f.session
    .eventsOf(outcome.branchId ?? "")
    .filter((e) => e.kind === "note");
  assert.equal(notes.length, 1);
  assert.deepEqual(notes[0]?.data.dropped, ["a key with a credential prefix"]);
  assert.ok(!JSON.stringify(notes[0]).includes(token));

  const report = formatReview(outcome);
  assert.match(
    report,
    /dropped 1 candidate: a key with a credential prefix — never stored/,
  );
  assert.ok(!report.includes(token));
});

test("secret shapes are recognised, ordinary prose is not", () => {
  assert.equal(
    findSecret("Documents under docs/ are reviewed before a merge"),
    null,
  );
  assert.equal(
    findSecret("the prod password: correct-horse-battery"),
    "an assigned credential",
  );
  assert.equal(
    findSecret("Authorization: Bearer abcdefghijklmnop"),
    "a bearer token",
  );
});

/* ------------------------------------------------------------------ */
/* caps                                                                */
/* ------------------------------------------------------------------ */

test("the fact cap stops the review, writes no more facts, and says which cap", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const fake = fakeProvider([
    calls(
      addCall("c1", "one", "first durable fact"),
      addCall("c2", "two", "second durable fact"),
      addCall("c3", "three", "third durable fact"),
    ),
    {},
  ]);
  const outcome = await start(f, fake, { caps: { maxFacts: 2 } }).run("manual");

  assert.equal(outcome.status, "capped");
  assert.match(outcome.reason, /fact cap \(2 facts per review\)/);
  assert.equal(outcome.facts.length, 2);
  assert.equal(f.memory.facts("memory").length, 2);
  assert.equal(occurrences(await storeText(f), "third durable fact"), 0);
  assert.equal(
    fake.requests.length,
    1,
    "the cap stops the turn instead of arguing",
  );
  assert.match(formatReview(outcome), /stopped: the fact cap/);
});

test("the input cap refuses before the fork: no request, no event written", async () => {
  const f = await fixture();
  await f.session.appendEvent("user_message", { text: "x".repeat(40_000) });
  await seed(f.session, 4);
  const fake = fakeProvider([{}]);
  const before = f.session.events.length;
  const outcome = await start(f, fake, { caps: { maxInputTokens: 100 } }).run(
    "manual",
  );

  assert.equal(outcome.status, "capped");
  assert.match(
    outcome.reason,
    /would consider ~\d+ input tokens, over the 100-token cap \(no request sent\)/,
  );
  assert.equal(fake.requests.length, 0, "not one provider call");
  assert.equal(f.session.events.length, before, "not one event appended");
  assert.equal(outcome.branchId, null);
  assert.equal(f.session.listBranches().length, 1);
});

test("the output cap is on the wire and stops the review when it is hit", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const fake = fakeProvider([
    {
      ...calls(addCall("c1", "gate", "the gate is node --run verify")),
      usage: {
        input: 100,
        output: 60,
        total: 160,
        cachedRead: 0,
        cacheWrite: 0,
        reasoning: 0,
      },
    },
    {},
  ]);
  const outcome = await start(f, fake, { caps: { maxOutputTokens: 50 } }).run(
    "manual",
  );

  assert.equal(fake.requests[0]?.maxTokens, 50, "the cap is the request's cap");
  assert.equal(outcome.status, "capped");
  assert.match(outcome.reason, /output cap \(50 tokens\)/);
});

test("the whole-review ceiling stops the review and reports the spend", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const fake = fakeProvider([
    calls(addCall("c1", "gate", "the gate is node --run verify")),
    {},
  ]);
  const outcome = await start(f, fake, { caps: { maxReviewTokens: 50 } }).run(
    "manual",
  );

  assert.equal(outcome.status, "capped");
  assert.match(outcome.reason, /spent 240 tokens, over the 50-token ceiling/);
  assert.equal(outcome.cost.total, 240);
});

/* ------------------------------------------------------------------ */
/* skip rules                                                          */
/* ------------------------------------------------------------------ */

test("skip: nothing new since the last review", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const fake = fakeProvider([
    calls(addCall("c1", "gate", "node --run verify is the gate")),
    {},
  ]);
  const review = start(f, fake);
  assert.equal((await review.run("manual")).status, "learned");

  const events = f.session.events.length;
  const requests = fake.requests.length;
  const second = await review.run("manual");
  assert.equal(second.status, "skipped");
  assert.match(second.reason, /nothing new since the last review/);
  assert.equal(f.session.events.length, events, "a skip touches nothing");
  assert.equal(fake.requests.length, requests, "a skip costs nothing");
});

test("skip: memory is already at its budget", async () => {
  const f = await fixture({ preStore: "x".repeat(2300) });
  await seed(f.session, 4);
  const fake = fakeProvider([{}]);
  const before = f.session.events.length;
  const outcome = await start(f, fake).run("manual");

  assert.equal(outcome.status, "skipped");
  assert.match(outcome.reason, /memory is at its budget \(2300\/2200 chars\)/);
  assert.equal(fake.requests.length, 0);
  assert.equal(f.session.events.length, before);
});

test("skip: a review already running", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const gate = deferred();
  const fake = fakeProvider([{}], { hold: gate.promise });
  const review = start(f, fake);
  const first = review.run("manual");
  const second = await review.run("manual");

  assert.equal(second.status, "skipped");
  assert.match(second.reason, /already running/);
  gate.resolve();
  assert.equal((await first).status, "empty");
});

test("skip: too few events in the session", async () => {
  const f = await fixture();
  await f.session.appendEvent("user_message", { text: "one short turn" });
  const fake = fakeProvider([{}]);
  const before = f.session.events.length;
  const outcome = await start(f, fake).run("manual");

  assert.equal(outcome.status, "skipped");
  assert.match(
    outcome.reason,
    /1 events on this branch, under the 6-event floor/,
  );
  assert.equal(fake.requests.length, 0);
  assert.equal(f.session.events.length, before);
});

/* ------------------------------------------------------------------ */
/* fail open                                                           */
/* ------------------------------------------------------------------ */

test("a provider error fails open: the session is intact and the reason is noted", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  await f.registry.run(
    "memory_add",
    { target: "memory", title: "gate", text: "existing fact" },
    CTX(f),
  );
  const bytes = await storeText(f);
  const before = f.session.eventsOf("main").map((e) => e.id);
  const fake = fakeProvider([{}], { fail: "provider exploded (503)" });
  const outcome = await start(f, fake).run("manual");

  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /503/);
  assert.equal(await storeText(f), bytes, "memory is unchanged");
  assert.equal(f.memory.facts("memory").length, 1);
  assert.deepEqual(
    f.session.eventsOf("main").map((e) => e.id),
    before,
    "the working branch is unchanged",
  );
  assert.equal(f.session.currentBranchId, "main", "back on the working branch");

  const notes = f.session
    .eventsOf(outcome.branchId ?? "")
    .filter((e) => e.kind === "note");
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.data.status, "failed");
  assert.match(String(notes[0]?.data.reason), /503/);
  assert.match(
    formatReview(outcome),
    /review failed: .* \(the session is untouched\)/,
  );
});

/* ------------------------------------------------------------------ */
/* ledger and cadence                                                  */
/* ------------------------------------------------------------------ */

test("the review's cost lands in the existing ledger, on the review branch", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const fake = fakeProvider([
    calls(addCall("c1", "gate", "node --run verify is the gate")),
    {},
  ]);
  const outcome = await start(f, fake).run("manual");

  const rows = await readLedger(f.ledger);
  assert.equal(
    rows.length,
    2,
    "one row per provider call, the loop's own rows",
  );
  assert.ok(rows.every((r) => r.branchId === outcome.branchId));
  assert.equal(
    rows.reduce((sum, r) => sum + r.input, 0),
    outcome.cost.input,
  );
  assert.equal(
    rows.reduce((sum, r) => sum + r.output, 0),
    outcome.cost.output,
  );
  assert.ok(outcome.cost.total > 0);
});

test("the cadence is off by default: no fork, no tokens", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const fake = fakeProvider([{}]);
  const review = start(f, fake, {
    reviewCfg: { everyTurns: 0, onSessionEnd: false },
  });
  const before = f.session.events.length;

  for (let i = 0; i < 3; i += 1)
    assert.equal(await review.turnDone(true), null);
  assert.equal(await review.sessionEnd(), null);
  assert.equal(
    fake.requests.length,
    0,
    "the default configuration spends nothing",
  );
  assert.equal(f.session.events.length, before);
  assert.equal(f.session.listBranches().length, 1, "no fork");
});

test("the cadence fires when it is turned on: every N completed turns, and at session end", async () => {
  const f = await fixture();
  await seed(f.session, 4);
  const fake = fakeProvider([
    calls(addCall("c1", "gate", "node --run verify is the gate")),
    {},
  ]);
  const review = start(f, fake, {
    reviewCfg: { everyTurns: 2, onSessionEnd: true },
  });

  assert.equal(
    await review.turnDone(false),
    null,
    "a failed turn is not reviewed",
  );
  assert.equal(await review.turnDone(true), null, "turn 1 of 2");
  const fired = await review.turnDone(true);
  assert.equal(fired?.status, "learned", "turn 2 of 2 reviews");
  const ended = await review.sessionEnd();
  assert.equal(ended?.status, "skipped");
  assert.match(ended?.reason ?? "", /nothing new/);
});

/* ------------------------------------------------------------------ */
/* /learn                                                              */
/* ------------------------------------------------------------------ */

test("/learn exists in all three places the other slash commands do", async () => {
  assert.ok(SLASH_COMMANDS.includes("/learn"));
  assert.match(helpText(), /\/learn — review the recent work on a fork/);

  const f = await fixture();
  const deps = {
    session: f.session,
    themeMode: () => "auto" as const,
    setThemeMode: () => {},
  };
  const parsed = (line: string): ParsedSlash => {
    const p = parseSlash(line);
    if (p === null) throw new Error(`not a slash command: ${line}`);
    return p;
  };

  const res = await runLocal(parsed("/learn"), {
    ...deps,
    learnRun: async () => "learned 1 fact · cost 100 in / 20 out",
  });
  assert.equal(res.output, "learned 1 fact · cost 100 in / 20 out");
  assert.equal(res.quit, false);

  await assert.rejects(
    async () => runLocal(parsed("/learn"), deps),
    /no review capability loaded/,
  );
  await assert.rejects(
    async () =>
      runLocal(parsed("/learn now"), { ...deps, learnRun: async () => "" }),
    /takes no arguments/,
  );
});

test("a review reports its outcome through the same formatter the host prints", () => {
  const outcome: ReviewOutcome = {
    status: "empty",
    reason: "nothing durable was found",
    branchId: "b7",
    facts: [],
    rejected: [],
    dropped: [],
    cost: { input: 1200, output: 30, cachedRead: 0, total: 1230 },
  };
  assert.match(
    formatReview(outcome),
    /^review on b7: nothing durable was found · cost 1\.2k in \/ 30 out$/,
  );
});
