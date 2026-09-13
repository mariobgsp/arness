/**
 * The wiring, not the parts.
 *
 * The skills loader existed and was tested while main.ts handed a raw prose
 * constant to every loop: the shipped skills index never reached the model and
 * `/skill` threw "no skills loaded". A unit test of the renderer passes in that
 * world, so this file asserts the composed string is what the provider is
 * actually handed — through the loop, through the real CLI in print mode, and
 * through the TUI keypress path.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../src/core/config.ts";
import { openSession } from "../src/core/session.ts";
import { loadSkills } from "../src/core/skills.ts";
import {
  parseSlash,
  runLocal,
  type CommandDeps,
} from "../src/core/commands.ts";
import { runTurn } from "../src/core/loop.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { composeSystemPrompt, skillReader } from "../src/main.ts";
import type {
  Provider,
  ProviderRequest,
  StreamResult,
} from "../src/providers/types.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
/** A skill that really ships in assets/skills/, and a line from its body. */
const SHIPPED = "code-review";
const SHIPPED_MARKER = "Two-axis review of the diff between";

function result(): StreamResult {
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
}

/** Records every request the loop actually sends. */
function recordingProvider(): {
  provider: Provider;
  requests: ProviderRequest[];
} {
  const requests: ProviderRequest[] = [];
  return {
    requests,
    provider: {
      id: "recording",
      supportsCacheBreakpoints: false,
      async stream(req: ProviderRequest): Promise<StreamResult> {
        requests.push(req);
        return result();
      },
    },
  };
}

async function scratch(): Promise<{
  root: string;
  session: Awaited<ReturnType<typeof openSession>>;
  cfg: Awaited<ReturnType<typeof loadConfig>>;
}> {
  const root = await mkdtemp(join(tmpdir(), "arness-prompt-"));
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  return { root, session, cfg };
}

function systemMessage(requests: ProviderRequest[]): string {
  const msgs = requests[0]?.messages ?? [];
  const system = msgs.find((m) => m.role === "system");
  assert.ok(system, "the request carries a system message");
  return system.content;
}

test("loadSkills finds the shipped assets from a cwd with no skills", async () => {
  const { cfg } = await scratch();
  const skills = await loadSkills(cfg.skills.skillsDir, cfg.cwd);
  assert.ok(
    skills.has(SHIPPED),
    `the shipped ${SHIPPED} skill must load from the bundled root, got ${skills.size} skills`,
  );
});

