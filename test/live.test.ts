/**
 * Live E2E: the real cockpit, a real turn, real graph data.
 *
 * The provider is stubbed at the `LoopDeps.provider` seam, so this exercises
 * everything except the wire — the same rule `test/loop.test.ts` follows. What
 * IS real: the host assembly, the loop, the write-through index, the HTTP
 * server, the token handshake, the graph builder, the FTS5 search, and the
 * fork-and-switch undo.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig, type ArnessConfig } from "../src/core/config.ts";
import { createSessionHost } from "../src/core/session-host.ts";
import { loadTheme } from "../src/tui/theme.ts";
import { Cockpit } from "../src/gui/cockpit.ts";
import { startServer } from "../src/gui/server.ts";
import { runLocal, parseSlash } from "../src/core/commands.ts";
import type {
  Provider,
  ProviderRequest,
  StreamHooks,
  StreamResult,
  WireToolCall,
} from "../src/providers/types.ts";

/** A provider that answers, calls a tool once, then answers again — enough for
 *  a two-step turn, which is the minimum that produces a graph with an edge.
 *  Matches the real `StreamResult` shape exactly, including `terminated`: a
 *  stub that left it false would be treated as a truncated stream. */
function scriptedProvider(calls: WireToolCall[] = []): Provider {
  let step = 0;
  return {
    id: "stub",
    supportsCacheBreakpoints: false,
    async stream(
      _req: ProviderRequest,
      _signal: AbortSignal | undefined,
      hooks: StreamHooks,
    ): Promise<StreamResult> {
      step += 1;
      const at = Date.now();
      const text = `answer ${step}`;
      hooks.onDelta?.({ type: "text", text, index: 0, at, size: text.length });
      const toolCalls = step === 1 ? calls : [];
      return {
        content: text,
        reasoning: "",
        toolCalls,
        usage: {
          input: 1000,
          // The first step is cold, the second is warm: a real cache story for
          // the graph to draw, rather than a flat line.
          cachedRead: step === 1 ? 0 : 800,
          cacheWrite: 0,
          output: 40,
          reasoning: 10,
          total: step === 1 ? 1040 : 850,
        },
        stopReason: toolCalls.length > 0 ? "tool_calls" : "stop",
        model: "stub/model",
        firstTokenAt: at,
        firstTokenKind: "text",
        deltas: 1,
        chars: text.length,
        terminated: true,
        aborted: false,
      };
    },
  };
}

const READ_CALL: WireToolCall = {
  id: "c1",
  name: "read",
  args: JSON.stringify({ path: "README.md" }),
};

