import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Msg } from "../src/core/context.ts";
import { openSession } from "../src/core/session.ts";
import type { Session } from "../src/core/session.ts";
import {
  deriveTurnUsage,
  estimateMessages,
  estimateTokens,
  estimateTools,
  formatCount,
  formatTurnLine,
} from "../src/core/tokens.ts";
import {
  buildRequest,
  canonicalJson,
  stablePrefixHash,
} from "../src/optimizer/index.ts";
import {
  appendLedger,
  calibrationRatio,
  formatInline,
  formatSavings,
  ledgerPath,
  ledgerRow,
  readLedger,
  summarize,
  type LedgerRow,
} from "../src/optimizer/report.ts";
import { compressToolResult, RTK_FILTER_NAMES } from "../src/optimizer/rtk.ts";
import {
  DEFAULT_ESTIMATE_RATIO,
  DEFAULT_RESERVE_TOKENS,
} from "../src/optimizer/index.ts";

const LONG_OUTPUT = [
  ...Array.from({ length: 60 }, () => "duplicate line that must fold"),
  ...Array.from(
    { length: 40 },
    (_, i) => `line ${i} /tmp/some/very/long/path/segment/file-${i}.txt`,
  ),
  "",
  "",
  ...Array.from({ length: 30 }, (_, i) => `tail ${i}`),
].join("\n");

async function toolHeavySession(): Promise<Session> {
  const dir = await mkdtemp(join(tmpdir(), "arness-opt-"));
  const session = await openSession({ dir, cwd: "/work" });
  await session.appendEvent("user_message", { text: "read the log" });
  await session.appendEvent("assistant_message", {
    text: "",
    reasoning: "calling read",
  });
  await session.appendEvent("tool_call", {
    callId: "c1",
    name: "read",
    args: { path: "log.txt" },
  });
  await session.appendEvent("tool_result", {
    callId: "c1",
    name: "read",
    ok: true,
    output: LONG_OUTPUT,
  });
  await session.appendEvent("usage", { input: 10 });
  return session;
}

function baseOpts(extra: Record<string, unknown> = {}) {
  return {
    model: "deepseek/deepseek-v4-flash",
    maxInputTokens: 1_048_576,
    maxOutputTokens: 384_000,
    ...extra,
  };
}

test("(a) buildRequest twice on one branch: byte-identical request and stablePrefixHash", async () => {
  const session = await toolHeavySession();
  const a = buildRequest(session, "main", baseOpts());
  await new Promise((resolve) => setTimeout(resolve, 25)); // the clock must not reach a stage
  const b = buildRequest(session, "main", baseOpts());
  assert.equal(canonicalJson(a.request), canonicalJson(b.request));
  assert.equal(
    JSON.stringify(a.request),
    JSON.stringify(b.request),
    "byte-identical, key order included",
  );
  assert.equal(a.report.stablePrefixHash, b.report.stablePrefixHash);
  assert.equal(a.report.bodyHash, b.report.bodyHash);
  assert.deepEqual(a.report, b.report);
  assert.deepEqual(
    a.report.stages.map((s) => s.name),
    ["prefixOrder", "rtk", "clamp", "breakpoints", "prune"],
  );
});

test("(b) rtk is fail-open: a non-shrinking input comes back untouched", () => {
  const text = "alpha\nbeta\ngamma";
  const result = compressToolResult(text);
  assert.deepEqual(result, {
    text,
    changed: false,
    bytesBefore: 16,
    bytesAfter: 16,
    filters: [],
  });
  assert.equal(result.bytesBefore, result.bytesAfter);
  const empty = compressToolResult("");
  assert.equal(empty.changed, false);
  assert.equal(empty.text, "");
});

test("(b2) rtk does shrink a tool-heavy result, deterministically, and reports it", () => {
  const first = compressToolResult(LONG_OUTPUT);
  const second = compressToolResult(LONG_OUTPUT);
  assert.deepEqual(first, second);
  assert.equal(first.changed, true);
  assert.ok(first.bytesAfter < first.bytesBefore);
  assert.deepEqual(first.filters, [
    "strip-blank-lines",
    "dedup-consecutive",
    "head-tail-truncate",
  ]);
  assert.ok(first.text.includes("(repeated 60 times)"));
  assert.ok(first.text.includes("lines omitted"));
});