test("the composed prompt handed to the loop carries the skills index", async () => {
  const { root, session, cfg } = await scratch();
  const skills = await loadSkills(cfg.skills.skillsDir, cfg.cwd);
  const prompt = await composeSystemPrompt(cfg, skills, "");
  assert.match(prompt, /## Skills \(\d+\)/);
  assert.ok(prompt.includes(`- ${SHIPPED}:`), "index carries the shipped name");

  const { provider, requests } = recordingProvider();
  await runTurn(
    {
      provider,
      session,
      registry: new ToolRegistry(),
      config: cfg,
      cwd: cfg.cwd,
      systemPrompt: prompt,
      ledgerPath: join(root, "optimizer.jsonl"),
    },
    "hello",
  );
  assert.equal(
    systemMessage(requests),
    prompt,
    "what the provider is handed is byte-identical to the composed prompt",
  );
  assert.match(systemMessage(requests), /## Skills \(\d+\)/);
  const optimized = (requests[0]?.messages.length ?? 0) > 0;
  assert.ok(optimized);
});

test("/skill resolves a real shipped skill through the same reader main.ts wires", async () => {
  const { session, cfg } = await scratch();
  const skills = await loadSkills(cfg.skills.skillsDir, cfg.cwd);
  const deps: CommandDeps = {
    session,
    themeMode: () => "dark",
    setThemeMode: () => {},
    readSkill: skillReader(skills),
  };
  const res = await runLocal(parseSlash(`/skill ${SHIPPED}`)!, deps);
  assert.equal(res.quit, false);
  assert.ok(
    res.output.includes(SHIPPED_MARKER),
    "the full body, not the index line",
  );
  assert.ok(!res.output.startsWith("## Skills"), "bodies are not the index");
  await assert.rejects(
    runLocal(parseSlash("/skill does-not-exist")!, deps),
    /unknown skill/,
  );
});

test("--dry-run (print mode) composes the assembled prompt, not the bare prose", async () => {
  const root = await mkdtemp(join(tmpdir(), "arness-dryrun-"));
  const child = spawn(
    process.execPath,
    [join(REPO, "src", "main.ts"), "--dry-run", "-p", "hello"],
    {
      cwd: root,
      env: {
        ...process.env,
        ARNESS_CONFIG_DIR: join(root, "config"),
        ARNESS_STATE_DIR: join(root, "state"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  child.stdout?.on("data", (c: unknown) => {
    stdout += String(c);
  });
  const code: number = await new Promise((resolve, reject) => {
    const kill = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("--dry-run timed out"));
    }, 30_000);
    child.on("error", reject);
    child.on("close", (c: number | null) => {
      clearTimeout(kill);
      resolve(c ?? -1);
    });
  });
  assert.equal(code, 0);
  // The prose alone is ~320 chars; the assembled prompt adds the capped skills
  // index (~4k) plus AGENTS.md, so the system stage is unmistakably bigger.
  const stage = /^\s+system\s+\d+B -> ([\d.]+)k\s+changed=true/m.exec(stdout);
  assert.ok(stage, `system stage missing from:\n${stdout}`);
  assert.ok(
    Number(stage[1]) > 3,
    `system stage is only ${stage[1]}k: the skills index never got in`,
  );
  const est = /est input\s+(\d+) tokens/.exec(stdout);
  assert.ok(est && Number(est[1]) > 1000, "est input reflects the real prompt");
});

/**
 * The TUI path, driven through real keypresses in a child process: the driver
 * calls the same `composeSystemPrompt`/`skillReader` main.ts uses, and pipes
 * stdin at the real `startTui`.
 */
async function tuiDriver(
  dump: string,
): Promise<{ script: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "arness-prompt-tui-"));
  const script = join(root, "driver.ts");
  const q = (p: string): string => JSON.stringify(join(REPO, p));
  await writeFile(
    script,
    [
      `import { mkdtemp, writeFile } from "node:fs/promises";`,
      `import { tmpdir } from "node:os";`,
      `import { join } from "node:path";`,
      `import { openSession } from ${q("src/core/session.ts")};`,
      `import { loadConfig } from ${q("src/core/config.ts")};`,
      `import { loadSkills } from ${q("src/core/skills.ts")};`,
      `import { ToolRegistry } from ${q("src/tools/registry.ts")};`,
      `import { startMemoryCapability } from ${q("src/capabilities/memory.ts")};`,
      `import { composeSystemPrompt, memoryDir, skillReader } from ${q("src/main.ts")};`,
      `import { startTui } from ${q("src/tui/tui.ts")};`,
      `const root = await mkdtemp(join(tmpdir(), "arness-prompt-tui-run-"));`,
      `const cfg = await loadConfig({ env: {}, cwd: root, dirs: { configDir: join(root, "config"), stateDir: root } });`,
      `const session = await openSession({ dir: join(root, "sessions"), cwd: root });`,
      `const skills = await loadSkills(cfg.skills.skillsDir, cfg.cwd);`,
      `const memory = await startMemoryCapability(cfg.memory, new ToolRegistry(), { session, dir: memoryDir(cfg) });`,
      `const systemPrompt = await composeSystemPrompt(cfg, skills, memory.snapshot());`,
      `const dump = ${JSON.stringify(dump)};`,
      `const result = ${JSON.stringify(result())};`,
      `const provider = {`,
      `  id: "dump",`,
      `  supportsCacheBreakpoints: false,`,
      `  async stream(req) {`,
      `    if (dump !== "-") {`,
      `      const system = req.messages.find((m) => m.role === "system");`,
      `      await writeFile(dump, JSON.stringify(system ? system.content : ""));`,
      `      setTimeout(() => process.exit(0), 400);`,
      `    }`,
      `    return result;`,
      `  },`,
      `};`,
      `const code = await startTui({ session, provider, registry: new ToolRegistry(), config: cfg, ledgerPath: join(root, "optimizer.jsonl"), systemPrompt, contextWindow: 1000, themeMode: "dark", readSkill: skillReader(skills), memoryReport: () => memory.report() });`,
      `process.exit(code);`,
      ``,
    ].join("\n"),
  );
  return { script, root };
}

/**
 * A driven TUI: spawn, wait for the banner (which is printed in the same tick
 * as the keypress listener is attached, so nothing typed before it is dropped),
 * then type. Piping a line in immediately is a race — the byte can land before
 * the listener exists and is then simply gone.
 */
async function startDriver(dump: string): Promise<{
  child: ReturnType<typeof spawn>;
  waitFor: (marker: string, ms?: number) => Promise<boolean>;
  type: (line: string) => void;
  transcript: () => string;
  kill: () => Promise<void>;
}> {
  const { script } = await tuiDriver(dump);
  const child = spawn(process.execPath, [script], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  const waiters: Array<{ marker: string; fire: (ok: boolean) => void }> = [];
  child.stdout?.on("data", (c: unknown) => {
    out += String(c);
    for (const w of [...waiters]) {
      if (!out.includes(w.marker)) continue;
      waiters.splice(waiters.indexOf(w), 1);
      w.fire(true);
    }
  });
  const waitFor = (marker: string, ms = 20_000): Promise<boolean> =>
    new Promise((resolve) => {
      if (out.includes(marker)) return resolve(true);
      const w = { marker, fire: resolve };
      const timer = setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) waiters.splice(i, 1);
        resolve(false);
      }, ms);
      waiters.push({
        marker,
        fire: (ok) => {
          clearTimeout(timer);
          resolve(ok);
        },
      });
    });
  assert.ok(await waitFor("Enter submits"), "the TUI banner never appeared");
  return {
    child,
    waitFor,
    type: (line: string) => child.stdin?.write(`${line}\n`),
    transcript: () => out,
    kill: async () => {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.on("close", resolve));
    },
  };
}