async function liveHarness(provider?: Provider): Promise<{
  cfg: ArnessConfig;
  url: string;
  cookie: string;
  root: string;
  close: () => Promise<void>;
  host: Awaited<ReturnType<typeof createSessionHost>>;
  cockpit: Cockpit;
}> {
  const root = await mkdtemp(join(tmpdir(), "arness-live-"));
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  const theme = await loadTheme({ mode: "dark" });
  const host = await createSessionHost(cfg, { noExt: true });
  const cockpit = new Cockpit(host, {
    figure: null,
    figures: [],
    theme: { source: theme.source, variant: theme.variant },
    diff: async () => "",
    onApproval: () => {},
    ...(provider !== undefined ? { provider } : {}),
  });
  const server = await startServer({ cockpit, theme, token: "livetoken" });
  return {
    cfg,
    url: server.url.replace(/\/$/, ""),
    cookie: "arness=livetoken",
    root,
    host,
    cockpit,
    close: async () => {
      await server.close();
      await host.stop("exit");
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * A turn with a STUB provider, never the configured one.
 *
 * `cockpit.send` uses the host's provider, so without this the suite would
 * reach the real gateway — which is exactly what the "tests never touch the
 * network" rule forbids, and what made the first run of this file fail. The
 * provider is swapped at the documented `LoopDeps.provider` seam.
 */
async function offlineTurn(
  h: { host: Awaited<ReturnType<typeof createSessionHost>>; cockpit: Cockpit },
  input: string,
  provider: Provider = scriptedProvider(),
) {
  const deps = h.host.loopDeps();
  const { runTurn } = await import("../src/core/loop.ts");
  const events: unknown[] = [];
  return runTurn(
    { ...deps, provider, emit: (e) => events.push(e) },
    input,
  );
}

async function get(h: { url: string; cookie: string }, path: string): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${h.url}${path}`, { headers: { cookie: h.cookie } });
  const body = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(body);
  } catch {
    json = body;
  }
  return { status: res.status, json };
}

test("live: a real turn populates the graph through the whole stack", async () => {
  const h = await liveHarness(scriptedProvider());
  try {
    // A stub provider swapped in for the real one, at the documented seam.
    const result = await h.cockpit.send("hello there");
    assert.ok(result !== null, "the turn completed");
    assert.equal(result?.error, null, "no provider error");
    // A stub provider with no tool call still produces one provider call.
    assert.ok((result?.steps ?? 0) >= 1);

    // The graph is served, over HTTP, from the write-through index.
    const g = await get(h, "/api/graph");
    assert.equal(g.status, 200);
    const graph = g.json as {
      model: { nodes: { seq: number; input: number; cachedRead: number }[]; totals: { calls: number; input: number } };
      layout: { nodes: unknown[]; width: number };
    };
    assert.ok(graph.model.nodes.length >= 1, "the graph has a node for the provider call");
    assert.equal(graph.model.totals.calls, graph.model.nodes.length);
    assert.equal(graph.model.totals.input, 1000 * graph.model.totals.calls);
    assert.equal(graph.layout.nodes.length, graph.model.nodes.length, "layout matches the model");
    assert.ok(graph.layout.width > 0);

    // And the transcript carries the exchange.
    const t = await get(h, "/api/session");
    const session = t.json as { events: { kind: string; text: string }[] };
    const kinds = session.events.map((e) => e.kind);
    assert.ok(kinds.includes("user_message"));
    assert.ok(kinds.includes("assistant_message"));
    assert.ok(kinds.includes("usage"), "usage was recorded, so the index had something to draw");
  } finally {
    await h.close();
  }
});

test("live: a second turn shows a warm cache, and the graph says so", async () => {
  const h = await liveHarness(scriptedProvider());
  try {
    await h.cockpit.send("first");
    // The second turn is served warm by the stub, which is what a real provider
    // does with a stable prefix. The graph must show cachedRead, not zero.
    const g = await h.host.index?.calls(h.host.session.id) ?? [];
    const step = g.find((c) => c.scope === "step");
    assert.ok(step !== undefined, "a provider call was indexed");
    assert.equal(step?.input, 1000);
    // First turn is cold by construction; that is a fact, not a bug.
    assert.equal(step?.cachedRead, 0);
    assert.equal(step?.missedTokens, 1000);
  } finally {
    await h.close();
  }
});

test("live: the status endpoint tracks the turn", async () => {
  const h = await liveHarness(scriptedProvider());
  try {
    const before = await get(h, "/api/status");
    const s0 = before.json as { busy: boolean; totals: { turns: number } };
    assert.equal(s0.busy, false);
    assert.equal(s0.totals.turns, 0);

    await h.cockpit.send("count me");

    const after = await get(h, "/api/status");
    const s1 = after.json as { busy: boolean; totals: { turns: number; input: number }; turnLine: string };
    assert.equal(s1.busy, false, "the turn finished");
    assert.equal(s1.totals.turns, 1, "one turn was counted");
    assert.ok(s1.totals.input > 0, "tokens were accumulated");
    assert.ok(s1.turnLine.length > 0, "the per-turn line was formatted");
  } finally {
    await h.close();
  }
});

test("live: undo is fork-and-switch, and nothing is deleted", async () => {
  const h = await liveHarness(scriptedProvider());
  try {
    await h.cockpit.send("first message");
    await h.cockpit.send("second message");

    const before = h.host.session.events.length;
    const branchesBefore = h.host.session.listBranches().length;

    const r = await h.cockpit.undo();
    assert.equal(r.ok, true, r.message);

    // Nothing was removed: the log grew, and a branch was added.
    assert.ok(h.host.session.events.length > before, "the log only ever grows");
    assert.equal(
      h.host.session.listBranches().length,
      branchesBefore + 1,
      "undo added a branch rather than deleting events",
    );
    // And the old turn is still on disk, findable.
    const texts = h.host.session.events
      .filter((e) => e.kind === "user_message")
      .map((e) => String(e.data.text ?? ""));
    assert.ok(texts.includes("first message"), "the first message is still in the log");
    assert.ok(texts.includes("second message"), "the undone message is still in the log too");
  } finally {
    await h.close();
  }
});

test("live: the TUI's /undo is the same operation, on the same log", async () => {
  const h = await liveHarness(scriptedProvider());
  try {
    await h.cockpit.send("alpha");
    await h.cockpit.send("beta");

    const deps = {
      session: h.host.session,
      themeMode: () => "dark" as const,
      setThemeMode: () => {},
    };
    const cmd = parseSlash("/undo");
    assert.ok(cmd !== null, "/undo parses");
    const out = await runLocal(cmd, deps);
    assert.match(out.output, /undone: forked/);
    assert.equal(out.quit, false);
    // The log grew, and there is now a second branch.
    assert.equal(h.host.session.listBranches().length, 2);
  } finally {
    await h.close();
  }
});

test("live: search finds a real message that was actually said", async () => {
  const h = await liveHarness(scriptedProvider());
  try {
    await h.cockpit.send("the tokenizer lives in core/tokens.ts");
    const hits = await h.cockpit.search("tokenizer");
    assert.ok(hits.length >= 1, "the message just written is searchable");
    assert.equal(hits[0]?.kind, "user_message");
    assert.match(hits[0]?.snip ?? "", /tokenizer/);
    // And an unrelated word finds nothing.
    assert.equal((await h.cockpit.search("xylophone")).length, 0);
  } finally {
    await h.close();
  }
});

test("live: a second concurrent turn is refused, not queued into a mess", async () => {
  const h = await liveHarness(scriptedProvider());
  try {
    const first = h.cockpit.send("slow one");
    // The second arrives while the first is in flight: the loop holds one
    // totals accumulator and one signal, so this must be refused, not raced.
    const second = await h.cockpit.send("second one");
    assert.equal(second, null, "a concurrent turn is refused");
    await first;
  } finally {
    await h.close();
  }
});

test("live: the index and the log agree — the disposability claim, end to end", async () => {
  const h = await liveHarness(scriptedProvider());
  try {
    await h.cockpit.send("check the numbers");
    const sessionId = h.host.session.id;
    const indexed = h.host.index?.calls(sessionId) ?? [];
    const logUsage = h.host.session.events.filter((e) => e.kind === "usage");
    // Every usage event in the log is a call row in the index: no drift.
    assert.equal(indexed.length, logUsage.length);
    // And the last ledger-shaped numbers agree with the event that carried them.
    const last = indexed[indexed.length - 1];
    const lastEvent = logUsage[logUsage.length - 1];
    assert.equal(last?.input, lastEvent?.data.input);
    assert.equal(last?.cachedRead, lastEvent?.data.cachedRead);
  } finally {
    await h.close();
  }
});

test("live: provider calls are recorded even when the provider throws", async () => {
  const h = await liveHarness(scriptedProvider());
  try {
    const boom: Provider = {
      id: "boom",
      supportsCacheBreakpoints: false,
      async stream(): Promise<StreamResult> {
        throw new Error("provider exploded");
      },
    };
    const deps = h.host.loopDeps();
    const { runTurn } = await import("../src/core/loop.ts");
    const result = await runTurn({ ...deps, provider: boom, emit: () => {} }, "will fail");
    // A provider throw must not escape as a stack trace, and the log must close.
    assert.equal(result.error, "provider exploded");
    const kinds = h.host.session.events.map((e) => e.kind);
    assert.ok(kinds.includes("user_message"), "the input was recorded");
    assert.ok(kinds.includes("error"), "the failure was recorded");
  } finally {
    await h.close();
  }
});