test("(b4) the deleted collapse filter cannot touch paths, URLs or JSON-ish lines", () => {
  const path = "/tmp/some/very/long/path/segment/that/repeats/file.txt";
  const lines = [
    `read ${path}`,
    "unrelated line",
    `read ${path}`,
    "  https://api.example.com/v1/items?x=//double",
    '<html><body><a href="https://a.example.com//x">link</a></body></html>',
    '{"url":"https://api.example.com//v1","nested":{"path":"/a//b//c"}}',
    `cat ${path}`,
  ];
  const input = lines.join("\n");
  const result = compressToolResult(input);
  // byte-for-byte: a filter that mutates content is worse than a missing one
  assert.equal(result.text, input);
  assert.equal(result.changed, false);
  for (const line of lines) assert.equal(result.text.includes(line), true);
  // and the filter itself is gone, not merely dormant
  assert.equal(RTK_FILTER_NAMES.includes("collapse-long-paths"), false);
  assert.deepEqual(RTK_FILTER_NAMES, [
    "strip-blank-lines",
    "dedup-consecutive",
    "head-tail-truncate",
  ]);
  assert.equal(result.filters.includes("collapse-long-paths"), false);
});

test("(b3) the rtk stage touches tool results only, and reports fail-open count", async () => {
  const session = await toolHeavySession();
  const { request, report } = buildRequest(session, "main", baseOpts());
  const tool = request.messages.find((m) => m.role === "tool");
  assert.ok(tool);
  assert.ok(tool.content.length < LONG_OUTPUT.length);
  assert.equal(report.rtk.changed, 1);
  assert.equal(
    report.rtk.bytesBefore,
    new TextEncoder().encode(LONG_OUTPUT).length,
  );
  assert.ok(report.rtk.bytesAfter < report.rtk.bytesBefore);
  const user = request.messages.find((m) => m.role === "user");
  assert.equal(user?.content, "read the log");

  const off = buildRequest(session, "main", baseOpts({ rtk: false }));
  assert.equal(
    off.request.messages.find((m) => m.role === "tool")?.content,
    LONG_OUTPUT,
  );
  assert.equal(off.report.rtk.changed, 0);
});

test("(c) fork prefix: optimized prefix is byte-identical and hashes equal", async () => {
  const session = await toolHeavySession();
  const events = session.eventsOf();
  const forkAt = events[3];
  assert.ok(forkAt);
  const branch = await session.forkBranch(forkAt.id);

  const parent = buildRequest(session, "main", baseOpts());
  const forked = buildRequest(session, branch.id, baseOpts());
  const k = Math.min(
    parent.request.messages.length,
    forked.request.messages.length,
  );
  assert.ok(k > 0);
  const parentPrefix = parent.request.messages.slice(0, k);
  assert.equal(
    canonicalJson(forked.request.messages),
    canonicalJson(parentPrefix),
  );
  assert.equal(forked.report.stablePrefixHash, stablePrefixHash(parentPrefix));
  assert.deepEqual(
    forked.report.cacheBreakpoints,
    parent.report.cacheBreakpoints,
  );
});

test("(d) the clamp never returns max_tokens below the floor", () => {
  const tiny = buildRequest(
    { ...emptySession() } as unknown as Session,
    undefined,
    baseOpts({ maxInputTokens: 100, reserveTokens: 512 }),
  );
  assert.equal(tiny.report.maxTokens, 1024);
  assert.equal(
    tiny.report.stages.find((s) => s.name === "clamp")?.changed,
    true,
  );
  // a window that cannot hold the reserve is refused, not silently under-served
  assert.match(String(tiny.report.refused), /does not fit/);

  const requestedTiny = buildRequest(
    { ...emptySession() } as unknown as Session,
    undefined,
    baseOpts({ requestedMaxTokens: 5 }),
  );
  assert.equal(requestedTiny.report.maxTokens, 1024);

  const normal = buildRequest(
    { ...emptySession() } as unknown as Session,
    undefined,
    baseOpts({ requestedMaxTokens: 8192 }),
  );
  assert.equal(normal.report.maxTokens, 8192);
  assert.equal(normal.report.clamped, false);
  assert.equal(normal.report.refused, null);
  assert.equal(DEFAULT_RESERVE_TOKENS, 32_000);
});

const BIG_PROMPT = "x".repeat(400_000); // estInput = 100_000 at chars/4

