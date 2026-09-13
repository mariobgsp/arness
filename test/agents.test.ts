import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadConfig } from "../src/core/config.ts";
import { openSession } from "../src/core/session.ts";
import { createOpenAIProvider } from "../src/providers/openai.ts";
import {
  startAgentCapability,
  stopAgentCapability,
  loadRoles,
  parseRoleFile,
  filterChildTools,
  DEPTH_VAR,
  type AgentChildInput,
} from "../src/capabilities/agents.ts";
import type { Tool } from "../src/tools/registry.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "fixtures", "fake-child-agent.mjs");
const execFileAsync = promisify(execFile);

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "arness-agents-"));
  const dirs = {
    configDir: join(root, "config"),
    stateDir: join(root, "state"),
  };
  const config = await loadConfig({ env: {}, cwd: root, dirs });
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  const provider = createOpenAIProvider({
    baseUrl: config.baseUrl,
    apiKey: "x",
  });
  return { root, config, session, provider };
}

/** Pids of every fixture child this file has spawned, each mapped to a promise
 *  that settles when the child is reaped ('close' fires only once the process
 *  is gone). Gives a test the real completion signal instead of a guessed
 *  delay, and lets the orphan check look at its own children only. */
const spawnedChildren = new Map<number, Promise<void>>();

/** Piped-JSON child double: writes the input to the fixture's stdin, reads one
 *  JSON line back. Aborts (task timeout or caller cancel) SIGKILLs the fixture,
 *  so a hanging child leaves no orphan. `onSpawn` reports the pid (or -1) as
 *  soon as the child is started, which is also the moment the capability has
 *  finished registering its own timeout timer. */
function fixtureChild(
  modes: string[] = [],
  onSpawn?: (pid: number) => void,
): (input: AgentChildInput) => Promise<string> {
  return (input) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [fixture, ...modes], {
        stdio: ["pipe", "pipe", "ignore"],
      });
      const pid = child.pid ?? -1;
      if (pid > 0)
        spawnedChildren.set(
          pid,
          new Promise<void>((reaped) => child.on("close", () => reaped())),
        );
      onSpawn?.(pid);
      let out = "";
      let settled = false;
      const done = (fn: () => void): void => {
        if (!settled) {
          settled = true;
          fn();
        }
      };
      const onAbort = (): void => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        done(() => reject(new Error("aborted")));
      };
      input.signal.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (c: Buffer) => {
        out += c.toString("utf8");
      });
      child.on("error", (err) => {
        input.signal.removeEventListener("abort", onAbort);
        done(() => reject(err));
      });
      child.on("close", (code) => {
        input.signal.removeEventListener("abort", onAbort);
        if (input.signal.aborted) {
          done(() => reject(new Error("aborted")));
          return;
        }
        if (code !== 0) {
          done(() => reject(new Error(`fixture exit ${code}`)));
          return;
        }
        done(() => resolve(out));
      });
      child.stdin.write(
        JSON.stringify({ prompt: input.prompt, role: input.role.name }),
      );
      child.stdin.end();
    });
}

/** Waits until `pid` is reaped — the completion signal the orphan assertion
 *  actually depends on. Bounded, so a child that is never killed fails the test
 *  with its pid instead of hanging the run. */
async function reaped(pid: number, ms = 2000): Promise<boolean> {
  const gone = spawnedChildren.get(pid);
  if (!gone) return true;
  return Promise.race([
    gone.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), ms)),
  ]);
}

/** `ps` lines for the given pids, and only those. Matching the fixture name
 *  across the whole process table made this test fail on a fixture leaked by
 *  any other process (a killed run, a concurrent suite) — and even on a shell
 *  whose command line merely spelled the fixture path. Whether a child this run
 *  started survived is a question about its own pids. */
async function orphans(...pids: number[]): Promise<string> {
  const want = new Set(pids.filter((p) => p > 0));
  if (want.size === 0) return "";
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid,args"]);
    return stdout
      .split("\n")
      .filter((l) => want.has(Number(l.trim().split(/\s+/)[0])))
      .join("\n");
  } catch {
    return "";
  }
}