test("TUI mode hands the loop the same composed prompt", async () => {
  const dump = join(
    await mkdtemp(join(tmpdir(), "arness-prompt-dump-")),
    "system.txt",
  );
  const tui = await startDriver(dump);
  tui.type("hello");
  const code: number = await new Promise((resolve, reject) => {
    const kill = setTimeout(() => {
      tui.child.kill("SIGKILL");
      reject(new Error("tui prompt dump timed out"));
    }, 30_000);
    tui.child.on("error", reject);
    tui.child.on("close", (c: number | null) => {
      clearTimeout(kill);
      resolve(c ?? -1);
    });
  });
  assert.equal(code, 0);
  const system = JSON.parse(await readFile(dump, "utf8")) as string;
  assert.match(system, /## Skills \(\d+\)/);
  assert.ok(system.includes(`- ${SHIPPED}:`), "index carries the shipped name");
});

test("TUI mode: a real /skill <name> keypress prints the body", async () => {
  const tui = await startDriver("-");
  tui.type(`/skill ${SHIPPED}`);
  const ok = await tui.waitFor(SHIPPED_MARKER);
  await tui.kill();
  const transcript = tui.transcript();
  assert.ok(ok, `the body never reached the transcript:\n${transcript}`);
  assert.ok(!transcript.includes("no skills loaded"), transcript);
  assert.ok(!transcript.includes("unknown skill"), transcript);
});

test("TUI mode: /memory reports the store and the budget", async () => {
  const tui = await startDriver("-");
  tui.type("/memory");
  const ok = await tui.waitFor("injected block:");
  await tui.kill();
  const transcript = tui.transcript();
  assert.ok(ok, `the report never reached the transcript:\n${transcript}`);
  assert.ok(!transcript.includes("no memory store loaded"), transcript);
  assert.match(transcript, /memory: \d+ fact/);
  assert.match(transcript, /\/2200 chars/);
});