async function bigSession(): Promise<Session> {
  const dir = await mkdtemp(join(tmpdir(), "arness-clamp-"));
  const session = await openSession({ dir, cwd: "/work" });
  await session.appendEvent("user_message", { text: BIG_PROMPT });
  return session;
}

test("(f) the clamp prices the estimate before trusting it, and refuses an over-window prompt", async () => {
  const session = await bigSession();
  const tight = buildRequest(session, "main", {
    model: "m",
    maxInputTokens: 200_000,
    maxOutputTokens: 100_000,
    requestedMaxTokens: 100_000,
    reserveTokens: DEFAULT_RESERVE_TOKENS,
    estimateRatio: 0.75,
    rtk: false,
  }).report;
  assert.equal(tight.estInput, 100_000);
  assert.equal(tight.maxTokens, 34_666); // 200_000 - ceil(100_000/0.75) - 32_000
  assert.equal(tight.refused, null);
  const naiveRoom = 200_000 - tight.estInput - DEFAULT_RESERVE_TOKENS;
  assert.ok(
    tight.maxTokens < naiveRoom,
    "the calibrated room must be smaller than the naive one",
  );

  // the exact bug: the naive clamp fits, the honest one does not
  const naiveInput = 140_000 - tight.estInput - DEFAULT_RESERVE_TOKENS;
  assert.ok(naiveInput > 1024, "the old clamp would have sent this");
  const over = buildRequest(session, "main", {
    model: "m",
    maxInputTokens: 140_000,
    maxOutputTokens: 100_000,
    requestedMaxTokens: 100_000,
    reserveTokens: DEFAULT_RESERVE_TOKENS,
    estimateRatio: 0.75,
    rtk: false,
  }).report;
  assert.match(String(over.refused), /prompt does not fit/);
  assert.equal(over.maxTokens, 1024);
});

test("(g) calibration comes from the ledger, with a fallback when there is none", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arness-cal-"));
  assert.equal(DEFAULT_ESTIMATE_RATIO, 0.757);
  assert.equal(await calibrationRatio(undefined), DEFAULT_ESTIMATE_RATIO);
  assert.equal(
    await calibrationRatio(join(dir, "missing.jsonl")),
    DEFAULT_ESTIMATE_RATIO,
    "no ledger: fall back to the measured default, never to 1.0",
  );
  const path = join(dir, "optimizer.jsonl");
  await writeFile(
    path,
    `${[
      {
        ts: "2026-01-01T00:00:00.000Z",
        sessionId: "s",
        estInput: 500,
        input: 1000,
      },
      {
        ts: "2026-01-01T00:00:10.000Z",
        sessionId: "s",
        estInput: 250,
        input: 500,
      },
      { ts: "2026-01-01T00:00:20.000Z", sessionId: "s", estInput: 0, input: 0 },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n")}\n`,
  );
  assert.equal(await calibrationRatio(path), 0.5, "this ledger says 0.5x");
  const calibrated = buildRequest(await bigSession(), "main", {
    model: "m",
    maxInputTokens: 200_000,
    maxOutputTokens: 100_000,
    requestedMaxTokens: 100_000,
    reserveTokens: DEFAULT_RESERVE_TOKENS,
    estimateRatio: await calibrationRatio(path),
    rtk: false,
  }).report;
  assert.equal(calibrated.maxTokens, 1024, "0.5x prices 100k as 200k");
  assert.match(String(calibrated.refused), /does not fit/);
});

