import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { runTurn, type LoopEvent } from "../src/core/loop.ts";
import { openSession } from "../src/core/session.ts";
import { estimateMessages, estimateTools } from "../src/core/tokens.ts";
import { readLedger } from "../src/optimizer/report.ts";
import type {
  Provider,
  ProviderRequest,
  StreamHooks,
  StreamResult,
  WireToolCall,
} from "../src/providers/types.ts";
import { ToolRegistry, type Tool } from "../src/tools/registry.ts";

const TOOL_CALL: WireToolCall = {
  id: "call_1",
  name: "probe",
  args: '{"n":7}',
};

function result(partial: Partial<StreamResult>): StreamResult {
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
    model: "fake/model",
    firstTokenAt: null,
    firstTokenKind: "text",
    deltas: 0,
    chars: 0,
    // A fake stream ends on its own terms unless a test says otherwise. Without
    // this the loop's truncation check treats every fake stream as torn.
    terminated: true,
    aborted: false,
    ...partial,
  };
}

interface Fake {
  provider: Provider;
  requests: ProviderRequest[];
  hooks: StreamHooks | undefined;
}

/** A controllable clock: the loop and the fake provider share it, so ttft and
 *  tokens/s are exact numbers instead of a race against Date.now(). */
interface Clock {
  t: number;
  now: () => number;
}

function fakeProvider(steps: Array<Partial<StreamResult>>, clock: Clock): Fake {
  const requests: ProviderRequest[] = [];
  const fake: Fake = {
    requests,
    hooks: undefined,
    provider: {
      id: "fake",
      supportsCacheBreakpoints: false,
      async stream(req, _signal, hooks) {
        requests.push(req);
        fake.hooks = hooks;
        clock.t += 400; // time to first token
        const firstTokenAt = clock.t;
        clock.t += 1000; // streaming time
        const step = steps[Math.min(requests.length - 1, steps.length - 1)];
        return result({ firstTokenAt, ...step });
      },
    },
  };
  return fake;
}

function probeTool(seen: Record<string, unknown>[]): Tool {
  return {
    name: "probe",
    description: "records its arguments",
    source: "core",
    parameters: {
      type: "object",
      properties: { n: { type: "number" } },
      required: ["n"],
    },
    run: async (args) => {
      seen.push(args);
      return { ok: true, output: `probe saw n=${String(args.n)}` };
    },
  };
}

async function harness(
  steps: Array<Partial<StreamResult>>,
  tool = probeTool([]),
) {
  const root = await mkdtemp(join(tmpdir(), "arness-loop-"));
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  const clock = { t: 1000, now: () => clock.t };
  const registry = new ToolRegistry();
  registry.register(tool);
  const fake = fakeProvider(steps, clock);
  const events: LoopEvent[] = [];
  return {
    root,
    session,
    cfg,
    registry,
    fake,
    events,
    clock,
    deps: {
      provider: fake.provider,
      session,
      registry,
      config: cfg,
      cwd: root,
      emit: (e: LoopEvent) => events.push(e),
      ledgerPath: join(root, "optimizer.jsonl"),
      systemPrompt: "you are a test harness",
      now: clock.now,
    },
  };
}

