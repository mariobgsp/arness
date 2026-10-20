import { test } from "node:test";
import assert from "node:assert/strict";
import { createCoalescer } from "../src/core/render.ts";

/** Deterministic timer/clock harness: no real waiting, exact interval checks. */
function fakeClock() {
  const writes: string[] = [];
  const timers: Array<{ fn: () => void; at: number; handle: number }> = [];
  let now = 0;
  let nextHandle = 0;
  const coalescer = createCoalescer((text) => writes.push(text), {
    minIntervalMs: 16,
    now: () => now,
    setTimer: (fn, ms) => {
      nextHandle += 1;
      timers.push({ fn, at: now + ms, handle: nextHandle });
      return nextHandle;
    },
    clearTimer: (handle) => {
      const i = timers.findIndex((t) => t.handle === handle);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  return {
    writes,
    timers,
    coalescer,
    at(ms: number): void {
      now = ms;
    },
    advance(): void {
      const timer = timers.shift();
      assert.ok(timer, "expected a scheduled flush");
      now = timer.at;
      timer.fn();
    },
  };
}

test("a burst becomes one write, and never faster than 16ms", () => {
  const clock = fakeClock();
  clock.coalescer.push("a");
  assert.deepEqual(clock.writes, [], "nothing written at t=0");
  clock.at(15);
  clock.coalescer.push("b");
  assert.deepEqual(clock.writes, [], "still inside the 16ms window");
  assert.equal(clock.timers.length, 1, "one scheduled flush, not two");
  clock.advance();
  assert.deepEqual(clock.writes, ["ab"]);
  // after the interval elapsed (16ms since the last flush), the next push writes immediately
  clock.at(32);
  clock.coalescer.push("c");
  assert.deepEqual(clock.writes, ["ab", "c"]);
});

test("flush and stop never drop buffered text", () => {
  const clock = fakeClock();
  clock.coalescer.push("hello ");
  clock.at(5);
  clock.coalescer.push("world");
  assert.equal(clock.coalescer.pending(), 11);
  clock.coalescer.flush();
  assert.deepEqual(clock.writes, ["hello world"]);
  assert.equal(clock.coalescer.pending(), 0);
  clock.at(6);
  clock.coalescer.push("tail");
  clock.coalescer.stop();
  assert.deepEqual(clock.writes, ["hello world", "tail"]);
});

test("the status line uses its own, slower interval", () => {
  const writes: string[] = [];
  const timers: Array<{ fn: () => void; at: number }> = [];
  let now = 0;
  const status = createCoalescer((t) => writes.push(t), {
    minIntervalMs: 100,
    now: () => now,
    setTimer: (fn, ms) => {
      timers.push({ fn, at: now + ms });
      return timers.length;
    },
    clearTimer: () => {},
  });
  status.push("status 1");
  assert.deepEqual(writes, []);
  assert.equal(timers[0]?.at, 100);
  now = 50;
  status.push(" + more");
  now = 100;
  const timer = timers.shift();
  assert.ok(timer);
  timer.fn();
  assert.deepEqual(writes, ["status 1 + more"]);
});

test("replace overwrites the pending text; push appends", () => {
  // The throttle exists for a token stream, where consecutive chunks are one run
  // of text. A status bar is a whole region rewritten in place, so it must not
  // go through the appending door: fifteen renders inside one 100ms window came
  // out as a single 1187-character string that was fifteen bars long, which the
  // screen then truncated into an unreadable smear.
  const clock = fakeClock();
  clock.coalescer.push("a");
  clock.at(1);
  clock.coalescer.replace("BAR-1");
  clock.at(2);
  clock.coalescer.replace("BAR-2");
  clock.advance();
  assert.deepEqual(clock.writes, ["BAR-2"], "only the last whole render survives");
  // push still appends, so the text path is unchanged.
  clock.at(16); // the last flush landed here
  clock.coalescer.push("x");
  clock.at(17);
  clock.coalescer.push("y");
  clock.advance();
  assert.deepEqual(clock.writes, ["BAR-2", "xy"]);
});

test("replace honours the same interval as push", () => {
  const clock = fakeClock();
  clock.coalescer.replace("one");
  assert.deepEqual(clock.writes, [], "nothing written at t=0");
  assert.equal(clock.timers.length, 1, "one scheduled flush");
  clock.advance();
  assert.deepEqual(clock.writes, ["one"]);
  clock.at(17);
  clock.coalescer.replace("two");
  assert.deepEqual(clock.writes, ["one"], "still inside the window");
  clock.advance();
  assert.deepEqual(clock.writes, ["one", "two"]);
  assert.equal(clock.coalescer.pending(), 0);
});
