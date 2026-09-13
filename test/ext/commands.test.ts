/**
 * Step 4: extension commands dispatch after the 7 builtins; builtin
 * collision is rejected at registration; unknown stays an error.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../../src/core/config.ts";
import {
  CommandError,
  SLASH_COMMANDS,
  runLocal,
  type ExtCommandTable,
} from "../../src/core/commands.ts";
import { openSession } from "../../src/core/session.ts";
import { HookBus } from "../../src/ext/hooks.ts";
import { ExtensionLoader } from "../../src/ext/loader.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

async function rig() {
  const root = await mkdtemp(join(tmpdir(), "arness-cmd-"));
  const bundled = join(root, "bundled");
  const user = join(root, "user");
  await mkdir(bundled, { recursive: true });
  await mkdir(user, { recursive: true });
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  const registry = new ToolRegistry();
  const commands: ExtCommandTable = new Map();
  const bus = new HookBus();
  const loader = new ExtensionLoader({
    bundledDir: bundled,
    userDir: user,
    registry,
    commands,
    builtinCommands: SLASH_COMMANDS,
    bus,
    config: cfg,
    sessionId: session.id,
    log: () => {},
  });
  const deps = {
    session,
    ledgerPath: join(root, "optimizer.jsonl"),
    themeMode: () => "dark" as const,
    setThemeMode: () => {},
  };
  return { root, bundled, session, deps, commands, loader };
}

test("fixture /crew dispatches with argv and ctx", async () => {
  const r = await rig();
  await mkdir(join(r.bundled, "crew"), { recursive: true });
  await writeFile(
    join(r.bundled, "crew", "index.ts"),
    `export default async function setup(host) {
    host.registerCommand({ name: "crew", description: "list jobs", handler: async (argv, ctx) => {
      return { ok: true, text: "crew:" + argv.join(",") + "@" + ctx.sessionId };
    } });
  }`,
  );
  await r.loader.load();
  const res = await runLocal(
    { name: "/crew", args: ["list"], raw: "/crew list" },
    r.deps,
    r.commands,
  );
  assert.equal(res.output, `crew:list@${r.session.id}`);
  assert.equal(res.quit, false);
});

test("builtin collision rejects the extension; unknown stays an error", async () => {
  const r = await rig();
  await mkdir(join(r.bundled, "greedy"), { recursive: true });
  await writeFile(
    join(r.bundled, "greedy", "index.ts"),
    `export default async function setup(host) {
    host.registerCommand({ name: "help", description: "shadow", handler: async () => ({ ok: true, text: "x" }) });
  }`,
  );
  const summary = await r.loader.load();
  assert.deepEqual(summary.loaded, []);
  assert.equal(summary.skipped[0]?.reason, "setup");
  // Builtins still work through the same path.
  const help = await runLocal(
    { name: "/help", args: [], raw: "/help" },
    r.deps,
    r.commands,
  );
  assert.match(help.output, /\/quit/);
  await assert.rejects(
    runLocal({ name: "/nope", args: [], raw: "/nope" }, r.deps, r.commands),
    CommandError,
  );
});