test("a turn with one tool call logs the promised event order and answers", async () => {
  const seen: Record<string, unknown>[] = [];
  const h = await harness(
    [
      { toolCalls: [TOOL_CALL], stopReason: "tool_calls" },
      { content: "done: 7", stopReason: "stop" },
    ],
    probeTool(seen),
  );
  const turn = await runTurn(h.deps, "probe the thing");

  assert.equal(turn.aborted, false);
  assert.equal(turn.steps, 2);
  assert.equal(turn.toolCalls, 1);
  assert.equal(turn.text, "done: 7");
  assert.deepEqual(
    seen,
    [{ n: 7 }],
    "the tool really ran with parsed arguments",
  );
  // the turn-level numbers cover both provider calls
  assert.equal(turn.usage.input, 200);
  assert.equal(turn.usage.output, 40);
  assert.equal(
    turn.usage.ttftMs,
    400,
    "ttft is from the turn start to the first token",
  );
  // 40 output tokens over 2.8s of provider time (2 calls x 1.4s), tool time excluded
  assert.equal(turn.usage.tokPerSec?.toFixed(2), "14.29");
  assert.equal(turn.usage.estimated, false);
  assert.deepEqual(turn.totals, {
    turns: 1,
    input: 200,
    output: 40,
    reasoning: 0,
    cachedRead: 0,
    cacheWrite: 0,
  });

  const all = h.session.eventsOf();
  assert.deepEqual(
    all.map((e) => e.kind),
    [
      "user_message",
      "assistant_message",
      "tool_call",
      "tool_result",
      "usage", // step 1
      "assistant_message",
      "usage", // step 2
      "usage", // the turn
    ],
  );
  assert.deepEqual(
    all.filter((e) => e.kind === "usage").map((e) => e.data.scope),
    ["step", "step", "turn"],
  );
  const turnEvent = all.at(-1);
  assert.equal(turnEvent?.data.input, turn.usage.input);
  assert.equal(
    turnEvent?.data.output,
    turn.usage.output,
    "the turn usage event matches the printed line",
  );
  const toolResult = h.session.eventsOf().find((e) => e.kind === "tool_result");
  assert.equal(toolResult?.data.output, "probe saw n=7");
  assert.equal(toolResult?.data.ok, true);
  assert.equal(h.fake.requests.length, 2);
  assert.equal(
    h.fake.requests[0]?.messages[0]?.role,
    "system",
    "the system prompt is the prefix",
  );
  assert.equal(
    h.fake.requests[1]?.messages.at(-1)?.role,
    "tool",
    "the tool result went back to the model",
  );
});

test("the usage event matches the printed numbers and the estimate is the optimizer's", async () => {
  const h = await harness([{ content: "hi", stopReason: "stop" }]);
  const turn = await runTurn(h.deps, "hello");

  const usage = h.session.eventsOf().find((e) => e.kind === "usage")?.data;
  assert.ok(usage);
  assert.equal(usage.scope, "step");
  assert.equal(usage.input, 100);
  assert.equal(usage.output, 20);
  assert.equal(usage.reasoning, 0);
  assert.equal(usage.estimated, false);
  assert.equal(
    usage.ttftMs,
    400,
    "ttft is measured from the step start to the first token",
  );
  assert.equal(
    Number(usage.tokPerSec).toFixed(2),
    "14.29",
    "20 output tokens over the 1.4s provider call",
  );
  assert.equal(turn.usage.input, usage.input);
  assert.equal(turn.usage.output, usage.output);
  assert.deepEqual(turn.totals, {
    turns: 1,
    input: 100,
    output: 20,
    reasoning: 0,
    cachedRead: 0,
    cacheWrite: 0,
  });

  const optimized = h.events.find((e) => e.type === "optimized");
  assert.ok(optimized && optimized.type === "optimized");
  const request = h.fake.requests[0];
  assert.ok(request);
  assert.equal(
    optimized.report.estInput,
    estimateMessages(request.messages) + estimateTools(request.tools),
  );
  assert.equal(
    usage.estInput,
    optimized.report.estInput,
    "one estimator: the log and the report agree",
  );
  // the requested model is what accounting uses; the echoed one flips mid-stream
  // and is recorded on the assistant event for display only
  assert.equal(usage.model, h.cfg.model);
  const assistant = h.session
    .eventsOf()
    .find((e) => e.kind === "assistant_message");
  assert.equal(assistant?.data.model, "fake/model");
});

test("a failing tool is a tool_result, not an exception, and the turn still finishes", async () => {
  const failing: Tool = {
    name: "probe",
    description: "always fails",
    source: "core",
    parameters: { type: "object", properties: {}, additionalProperties: true },
    run: async () => {
      throw new Error("kaboom");
    },
  };
  const h = await harness(
    [
      { toolCalls: [TOOL_CALL], stopReason: "tool_calls" },
      { content: "recovered" },
    ],
    failing,
  );
  const turn = await runTurn(h.deps, "go");
  assert.equal(turn.text, "recovered");
  const toolResult = h.session.eventsOf().find((e) => e.kind === "tool_result");
  assert.equal(toolResult?.data.ok, false);
  assert.match(String(toolResult?.data.output), /probe failed: kaboom/);
});

