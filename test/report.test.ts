/**
 * Cache-miss detection and its accounting. The numbers are the point: a bare
 * boolean tells you nothing you can act on, token counts do.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  detectCacheMiss,
  summarize,
  type LedgerRow,
} from "../src/optimizer/report.ts";

function row(over: Partial<LedgerRow> = {}): LedgerRow {
  const input = over.input ?? 1_000;
  const cachedRead = over.cachedRead ?? 0;
  return {
    ts: "2026-01-01T00:00:00.000Z",
    sessionId: "s1",
    branchId: "main",
    model: "m",
    estInput: input,
    input,
    output: 10,
    reasoning: 0,
    cachedRead,
    cacheWrite: 0,
    maxTokens: 1_024,
    messages: 4,
    cacheBreakpoints: [0],
    stages: [],
    rtk: { bytesBefore: 0, bytesAfter: 0, changed: 0, failOpen: 0 },
    stablePrefixHash: "prefix",
    systemHash: "head",
    prevCachedRead: null,
    missedTokens: Math.max(0, input - cachedRead),
    rereadTokens: 0,
    cacheMiss: false,
    bodyHash: "body",
    ttftMs: 10,
    tokPerSec: 10,
    aborted: false,
    ...over,
  };
}

test("a cold start is not a miss", () => {
  assert.equal(detectCacheMiss(null, row({ cachedRead: 0 })), null);
});

test("a growing cached prefix is not a miss", () => {
  const prev = row({ input: 1_178, cachedRead: 1_024 });
  const next = row({ input: 3_460, cachedRead: 2_176 });
  assert.equal(detectCacheMiss(prev, next), null);
});

test("a changed system head is priced as a full prefix miss", () => {
  const prev = row({ input: 1_178, cachedRead: 1_024, systemHash: "head-a" });
  const next = row({
    input: 3_460,
    cachedRead: 1_024,
    systemHash: "head-b",
  });
  const notice = detectCacheMiss(prev, next);
  assert.ok(notice);
  assert.equal(notice.kind, "head_changed");
  assert.equal(notice.missedTokens, 3_460 - 1_024);
  assert.equal(notice.hitTokens, 1_024);
  assert.match(notice.message, /system head changed/);
  assert.match(notice.message, /2\.4k tokens uncached/, notice.message);
});

test("a fall in cached tokens is an eviction, with the re-read count", () => {
  // The shape the reference harness showed on real traffic: 4,608 -> 2,944.
  const prev = row({ input: 16_450, cachedRead: 4_608 });
  const next = row({ input: 28_866, cachedRead: 2_944 });
  const notice = detectCacheMiss(prev, next);
  assert.ok(notice);
  assert.equal(notice.kind, "evicted");
  assert.equal(notice.rereadTokens, 4_608 - 2_944);
  assert.equal(notice.missedTokens, 28_866 - 2_944);
  assert.equal(notice.hitTokens, 2_944);
  assert.match(notice.message, /1\.7k tokens that were cached last turn/);
});

test("an aborted or empty turn is never a cache miss", () => {
  const prev = row({ input: 5_000, cachedRead: 4_000 });
  assert.equal(detectCacheMiss(prev, row({ aborted: true })), null);
  assert.equal(detectCacheMiss(prev, row({ input: 0, cachedRead: 0 })), null);
});

test("the summary totals uncached and re-read tokens, not just a count", () => {
  const rows = [
    row({ input: 1_000, cachedRead: 0, missedTokens: 1_000 }),
    row({
      input: 5_000,
      cachedRead: 4_000,
      missedTokens: 1_000,
      rereadTokens: 0,
    }),
    row({
      input: 9_000,
      cachedRead: 3_000,
      missedTokens: 6_000,
      rereadTokens: 1_000,
      cacheMiss: true,
    }),
  ];
  const s = summarize(rows);
  assert.equal(s.turns, 3);
  assert.equal(s.cachedRead, 7_000);
  assert.equal(s.missedTokens, 8_000);
  assert.equal(s.rereadTokens, 1_000);
  assert.equal(s.cacheMisses, 1);
  assert.equal(s.cacheHitRatio, 0.467);
});