test("(e) one estimator: the estimate comes from core/tokens.ts and nowhere else", async () => {
  const session = await toolHeavySession();
  const { request, report } = buildRequest(
    session,
    "main",
    baseOpts({
      tools: [
        {
          name: "read",
          description: "read a file",
          parameters: { type: "object" },
        },
      ],
    }),
  );
  assert.equal(
    report.estInput,
    estimateMessages(request.messages) + estimateTools(request.tools),
  );
  // and the estimator is chars/4, in one place
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  const manual = request.messages.reduce(
    (n, m) => n + estimateTokens(m.content),
    0,
  );
  const toolArgs = request.messages.reduce(
    (n, m) =>
      n +
      (m.toolCalls?.reduce(
        (a, c) => a + estimateTokens(c.args) + estimateTokens(c.name),
        0,
      ) ?? 0),
    0,
  );
  assert.equal(
    report.estInput,
    manual + toolArgs + estimateTokens(JSON.stringify(request.tools)),
  );

  // the invariant is "exactly one chars/4 estimator in the codebase": a second
  // one is how the optimizer and the counter start disagreeing
  const srcRoot = join(import.meta.dirname ?? ".", "..", "src");
  const files = (await readdir(srcRoot, { recursive: true })).filter(
    (f) => typeof f === "string" && f.endsWith(".ts"),
  );
  assert.ok(files.length > 10);
  const offenders: string[] = [];
  for (const rel of files) {
    if (rel === join("core", "tokens.ts")) continue;
    const text = await readFile(join(srcRoot, rel), "utf8");
    // prose says "chars/4" all over the place; a second *estimator* divides a
    // length by four, so that is what is matched
    if (/\.length\s*\/\s*(4|CHARS_PER_TOKEN)\b/.test(text)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], "a second chars/4 estimator appeared");
  const tokens = await readFile(join(srcRoot, "core", "tokens.ts"), "utf8");
  assert.match(tokens, /CHARS_PER_TOKEN = 4/);
  // The single division by CHARS_PER_TOKEN lives in `estimateChars`; both the
  // string and byte-count entry points route through it, so there is still
  // exactly one place a length becomes a token estimate.
  assert.match(tokens, /Math\.ceil\(chars \/ CHARS_PER_TOKEN\)/);
  assert.match(
    tokens,
    /estimateTokens[\s\S]{0,80}estimateChars/,
    "estimateTokens must delegate, not re-derive",
  );
  const seam = await readFile(join(srcRoot, "optimizer", "index.ts"), "utf8");
  assert.match(
    seam,
    /from "\.\.\/core\/tokens\.ts"/,
    "the seam must import THE estimator, not re-derive it",
  );
});

test("breakpoints are start-relative; the tail breakpoint is opt-in", async () => {
  const session = await toolHeavySession();
  const off = buildRequest(
    session,
    "main",
    baseOpts({ systemPrompt: "you are arness" }),
  );
  assert.deepEqual(off.report.cacheBreakpoints, [0]);
  assert.equal(off.request.messages[0]?.role, "system");
  assert.ok(
    off.report.stages
      .find((s) => s.name === "breakpoints")
      ?.note?.includes("tail off"),
  );

  const on = buildRequest(
    session,
    "main",
    baseOpts({ systemPrompt: "you are arness", tailBreakpoint: true }),
  );
  assert.deepEqual(on.report.cacheBreakpoints, [
    0,
    on.request.messages.length - 1,
  ]);
});

test("prune is off by default and only stubs tool results when asked", async () => {
  const session = await toolHeavySession();
  const off = buildRequest(session, "main", baseOpts());
  assert.equal(
    off.report.stages.find((s) => s.name === "prune")?.changed,
    false,
  );

  const on = buildRequest(
    session,
    "main",
    baseOpts({ prune: { beforeIndex: 3 } }),
  );
  assert.equal(on.report.messages, off.report.messages); // same shape, lossy content
  assert.equal(
    on.request.messages.find((m) => m.role === "tool")?.content,
    "[pruned tool result]",
  );
  assert.equal(on.report.stages.find((s) => s.name === "prune")?.changed, true);
});

test("usage accounting: estimate until real numbers land, then real ones", () => {
  const estimated = deriveTurnUsage({
    model: "m",
    estInput: 1200,
    usage: null,
    startedAt: 1000,
    firstTokenAt: null,
    endedAt: 1500,
  });
  assert.equal(estimated.estimated, true);
  assert.equal(estimated.ttftMs, null);
  assert.match(formatTurnLine(estimated), /^~1\.2k in/);

  const real = deriveTurnUsage({
    model: "m",
    estInput: 1200,
    usage: {
      input: 1180,
      output: 100,
      total: 1280,
      cachedRead: 590,
      cacheWrite: 0,
      reasoning: 28,
    },
    startedAt: 1000,
    firstTokenAt: 1400,
    endedAt: 3400,
  });
  assert.equal(real.estimated, false);
  assert.equal(real.ttftMs, 400);
  assert.equal(real.tokPerSec?.toFixed(2), "41.67"); // 100 output tokens over the 2.4s call
  const line = formatTurnLine(real);
  assert.equal(line.includes("~"), false);
  assert.match(
    line,
    /1\.2k in · 100 out · 28 reasoning · cache 50% · ttft 400ms · 41\.7 tok\/s/,
  );
  assert.equal(formatCount(999), "999");
  assert.equal(formatCount(1180), "1.2k");
  assert.equal(formatCount(1_048_576), "1049k");
});