test("an abort mid-batch leaves every declared call with exactly one result", async () => {
  // The append-only log can never satisfy a dangling `tool_call`, so a turn that
  // dies between calls must stub the calls it never ran. Without this the branch
  // is rejected by the provider forever.
  const controller = new AbortController();
  const calls: WireToolCall[] = [1, 2, 3].map((n) => ({
    id: `call_${n}`,
    name: "probe",
    args: `{"n":${n}}`,
  }));
  const aborting: Tool = {
    name: "probe",
    description: "aborts the turn the first time it runs",
    source: "core",
    parameters: {
      type: "object",
      properties: { n: { type: "number" } },
      required: ["n"],
      additionalProperties: false,
    },
    run: async () => {
      controller.abort();
      return { ok: true, output: "ran" };
    },
  };

  const h = await harness([{ toolCalls: calls }], aborting);
  const turn = await runTurn(
    { ...h.deps, signal: controller.signal },
    "abort mid batch",
  );

  const results = h.session
    .eventsOf()
    .filter((e) => e.kind === "tool_result")
    .map((e) => String(e.data.callId));
  assert.deepEqual(
    [...results].sort(),
    ["call_1", "call_2", "call_3"],
    "every declared call has exactly one result",
  );
  const stubbed = h.session
    .eventsOf()
    .filter((e) => e.kind === "tool_result" && e.data.ok === false);
  assert.equal(stubbed.length, 2, "the two unrun calls are stubbed");
  assert.equal(turn.aborted, true);
});

test("a stream with no terminator fails the turn and stubs its calls", async () => {
  // A torn stream must not be mistaken for a finished turn, and the partial
  // tool call must not be left dangling.
  const h = await harness([
    { toolCalls: [TOOL_CALL], terminated: false, stopReason: "" },
  ]);
  const turn = await runTurn(h.deps, "torn stream");

  assert.ok(turn.error, "the turn reports an error rather than completing");
  const result = h.session.eventsOf().find((e) => e.kind === "tool_result");
  assert.equal(result?.data.ok, false);
  assert.match(String(result?.data.output), /without a terminator/);
});

