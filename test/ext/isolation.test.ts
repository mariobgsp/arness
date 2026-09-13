/**
 * Step 2: good/bad/slow fixtures load, skip, or disable with warnings —
 * and nothing an extension does breaks the turn.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../../src/core/config.ts";
import { HookBus } from "../../src/ext/hooks.ts";
import { ExtensionLoader } from "../../src/ext/loader.ts";
import type { CommandRecord } from "../../src/ext/host.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

const TOOL = `{ type: "object", properties: {} }`;

async function fixture(
  root: string,
  name: string,
  index: string,
  manifest?: string,
): Promise<void> {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, "index.ts"), index);
  if (manifest !== undefined)
    await writeFile(join(root, name, "extension.json"), manifest);
}

async function rig() {
  const root = await mkdtemp(join(tmpdir(), "arness-ext-"));
  const bundled = join(root, "bundled");
  const user = join(root, "user");
  await mkdir(bundled, { recursive: true });
  await mkdir(user, { recursive: true });
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  const registry = new ToolRegistry();
  const commands = new Map<string, CommandRecord>();
  const bus = new HookBus();
  const warnings: string[] = [];
  const loader = new ExtensionLoader({
    bundledDir: bundled,
    userDir: user,
    registry,
    commands,
    builtinCommands: [
      "/help",
      "/quit",
      "/fork",
      "/branches",
      "/switch",
      "/savings",
      "/theme",
    ],
    bus,
    config: cfg,
    sessionId: "s1",
    log: (m) => warnings.push(m),
  });
  return {
    root,
    bundled,
    user,
    cfg,
    registry,
    commands,
    bus,
    warnings,
    loader,
  };
}

test("good loads; bad setup rolls back; slow setup times out; bad manifest, version and dup skip", async () => {
  const r = await rig();
  await fixture(
    r.bundled,
    "good",
    `export default async function setup(host) {
    host.registerTool({ name: "good_tool", description: "fine", parameters: ${TOOL}, run: async () => ({ ok: true, output: "good" }) });
    host.on("turn_start", () => { host.log("started"); });
  }`,
    `{"name":"good","version":"1.2.3"}`,
  );
  await fixture(
    r.bundled,
    "bad-setup",
    `export default async function setup(host) {
    host.registerTool({ name: "orphan_tool", description: "x", parameters: ${TOOL}, run: async () => ({ ok: true, output: "x" }) });
    throw new Error("boom");
  }`,
  );
  await fixture(
    r.bundled,
    "slow-setup",
    `export default async function setup(host) {
    await new Promise((r) => setTimeout(r, 3500));
  }`,
  );
  await fixture(
    r.bundled,
    "bad-manifest",
    `export default async function setup() {}`,
    `{not json`,
  );
  await fixture(
    r.bundled,
    "future",
    `export default async function setup() {}`,
    `{"minApiVersion":"2"}`,
  );
  await fixture(
    r.bundled,
    "dup",
    `export default async function setup(host) {
    host.registerTool({ name: "dup_first", description: "x", parameters: ${TOOL}, run: async () => ({ ok: true, output: "1" }) });
  }`,
  );
  await fixture(
    r.user,
    "dup",
    `export default async function setup(host) {
    host.registerTool({ name: "dup_second", description: "x", parameters: ${TOOL}, run: async () => ({ ok: true, output: "2" }) });
  }`,
  );

  const summary = await r.loader.load();
  assert.deepEqual(summary.loaded.sort(), ["dup", "good"]);
  assert.equal(r.registry.has("good_tool"), true);
  assert.equal(
    r.registry.has("orphan_tool"),
    false,
    "throwing setup rolls back partial registrations",
  );
  assert.equal(r.registry.has("dup_first"), true);
  assert.equal(r.registry.has("dup_second"), false, "first wins");
  assert.equal(r.loader.list().length, 2);
  const reasons = Object.fromEntries(
    summary.skipped.map((s) => [s.name, s.reason]),
  );
  assert.equal(reasons["bad-setup"], "setup");
  assert.equal(reasons["slow-setup"], "setup");
  assert.equal(reasons["bad-manifest"], "bad-manifest");
  assert.equal(reasons["future"], "version");
  assert.equal(reasons["dup"], "duplicate");
  assert.ok(
    r.warnings.some((w) => w.includes("boom")),
    "setup throw warned",
  );
  assert.ok(
    r.warnings.some((w) => w.includes("timed out")),
    "setup timeout warned",
  );
  assert.ok(
    r.warnings.some((w) => w.includes("needs api")),
    "version warned",
  );

  // A second load must not double-register.
  const again = await r.loader.load();
  assert.deepEqual(again.loaded, []);
  assert.deepEqual(again.skipped, []);
  assert.equal(
    r.registry.list().filter((t) => t.name === "good_tool").length,
    1,
  );
});

test("a throwing hook disables its owner without breaking the emit", async () => {
  const r = await rig();
  await fixture(
    r.bundled,
    "bad-hook",
    `export default async function setup(host) {
    host.registerTool({ name: "hook_tool", description: "x", parameters: ${TOOL}, run: async () => ({ ok: true, output: "x" }) });
    host.on("turn_start", () => { throw new Error("hook boom"); });
  }`,
  );
  await fixture(
    r.bundled,
    "good",
    `export default async function setup(host) {
    host.on("turn_start", () => { host.log("good saw start"); });
  }`,
  );
  await r.loader.load();
  assert.equal(r.registry.has("hook_tool"), true);
  await r.bus.emit("turn_start", { input: "hi" }); // must not throw
  assert.equal(
    r.registry.has("hook_tool"),
    false,
    "hook throw unregistered the owner's tool",
  );
  assert.deepEqual(r.bus.owners(), ["good"], "sibling hooks survive");
  assert.ok(
    r.warnings.some((w) => w.includes("disabled bad-hook")),
    "disable warned",
  );
  await r.bus.emit("turn_start", { input: "again" }); // still fine with one owner gone
});

test("a throwing tool fails to ok:false and disables its owner", async () => {
  const r = await rig();
  await fixture(
    r.bundled,
    "bad-tool",
    `export default async function setup(host) {
    host.registerTool({ name: "bad_tool", description: "x", parameters: ${TOOL}, run: async () => { throw new Error("tool boom"); } });
  }`,
  );
  await r.loader.load();
  const out = await r.registry.run("bad_tool", {}, { cwd: r.root });
  assert.equal(out.ok, false);
  assert.match(out.output, /tool boom/);
  assert.equal(r.loader.list().length, 0, "tool throw disabled the owner");
});

test("a slow tool fails to ok:false at the 10s timeout", {
  timeout: 30_000,
}, async () => {
  const r = await rig();
  await fixture(
    r.bundled,
    "slow-tool",
    `export default async function setup(host) {
    host.registerTool({ name: "slow_tool", description: "x", parameters: ${TOOL}, run: async () => {
      await new Promise((rr) => setTimeout(rr, 10500));
      return { ok: true, output: "too late" };
    } });
  }`,
  );
  await r.loader.load();
  const started = Date.now();
  const out = await r.registry.run("slow_tool", {}, { cwd: r.root });
  const elapsed = Date.now() - started;
  assert.equal(out.ok, false);
  assert.match(out.output, /timed out/);
  assert.ok(
    elapsed < 10_500,
    `timed out before the tool finished (${elapsed}ms)`,
  );
  assert.equal(r.loader.list().length, 0);
});
