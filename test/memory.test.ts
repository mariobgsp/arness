/**
 * Memory capability: budget enforcement, the frozen snapshot, drift, adopt.
 *
 * The load-bearing property is cache safety — a mid-session write must leave
 * the composed system prompt byte-identical, because a per-turn re-read would
 * flip `systemHash` and raise a cache-break notice every time the model
 * remembered something. Every test here uses a temp dir: the real store under
 * ~/.local/state/arness/ is never touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadConfig,
  type ArnessConfig,
  type MemoryConfig,
} from "../src/core/config.ts";
import { openSession, type Session } from "../src/core/session.ts";
import { loadSkills } from "../src/core/skills.ts";
import { assembleSystemPrompt } from "../src/core/system-prompt.ts";
import { parseSlash, runLocal } from "../src/core/commands.ts";
import { runTurn } from "../src/core/loop.ts";
import { estimateTokens } from "../src/core/tokens.ts";
import { readLedger } from "../src/optimizer/report.ts";
import { ToolRegistry, type ToolContext } from "../src/tools/registry.ts";
import {
  MEMORY_CHAR_CAP,
  MEMORY_MAX_FAILURES,
  MEMORY_MAX_TOKENS,
  parseStore,
  renderMemoryBlock,
  startMemoryCapability,
  type MemoryManager,
} from "../src/capabilities/memory.ts";
import { composeSystemPrompt, memoryDir } from "../src/main.ts";
import type {
  Provider,
  ProviderRequest,
  StreamResult,
} from "../src/providers/types.ts";

const CTX: ToolContext = { cwd: "/" };

interface Fixture {
  root: string;
  dir: string;
  session: Session;
  cfg: ArnessConfig;
  cfgMemory: MemoryConfig;
  registry: ToolRegistry;
  memory: MemoryManager;
  store: (target?: "memory" | "user") => string;
}

async function fixture(
  overrides: Partial<MemoryConfig> = {},
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "arness-memory-"));
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  const cfgMemory = { ...cfg.memory, ...overrides };
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  const registry = new ToolRegistry();
  const dir = join(root, "memory");
  const memory = await startMemoryCapability(cfgMemory, registry, {
    session,
    dir,
  });
  return {
    root,
    dir,
    session,
    cfg,
    cfgMemory,
    registry,
    memory,
    store: (target = "memory") =>
      join(dir, target === "user" ? "USER.md" : "MEMORY.md"),
  };
}

function add(
  f: Fixture,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; output: string }> {
  return f.registry.run("memory_add", args, CTX);
}

test("facts survive a session reopen, with provenance persisted", async () => {
  const f = await fixture();
  const added = await add(f, {
    target: "memory",
    title: "build",
    text: "node --run verify is the gate before any commit",
  });
  assert.equal(added.ok, true);
  assert.equal(f.memory.facts("memory").length, 1);

  // This session's injected block is frozen at start: it does NOT contain a
  // fact stored during the session (that is the cache-safety property).
  assert.equal(f.memory.snapshot(), "");

  // A new session reads the same file back.
  const reopened = await startMemoryCapability(
    f.cfgMemory,
    new ToolRegistry(),
    {
      session: f.session,
      dir: f.dir,
    },
  );
  const facts = reopened.facts("memory");
  assert.equal(facts.length, 1);
  assert.equal(facts[0]?.title, "build");
  assert.match(reopened.snapshot(), /node --run verify is the gate/);
  assert.equal(facts[0]?.provenance?.session, f.session.id);
  assert.equal(facts[0]?.provenance?.branch, f.session.currentBranchId);
  assert.equal(facts[0]?.provenance?.tool, "memory_add");
  const raw = await readFile(f.store(), "utf8");
  assert.match(raw, /<!-- arness: session=/);
});

test("over-cap add is refused, writes nothing, and hands back the entries", async () => {
  const f = await fixture();
  const big = "x".repeat(2000);
  assert.equal((await add(f, { target: "memory", text: big })).ok, true);
  const before = await readFile(f.store(), "utf8");
  const over = await add(f, { target: "memory", text: "y".repeat(400) });
  assert.equal(over.ok, false);
  assert.match(over.output, /over the 2200 cap/);
  assert.match(over.output, /merge the entries below/);
  assert.match(over.output, /nothing was written/);
  assert.equal(await readFile(f.store(), "utf8"), before, "file untouched");
  assert.equal(f.memory.facts("memory").length, 1);

  // user has its own, smaller cap
  const userOver = await add(f, { target: "user", text: "z".repeat(1400) });
  assert.equal(userOver.ok, false);
  assert.match(userOver.output, /over the 1375 cap/);
});

test("exact-duplicate adds are rejected", async () => {
  const f = await fixture();
  const args = {
    target: "memory",
    title: "tabs",
    text: "this repo indents with two spaces",
  };
  assert.equal((await add(f, args)).ok, true);
  const again = await add(f, args);
  assert.equal(again.ok, false);
  assert.match(again.output, /already stored/);
  assert.equal(f.memory.facts("memory").length, 1);
});

test("replace and remove work by title; the failure cap bounds one turn", async () => {
  const f = await fixture();
  await add(f, { target: "memory", title: "gate", text: "run the tests" });
  const replaced = await f.registry.run(
    "memory_replace",
    { target: "memory", title: "gate", text: "run typecheck + tests + names" },
    CTX,
  );
  assert.equal(replaced.ok, true);
  assert.match(replaced.output, /run typecheck \+ tests \+ names/);

  for (let i = 0; i < MEMORY_MAX_FAILURES; i += 1) {
    const bad = await f.registry.run(
      "memory_remove",
      { target: "memory", title: "not-there" },
      CTX,
    );
    assert.equal(bad.ok, false);
  }
  const capped = await f.registry.run(
    "memory_remove",
    { target: "memory", title: "not-there" },
    CTX,
  );
  assert.match(capped.output, /failed in a row this turn/);
  // The cap is per-turn: the host clears it, and then a real write lands again.
  f.memory.newTurn();
  const ok = await add(f, {
    target: "memory",
    title: "cap",
    text: "cleared per turn",
  });
  assert.equal(ok.ok, true);
});

test("a torn or hand-edited store does not throw and loses nothing", async () => {
  const f = await fixture();
  await mkdir(f.dir, { recursive: true });
  await writeFile(
    f.store(),
    [
      "stray note with no heading",
      "",
      "## kept",
      "a fact worth keeping",
      "",
    ].join("\n"),
  );
  const reopened = await startMemoryCapability(
    f.cfgMemory,
    new ToolRegistry(),
    {
      session: f.session,
      dir: f.dir,
    },
  );
  assert.equal(reopened.facts("memory").length, 2);
  assert.match(reopened.snapshot(), /stray note with no heading/);
  assert.match(reopened.snapshot(), /a fact worth keeping/);
  const registry = new ToolRegistry();
  const live = await startMemoryCapability(f.cfgMemory, registry, {
    session: f.session,
    dir: f.dir,
  });
  assert.equal(
    (
      await registry.run(
        "memory_add",
        { target: "memory", text: "new fact" },
        CTX,
      )
    ).ok,
    true,
  );
  const raw = await readFile(f.store(), "utf8");
  assert.match(raw, /stray note with no heading/);
  assert.match(raw, /a fact worth keeping/);
  assert.match(raw, /new fact/);
  assert.equal(
    live.facts("memory").length,
    3,
    "the live store took the new fact",
  );
  assert.match(live.snapshot(), /## Memory \(2 facts\)/);
  assert.ok(!live.snapshot().includes("new fact"), "snapshot stays frozen");
});

test("an unreadable store is an error, never treated as empty", async () => {
  const f = await fixture();
  await mkdir(f.dir, { recursive: true });
  await mkdir(f.store(), { recursive: true }); // MEMORY.md as a directory
  const registry = new ToolRegistry();
  await startMemoryCapability(f.cfgMemory, registry, {
    session: f.session,
    dir: f.dir,
  });
  const write = await registry.run(
    "memory_add",
    { target: "memory", text: "hi" },
    CTX,
  );
  assert.equal(write.ok, false);
  assert.match(write.output, /unreadable/);
  const list = await registry.run("memory_list", {}, CTX);
  assert.equal(list.ok, false);
  assert.match(list.output, /unreadable/);
});

test("drift guard: an external edit is never blind-rewritten", async () => {
  const f = await fixture();
  await add(f, {
    target: "memory",
    title: "mine",
    text: "written by the tool",
  });
  await writeFile(
    f.store(),
    `${await readFile(f.store(), "utf8")}\n## human\nhand written, keep me\n`,
  );
  const drifted = await add(f, {
    target: "memory",
    title: "next",
    text: "should refuse",
  });
  assert.equal(drifted.ok, false);
  assert.match(drifted.output, /changed outside arness/);
  assert.match(drifted.output, /\.bak/);
  const backup = await readFile(`${f.store()}.bak`, "utf8");
  assert.match(backup, /hand written, keep me/);
  assert.match(await readFile(f.store(), "utf8"), /hand written, keep me/);

  // After the refusal, the human's version is the baseline, so the retry lands.
  const retry = await add(f, {
    target: "memory",
    title: "next",
    text: "lands now",
  });
  assert.equal(retry.ok, true);
  const raw = await readFile(f.store(), "utf8");
  assert.match(raw, /hand written, keep me/);
  assert.match(raw, /lands now/);
});

test("adopt is off by default and only imports when configured", async () => {
  const f = await fixture();
  const foreign = join(f.root, "FOREIGN.md");
  await writeFile(foreign, "## imported\na fact from a store I already keep\n");
  const plain = await fixture();
  assert.deepEqual(plain.cfgMemory.adopt, []);
  assert.equal(plain.memory.snapshot(), "");

  const adopting = await fixture({
    adopt: [{ name: "memory", path: foreign, mode: "read" }],
  });
  assert.match(
    adopting.memory.snapshot(),
    /a fact from a store I already keep/,
  );
  assert.match(
    await readFile(adopting.store(), "utf8"),
    /a fact from a store I already keep/,
  );
  assert.equal(
    await readFile(foreign, "utf8"),
    "## imported\na fact from a store I already keep\n",
    "the source store is read-only to arness",
  );
});

test("memory tools register and unregister", async () => {
  const f = await fixture();
  for (const name of [
    "memory_add",
    "memory_replace",
    "memory_remove",
    "memory_list",
  ])
    assert.ok(f.registry.has(name), `${name} registered`);
  f.memory.stop();
  for (const name of [
    "memory_add",
    "memory_replace",
    "memory_remove",
    "memory_list",
  ])
    assert.ok(!f.registry.has(name), `${name} removed`);
});

test("/memory shows the facts, the count, and the budget used", async () => {
  const f = await fixture();
  await add(f, { target: "memory", title: "gate", text: "node --run verify" });
  await add(f, {
    target: "user",
    title: "lang",
    text: "answers in Indonesian",
  });
  const deps = {
    session: f.session,
    themeMode: () => "dark" as const,
    setThemeMode: () => {},
    memoryReport: () => f.memory.report(),
  };
  const out = (await runLocal(parseSlash("/memory")!, deps)).output;
  assert.match(out, /memory: 1 fact/);
  assert.match(out, /user: 1 fact/);
  assert.match(out, /\/2200 chars/);
  assert.match(out, /\/1375 chars/);
  assert.match(out, /node --run verify/);
  assert.match(out, /answers in Indonesian/);
  assert.match(
    out,
    new RegExp(`/${MEMORY_MAX_TOKENS} tokens, frozen at session start`),
  );
  await assert.rejects(
    runLocal(parseSlash("/memory")!, {
      session: f.session,
      themeMode: () => "dark" as const,
      setThemeMode: () => {},
    }),
    /no memory store loaded/,
  );
});

test("the injection block is clamped to the token budget, visibly", () => {
  const entries = Array.from({ length: 200 }, (_, i) => ({
    target: "memory" as const,
    title: `n${i}`,
    text: `${"w".repeat(40)} ${i}`,
    provenance: null,
  }));
  const block = renderMemoryBlock(entries);
  assert.ok(estimateTokens(block) <= MEMORY_MAX_TOKENS + 40, "clamped");
  assert.match(block, /more, over the memory token budget/);
  assert.ok(block.length < entries.length * 50, "nothing unbounded gets in");
});

test("frozen snapshot: a mid-session write leaves the composed prompt byte-identical", async () => {
  const f = await fixture();
  // Seed on disk, then start the session: facts stored BEFORE the session are
  // the ones the frozen block carries.
  await mkdir(f.dir, { recursive: true });
  await writeFile(f.store(), "## first\nthe first fact\n");
  const registry = new ToolRegistry();
  const memory = await startMemoryCapability(f.cfgMemory, registry, {
    session: f.session,
    dir: f.dir,
  });
  const addFact = (args: Record<string, unknown>) =>
    registry.run("memory_add", args, CTX);

  const skills = await loadSkills("/no-such-skills-dir", f.root);
  const prompt = await composeSystemPrompt(f.cfg, skills, memory.snapshot());
  assert.match(prompt, /## Memory \(1 facts\)/);
  assert.match(prompt, /the first fact/);
  assert.match(prompt, /## Skills \(\d+\)/);

  // Two turns through the real loop with the same frozen string. The fake
  // provider records the system message it was handed, per turn.
  const requests: ProviderRequest[] = [];
  const provider: Provider = {
    id: "recording",
    supportsCacheBreakpoints: false,
    async stream(req: ProviderRequest): Promise<StreamResult> {
      requests.push(req);
      return {
        content: "ok",
        reasoning: "",
        toolCalls: [],
        usage: {
          input: 10,
          output: 2,
          total: 12,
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
        terminated: true,
        aborted: false,
      };
    },
  };
  const ledgerPath = join(f.root, "optimizer.jsonl");
  const deps = {
    provider,
    session: f.session,
    registry,
    config: f.cfg,
    cwd: f.cfg.cwd,
    systemPrompt: prompt,
    ledgerPath,
  };

  await runTurn(deps, "turn one");
  // A memory write lands on disk mid-session...
  const wrote = await addFact({
    target: "memory",
    title: "second",
    text: "written mid-session",
  });
  assert.equal(wrote.ok, true);
  memory.newTurn();
  await runTurn(deps, "turn two");

  const system = (n: number): string => {
    const msg = requests[n]?.messages.find((m) => m.role === "system");
    assert.ok(msg, `turn ${n} had a system message`);
    return msg.content;
  };
  assert.equal(system(0), prompt);
  assert.strictEqual(system(1), system(0));

  // ...and the snapshot really is frozen: the disk moved, the prompt did not.
  assert.match(await readFile(f.store(), "utf8"), /written mid-session/);
  assert.ok(!prompt.includes("written mid-session"));
  assert.equal(memory.facts("memory").length, 2);

  // A NEW session does see it, which is what makes the property non-vacuous:
  // a per-turn re-read would have changed the prefix exactly like this.
  const fresh = await startMemoryCapability(f.cfgMemory, new ToolRegistry(), {
    session: f.session,
    dir: f.dir,
  });
  const freshPrompt = await composeSystemPrompt(
    f.cfg,
    skills,
    fresh.snapshot(),
  );
  assert.notEqual(freshPrompt, prompt);
  assert.match(freshPrompt, /written mid-session/);

  // The optimizer's own view agrees: the head is stable across the two turns,
  // and the memory cost is inside the tracked system stage rather than asserted.
  const rows = await readLedger(ledgerPath);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.systemHash, rows[1]?.systemHash);
  const stage = rows[1]?.stages.find((s) => s.name === "system");
  assert.ok(stage, "memory rides in the tracked system stage");
  assert.ok(stage.changed);
  const block = renderMemoryBlock(
    parseStore(await readFile(f.store(), "utf8"), "memory"),
  );
  assert.ok(
    stage.bytesAfter > block.length,
    "system stage is priced at least as large as the injected block",
  );
});

// The budget constants are the contract the model is held to; assert them here
// so a silent edit to either one is a test failure, not a surprise.
test("locked caps", () => {
  assert.equal(MEMORY_CHAR_CAP, 2200);
  assert.equal(MEMORY_MAX_FAILURES, 3);
});