test("a failing tool_call append does not stub calls that were never declared", async () => {
  // The mirror of the dangling-call bug: a `tool_result` for an id the assistant
  // message never declared makes the request invalid too, so a partially-applied
  // batch must stub only what actually landed on the log.
  const calls: WireToolCall[] = [1, 2, 3].map((n) => ({
    id: `call_${n}`,
    name: "probe",
    args: `{"n":${n}}`,
  }));
  const h = await harness([{ toolCalls: calls }]);
  let appends = 0;
  const session = new Proxy(h.session, {
    get(target, prop) {
      if (prop === "appendEvent") {
        return async (kind: string, data: Record<string, unknown>) => {
          if (kind === "tool_call") {
            appends += 1;
            if (appends === 2) throw new Error("disk full");
          }
          return target.appendEvent(kind as never, data);
        };
      }
      // Bind to the target. Methods invoked through the proxy would run with
      // `this` = proxy, and the class's `#private` fields reject any receiver
      // that is not a real instance.
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as typeof h.session;

  await runTurn({ ...h.deps, session }, "partial batch").catch(() => undefined);

  const ids = h.session
    .eventsOf()
    .filter((e) => e.kind === "tool_result")
    .map((e) => String(e.data.callId));
  assert.deepEqual(
    ids,
    ["call_1"],
    "only the call whose tool_call landed may have a result",
  );
});

test("a throwing emit subscriber cannot leave a dangling tool_call", async () => {
  // The reviewer's point: the previous abort test passes even without the
  // `finally`, because it aborts inside the tool. This one throws from a
  // subscriber, which is the reason the `finally` exists.
  const calls: WireToolCall[] = [1, 2].map((n) => ({
    id: `call_${n}`,
    name: "probe",
    args: `{"n":${n}}`,
  }));
  const h = await harness([{ toolCalls: calls }]);
  const deps = {
    ...h.deps,
    emit: (e: LoopEvent) => {
      if (e.type === "tool_call") throw new Error("subscriber blew up");
      h.events.push(e);
    },
  };

  // Whatever surfaces, the log must be self-consistent.
  await runTurn(deps, "hostile subscriber").catch(() => undefined);

  const ids = h.session
    .eventsOf()
    .filter((e) => e.kind === "tool_result")
    .map((e) => String(e.data.callId));
  assert.deepEqual(
    [...ids].sort(),
    ["call_1", "call_2"],
    "every declared call is stubbed despite the throw",
  );
});

test("an aborted turn appends an event and does not throw", async () => {
  const controller = new AbortController();
  controller.abort();
  const h = await harness([{ content: "never" }]);
  const turn = await runTurn(
    { ...h.deps, signal: controller.signal },
    "interrupted",
  );
  assert.equal(turn.aborted, true);
  const kinds = h.session.eventsOf().map((e) => e.kind);
  assert.deepEqual(
    kinds,
    ["user_message", "error"],
    "an abort before the first step has no usage to record",
  );
  assert.equal(h.session.eventsOf()[1]?.data.reason, "aborted");
  assert.equal(h.fake.requests.length, 0);
  const aborted = h.events.find((e) => e.type === "aborted");
  assert.ok(aborted);
});

test("a stream that reports abort mid-turn is handled the same way", async () => {
  const h = await harness([{ content: "partial", aborted: true }]);
  const turn = await runTurn(h.deps, "cut short");
  assert.equal(turn.aborted, true);
  assert.equal(h.session.eventsOf().at(-1)?.kind, "error");
  assert.equal(
    h.events.some((e) => e.type === "usage"),
    true,
    "the partial usage is still accounted",
  );
});

test("every turn writes one ledger row with the prefix hash", async () => {
  const h = await harness([{ content: "hi" }]);
  await runTurn(h.deps, "hello");
  await runTurn(h.deps, "again");
  const rows = await readLedger(join(h.root, "optimizer.jsonl"));
  assert.equal(rows.length, 2);
  const first = rows[0];
  const second = rows[1];
  assert.ok(first && second);
  assert.match(first.stablePrefixHash, /^[0-9a-f]{64}$/);
  assert.equal(first.sessionId, h.session.id);
  assert.equal(first.branchId, "main");
  assert.equal(first.messages >= 2, true);
  assert.equal(
    second.estInput > first.estInput,
    true,
    "the second request carries the first turn",
  );
});

test("optimizer options come from config, including the per-model limits", async () => {
  const h = await harness([{ content: "hi" }]);
  h.cfg.model = "vendor/claude-sonnet-4";
  const turn = await runTurn(h.deps, "hello");
  const optimized = h.events.find((e) => e.type === "optimized");
  assert.ok(optimized && optimized.type === "optimized");
  assert.equal(
    optimized.report.maxTokens,
    64_000,
    "claude max output, resolved per model",
  );
  assert.equal(
    turn.usage.model,
    "vendor/claude-sonnet-4",
    "the config model is what we ask for",
  );
});

test("a fork continues with the parent's prefix intact", async () => {
  const h = await harness([{ content: "first answer" }]);
  await runTurn(h.deps, "first question");
  const head = h.session.branch().headEventId;
  assert.ok(head);
  await h.session.forkBranch(head);
  await runTurn(h.deps, "second question");
  const requests = h.fake.requests;
  assert.equal(requests.length, 2);
  const a = requests[0]?.messages ?? [];
  const b = requests[1]?.messages ?? [];
  assert.deepEqual(
    b.slice(0, a.length),
    a,
    "the forked request repeats the parent's prefix byte for byte",
  );
});