test("the ledger round-trips, counts duplicate bodies, and formats inline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arness-ledger-"));
  const path = ledgerPath(dir);
  const session = await toolHeavySession();
  const built = buildRequest(session, "main", baseOpts());
  const usage = deriveTurnUsage({
    model: built.report.model,
    estInput: built.report.estInput,
    usage: {
      input: 1000,
      output: 50,
      total: 1050,
      cachedRead: 500,
      cacheWrite: 0,
      reasoning: 10,
    },
    startedAt: 0,
    firstTokenAt: 100,
    endedAt: 1100,
  });
  const row = ledgerRow({
    report: built.report,
    usage,
    sessionId: "s1",
    branchId: "main",
    ts: "2026-01-01T00:00:00.000Z",
  });
  await appendLedger(row, path);
  await appendLedger({ ...row, bodyHash: built.report.bodyHash }, path); // same body twice
  const rows = await readLedger(path);
  assert.equal(rows.length, 2);
  const summary = summarize(rows);
  assert.equal(summary.turns, 2);
  assert.equal(summary.input, 2000);
  assert.equal(summary.cacheHitRatio, 0.5);
  assert.equal(summary.netCacheGauge, 900);
  // The plan's >=60% target is measured on a real tool-heavy session (the E2E
  // ledger row); this fixture only has to prove the accounting is honest.
  assert.ok(
    summary.rtkSavedPct > 40,
    `expected real compression, got ${summary.rtkSavedPct}%`,
  );
  assert.equal(summary.repeatBodies, 1);
  assert.equal(summary.repeatInputTokens, 1000, "the repeated request's input");
  assert.match(formatInline(row), /^\d+~->1\.0k \d+% · cache 50% · rtk -\d/);
  assert.match(formatInline(row), /cache 50%/);
  assert.deepEqual(await readLedger(`${dir}/nope.jsonl`), []);
});

test("repeats are counted in-session and in-window, not across processes", () => {
  const rows: LedgerRow[] = [
    baseRow({}),
    baseRow({ ts: "2026-01-01T00:00:30.000Z" }), // same session, inside the window
    baseRow({ sessionId: "s2" }), // a re-run in another process
    baseRow({ ts: "2026-01-01T05:00:00.000Z" }), // same session, long after
  ];
  const summary = summarize(rows);
  assert.equal(summary.repeatBodies, 1);
  assert.equal(summary.repeatInputTokens, 1000);
  assert.equal(summarize(rows, { windowMs: 0 }).repeatBodies, 0);
  assert.equal(summarize(rows, { sessionId: "s2" }).repeatBodies, 0);
  const line = formatSavings(summary);
  assert.match(line, /repeats\s+1 repeated bodies in-session/);
  assert.match(line, /repeats, not coalescible duplicates/);
});

function baseRow(over: Partial<LedgerRow>): LedgerRow {
  return {
    ts: "2026-01-01T00:00:00.000Z",
    sessionId: "s1",
    branchId: "main",
    model: "m",
    estInput: 100,
    input: 1000,
    output: 10,
    reasoning: 0,
    cachedRead: 0,
    cacheWrite: 0,
    maxTokens: 1024,
    messages: 2,
    cacheBreakpoints: [],
    stages: [],
    rtk: { bytesBefore: 0, bytesAfter: 0, changed: 0, failOpen: 0 },
    stablePrefixHash: "h",
    systemHash: "head",
    prevCachedRead: null,
    missedTokens: 1000,
    rereadTokens: 0,
    cacheMiss: false,
    bodyHash: "body",
    ttftMs: null,
    tokPerSec: null,
    aborted: false,
    ...over,
  };
}

test("canonicalJson is key-order independent", () => {
  assert.equal(
    canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }),
    '{"a":[{"c":3,"d":2}],"b":1}',
  );
  assert.equal(canonicalJson({ a: undefined, b: null }), '{"b":null}');
});

function emptySession(): Session {
  const session = {
    id: "s",
    path: "/tmp/none",
    cwd: "/work",
    events: [],
    branches: new Map(),
    currentBranchId: "main",
    eventsOf: (): [] => [],
  };
  return session as unknown as Session;
}