test("parent task returns a child JSON summary", async () => {
  const h = await harness();
  const registry = new ToolRegistry();
  const mgr = await startAgentCapability(h.config.agents, registry, {
    session: h.session,
    provider: h.provider,
    config: h.config,
    cwd: h.root,
    runChild: fixtureChild([]),
  });
  const out = await registry.run(
    "task",
    { description: "say hi", prompt: "hello parent" },
    { cwd: h.root },
  );
  assert.equal(out.ok, true);
  assert.match(
    out.output,
    /\[untrusted agent: explore depth 1 fetched .*\[\/untrusted\]/s,
  );
  assert.match(out.output, /child summary for role=explore/);
  const meta = out.meta as { role: string; depth: number };
  assert.equal(meta.role, "explore");
  assert.equal(meta.depth, 1);
  await stopAgentCapability(mgr);
});

test("a child calling task gets a hidden-tool error, never a spawn", async () => {
  const prev = process.env[DEPTH_VAR];
  process.env[DEPTH_VAR] = "1";
  try {
    const h = await harness();
    const registry = new ToolRegistry();
    const mgr = await startAgentCapability(h.config.agents, registry, {
      session: h.session,
      provider: h.provider,
      config: h.config,
      cwd: h.root,
      runChild: fixtureChild([]),
    });
    assert.equal(registry.has("task"), false);
    const out = await registry.run(
      "task",
      { description: "x", prompt: "y" },
      { cwd: h.root },
    );
    assert.equal(out.ok, false);
    assert.match(out.output, /unknown tool: task/);
    await stopAgentCapability(mgr);
  } finally {
    if (prev === undefined) delete process.env[DEPTH_VAR];
    else process.env[DEPTH_VAR] = prev;
  }
});

test("--hang times out to ok:false with no orphan", async () => {
  const h = await harness();
  const registry = new ToolRegistry();
  let pid = -1;
  const mgr = await startAgentCapability(h.config.agents, registry, {
    session: h.session,
    provider: h.provider,
    config: h.config,
    cwd: h.root,
    runChild: fixtureChild(["--hang"], (p) => {
      pid = p;
    }),
  });
  const out = await registry.run(
    "task",
    { description: "hang", prompt: "never reply", timeoutMs: 500 },
    { cwd: h.root },
  );
  assert.equal(out.ok, false);
  assert.match(out.output, /timed out after 500ms/);
  await stopAgentCapability(mgr);
  assert.ok(pid > 0, "the hanging child was spawned");
  assert.ok(
    await reaped(pid),
    `fixture child ${pid} is still alive after stop`,
  );
  assert.equal(await orphans(pid), "");
});

test("--big-output truncates with a flag", async () => {
  const h = await harness();
  const registry = new ToolRegistry();
  const mgr = await startAgentCapability(h.config.agents, registry, {
    session: h.session,
    provider: h.provider,
    config: h.config,
    cwd: h.root,
    runChild: fixtureChild(["--big-output"]),
  });
  const out = await registry.run(
    "task",
    { description: "big", prompt: "go big" },
    { cwd: h.root },
  );
  assert.equal(out.ok, true);
  assert.equal((out.meta as { truncated: boolean }).truncated, true);
  await stopAgentCapability(mgr);
});

test("roles load from seeds with foreign frontmatter keys in meta", async () => {
  const h = await harness();
  const roles = await loadRoles(h.config.agents.rolesDir, h.root);
  assert.ok(roles.has("explore"));
  assert.ok(roles.has("research"));
  assert.equal(roles.get("explore")?.meta.owner, "arness");
  assert.equal(roles.get("research")?.meta.audience, "developers");
  assert.deepEqual(roles.get("explore")?.tools, ["read", "grep", "find", "ls"]);
});

test("every loaded role uses only registry tools", async () => {
  const h = await harness();
  const allowed = new Set([
    "read",
    "write",
    "edit",
    "grep",
    "find",
    "ls",
    "bash",
    "web_search",
    "web_fetch",
    "task",
  ]);
  const roles = await loadRoles(h.config.agents.rolesDir, h.root);
  assert.ok(roles.size >= 2);
  for (const role of roles.values()) {
    assert.ok(role.name !== "", `role needs a name`);
    for (const tool of role.tools)
      assert.ok(
        allowed.has(tool),
        `role ${role.name} uses foreign tool ${tool}`,
      );
  }
});

test("role without frontmatter keeps filename and full body", () => {
  const r = parseRoleFile("plain", "just a body");
  assert.equal(r.name, "plain");
  assert.equal(r.body, "just a body");
  assert.deepEqual(r.meta, {});
});

test("oversized prompt fails pre-spawn, never spawns", async () => {
  const h = await harness();
  const registry = new ToolRegistry();
  let spawned = false;
  const mgr = await startAgentCapability(h.config.agents, registry, {
    session: h.session,
    provider: h.provider,
    config: h.config,
    cwd: h.root,
    runChild: (_input) => {
      spawned = true;
      return Promise.resolve("{}");
    },
  });
  const out = await registry.run(
    "task",
    { description: "big", prompt: "z".repeat(20_000) },
    { cwd: h.root },
  );
  assert.equal(out.ok, false);
  assert.match(out.output, /pre-spawn token budget/);
  assert.equal(spawned, false);
  await stopAgentCapability(mgr);
});

test("core collision skips with a log and keeps the capability alive", async () => {
  const h = await harness();
  const registry = new ToolRegistry();
  registry.register({
    name: "task",
    description: "core task",
    parameters: { type: "object", properties: {} },
    source: "core",
    run: async () => ({ ok: true, output: "core" }),
  });
  let logged = "";
  const orig = console.error;
  console.error = (msg: string): void => {
    logged += String(msg);
  };
  try {
    const mgr = await startAgentCapability(h.config.agents, registry, {
      session: h.session,
      provider: h.provider,
      config: h.config,
      cwd: h.root,
      runChild: fixtureChild([]),
    });
    assert.match(logged, /skipping tool "task"/);
    const out = await registry.run("task", {}, { cwd: h.root });
    assert.equal(out.output, "core"); // core tool untouched
    await stopAgentCapability(mgr);
  } finally {
    console.error = orig;
  }
});

function fakeTool(name: string): Tool {
  return {
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    source: "core",
    run: async () => ({ ok: true, output: "" }),
  };
}

test("child registry honors the role allowlist, task never included", () => {
  const all = ["read", "bash", "write", "task", "grep"].map(fakeTool);
  const got = filterChildTools(all, { tools: ["read", "grep", "nope"] });
  assert.deepEqual(
    got.map((t) => t.name),
    ["read", "grep"],
  );
  // Unknown names ignored, task excluded even if named, empty means tool-less.
  assert.deepEqual(
    filterChildTools(all, { tools: ["task"] }).map((t) => t.name),
    [],
  );
  assert.deepEqual(
    filterChildTools(all, { tools: [] }).map((t) => t.name),
    [],
  );
});

test("task caps model timeoutMs instead of blocking for hours", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"], now: 0 });
  try {
    const h = await harness();
    const registry = new ToolRegistry();
    let markSpawned: () => void = () => {};
    const spawned = new Promise<void>((resolve) => {
      markSpawned = () => resolve();
    });
    const mgr = await startAgentCapability(h.config.agents, registry, {
      session: h.session,
      provider: h.provider,
      config: h.config,
      cwd: h.root,
      runChild: fixtureChild(["--hang"], markSpawned),
    });
    try {
      const p = registry.run(
        "task",
        { description: "hang", prompt: "never reply", timeoutMs: 99999999 },
        { cwd: h.root },
      );
      // The capability registers its timeout timer before it starts the child,
      // so a started child means the mocked timer exists to be ticked. Ticking
      // first spent all 40 ticks of mock time before the timer was registered
      // (the role load is real I/O), so the abort never fired, `out` stayed
      // null, and the child was never killed — a leaked fixture that then kept
      // the run's event loop alive forever.
      await spawned;
      let out = null;
      for (let i = 0; i < 40 && out === null; i++) {
        await new Promise((r) => setImmediate(r));
        t.mock.timers.tick(30_000);
        out = await Promise.race([p, Promise.resolve(null)]);
      }
      assert.ok(out !== null, "task settled within mocked 20min");
      assert.equal(out.ok, false);
      assert.match(out.output, /timed out after 300000ms/);
    } finally {
      await stopAgentCapability(mgr);
    }
  } finally {
    t.mock.timers.reset();
  }
});
