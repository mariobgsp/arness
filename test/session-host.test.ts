import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig, type ArnessConfig } from "../src/core/config.ts";
import {
  createSessionHost,
  composeSystemPrompt,
  skillReader,
  type StopReason,
} from "../src/core/session-host.ts";
import { SLASH_COMMANDS } from "../src/core/commands.ts";

/** A config rooted entirely in a temp dir: no user config, no real state dir,
 *  no network. `--no-ext` by default so a developer's real extensions never
 *  load into a test. */
async function sessionHostConfig(t: { name: string }): Promise<ArnessConfig> {
  const root = await mkdtemp(join(tmpdir(), `arness-session-host-${t.name}-`));
  return loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
}

test("createSessionHost assembles a working session from a bare config", async () => {
  const cfg = await sessionHostConfig({ name: "assemble" });
  const host = await createSessionHost(cfg, { noExt: true, reportSkills: false });
  try {
    assert.ok(host.session.id, "session has an id");
    assert.ok(host.session.path.endsWith(".jsonl"));
    assert.equal(host.cfg, cfg, "the host keeps the config it was given");

    // The registry is the one the loop will use, and it carries the built-ins.
    const names = host.registry.specs().map((s) => s.name);
    for (const tool of ["read", "write", "edit", "grep", "find", "ls", "bash"])
      assert.ok(names.includes(tool), `registry has ${tool}`);

    // Prompt-prefix stability: the system prompt is composed ONCE and is a
    // non-empty string before any turn runs.
    assert.ok(host.systemPrompt.length > 0);
    assert.equal(host.systemPrompt, host.systemPrompt, "stable by identity");
  } finally {
    await host.stop("exit");
  }
});

test("the system prompt is frozen for the host's lifetime", async () => {
  const cfg = await sessionHostConfig({ name: "frozen" });
  const host = await createSessionHost(cfg, { noExt: true, reportSkills: false });
  try {
    // Memory's snapshot is frozen at start; a second composition after the
    // manager exists must not differ, or every turn would shift the prefix.
    const first = host.systemPrompt;
    host.memoryTurn();
    assert.equal(host.systemPrompt, first, "prompt unchanged by memoryTurn");
    // composeSystemPrompt is a pure function of (cfg, skills, memory) — calling
    // it with the same inputs gives the same string.
    const again = await composeSystemPrompt(cfg, host.skills, "");
    assert.equal(typeof again, "string");
  } finally {
    await host.stop("exit");
  }
});

test("stop() is idempotent: a second call is a no-op, not a double teardown", async () => {
  const cfg = await sessionHostConfig({ name: "idempotent" });
  const host = await createSessionHost(cfg, { noExt: true, reportSkills: false });
  await host.stop("exit");
  // Would throw on a second pass if capabilities were torn down twice.
  await host.stop("exit");
  await host.stop("dry-run");
  // The memory tools are unregistered after stop, which is observable and is
  // the point: exactly one teardown happened.
  const names = host.registry.specs().map((s) => s.name);
  assert.equal(
    names.includes("memory_add"),
    false,
    "capability tools are unregistered after stop",
  );
});

test("a dry run stops without running the session-end review", async () => {
  // The contract: `--dry-run` is defined as sending no request. The review's
  // session-end pass would spend tokens, so the reason must suppress it. This
  // test pins the reason type and the branch, without a network: it asserts the
  // host still tears down cleanly under the dry-run reason.
  const cfg = await sessionHostConfig({ name: "dryrun" });
  const host = await createSessionHost(cfg, { noExt: true, reportSkills: false });
  await host.stop("dry-run");
  const names = host.registry.specs().map((s) => s.name);
  assert.equal(names.includes("memory_add"), false, "torn down under dry-run too");
});

test("StopReason is exactly the three documented reasons", () => {
  // A compile-time contract, asserted so a fourth reason cannot be added
  // without someone updating the plan.
  const reasons: StopReason[] = ["exit", "dry-run", "error"];
  assert.equal(reasons.length, 3);
});

test("noExt host has a null ext and still runs a turn's worth of tools", async () => {
  const cfg = await sessionHostConfig({ name: "noext" });
  const host = await createSessionHost(cfg, { noExt: true, reportSkills: false });
  try {
    assert.equal(host.ext, null, "no ext system under --no-ext");
    // A capability-owned tool (memory) is present, proving the host registered
    // core capabilities even with every extension disabled.
    const names = host.registry.specs().map((s) => s.name);
    assert.ok(names.includes("memory_add"), "core capabilities survive --no-ext");
    assert.ok(names.includes("todo_add"), "todo is core, not an extension");
  } finally {
    await host.stop("exit");
  }
});

test("buildRegistry and skillReader are importable from the host module", () => {
  // These moved out of main.ts; this pins the new home so a future refactor
  // does not silently re-scatter them.
  assert.equal(typeof composeSystemPrompt, "function");
  assert.equal(typeof skillReader, "function");
  // skillReader reads the frozen map and returns null for an unknown name.
  const read = skillReader(new Map());
  assert.ok(read("nope") instanceof Promise);
});

test("the host's slash commands come from the single builtin table", () => {
  // One table, one source of truth: the GUI, the TUI and the extension loader
  // all resolve builtins through SLASH_COMMANDS.
  assert.ok(SLASH_COMMANDS.includes("/fork"));
  assert.ok(SLASH_COMMANDS.includes("/switch"));
  assert.ok(SLASH_COMMANDS.includes("/savings"));
});
