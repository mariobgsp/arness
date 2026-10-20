import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig, resolveLimits } from "../src/core/config.ts";

async function tempDirs(): Promise<{ configDir: string; stateDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "arness-config-"));
  return { configDir: join(root, "config"), stateDir: join(root, "state") };
}

test("defaults when the config file is missing", async () => {
  const dirs = await tempDirs();
  const cfg = await loadConfig({ env: {}, cwd: "/work", dirs });
  assert.equal(cfg.model, "deepseek-v4-flash");
  assert.equal(cfg.provider, "openai");
  assert.equal(cfg.baseUrl, "http://127.0.0.1:20128/v1");
  assert.equal(cfg.maxTokens, null);
  assert.equal(cfg.optimizer.tailBreakpoint, false);
  assert.equal(cfg.optimizer.maxTokensFloor, 1024);
  assert.equal(cfg.cwd, "/work");
  assert.equal(cfg.configDir, dirs.configDir);
});

test("file values load, unknown keys are tolerated, partial override keeps defaults", async () => {
  const dirs = await tempDirs();
  await mkdir(dirs.configDir, { recursive: true });
  await writeFile(
    join(dirs.configDir, "arness.json"),
    JSON.stringify({
      model: "x/y",
      someFutureKey: { deep: true },
      optimizer: { prune: true },
      maxTokens: 4096,
    }),
  );
  const cfg = await loadConfig({ env: {}, dirs });
  assert.equal(cfg.model, "x/y");
  assert.equal(cfg.maxTokens, 4096);
  assert.equal(cfg.optimizer.prune, true);
  assert.equal(cfg.optimizer.rtk, true); // untouched default
  assert.equal(cfg.baseUrl, "http://127.0.0.1:20128/v1");
});

test("env override wins over the file", async () => {
  const dirs = await tempDirs();
  await mkdir(dirs.configDir, { recursive: true });
  await writeFile(
    join(dirs.configDir, "arness.json"),
    JSON.stringify({ model: "from/file", baseUrl: "http://file/v1" }),
  );
  const cfg = await loadConfig({
    env: {
      ARNESS_MODEL: "from/env",
      ARNESS_BASE_URL: "http://env/v1",
      ARNESS_MAX_TOKENS: "777",
    },
    dirs,
  });
  assert.equal(cfg.model, "from/env");
  assert.equal(cfg.baseUrl, "http://env/v1");
  assert.equal(cfg.maxTokens, 777);
});

test("projectAgents is off by default and one env var turns it on", async () => {
  const dirs = await tempDirs();
  const off = await loadConfig({ env: {}, cwd: "/work", dirs });
  assert.equal(off.projectAgents, false, "one instructions file is the default");
  const on = await loadConfig({
    env: { ARNESS_PROJECT_AGENTS: "1" },
    cwd: "/work",
    dirs,
  });
  assert.equal(on.projectAgents, true);
  const notOne = await loadConfig({
    env: { ARNESS_PROJECT_AGENTS: "0" },
    cwd: "/work",
    dirs,
  });
  assert.equal(notOne.projectAgents, false);
});

test("malformed JSON is a one-line ConfigError, not a silent default", async () => {
  const dirs = await tempDirs();
  await mkdir(dirs.configDir, { recursive: true });
  await writeFile(join(dirs.configDir, "arness.json"), '{"model": "x",}');
  await assert.rejects(
    () => loadConfig({ env: {}, dirs }),
    (err: unknown) => {
      assert.ok(err instanceof ConfigError);
      assert.equal((err as Error).message.includes("\n"), false);
      assert.match((err as Error).message, /^bad config .*arness\.json: /);
      return true;
    },
  );
});

test("wrong-typed known keys are rejected too", async () => {
  const dirs = await tempDirs();
  await mkdir(dirs.configDir, { recursive: true });
  await writeFile(
    join(dirs.configDir, "arness.json"),
    JSON.stringify({ maxTokens: "many" }),
  );
  await assert.rejects(() => loadConfig({ env: {}, dirs }), ConfigError);
});

test("model limits resolve per model, specific pattern beats the fallback", () => {
  const table = {
    "*claude*": { contextWindow: 1_000_000, maxOutputTokens: 64_000 },
    "*deepseek*": { contextWindow: 1_048_576, maxOutputTokens: 384_000 },
    "*": { contextWindow: 200_000, maxOutputTokens: 8_192 },
  };
  assert.deepEqual(resolveLimits("deepseek/deepseek-v4-flash", table), {
    contextWindow: 1_048_576,
    maxOutputTokens: 384_000,
  });
  assert.deepEqual(resolveLimits("vendor/claude-sonnet-4", table), {
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
  });
  assert.deepEqual(resolveLimits("unknown/model", table), {
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
  });
});

test("defaultDirs honors the platform: XDG on posix, AppData on win32", async () => {
  const { defaultDirs } = await import("../src/core/config.ts");
  const posix = defaultDirs(
    { XDG_CONFIG_HOME: "/x/config", XDG_STATE_HOME: "/x/state" },
    "linux",
  );
  assert.equal(posix.configDir, "/x/config/arness");
  assert.equal(posix.stateDir, "/x/state/arness");
  // join() renders with the HOST separator, so on posix the win32 roots only
  // prove the right env var was picked, not the separator.
  const win = defaultDirs(
    {
      APPDATA: "C:/Users/t/AppData/Roaming",
      LOCALAPPDATA: "C:/Users/t/AppData/Local",
    },
    "win32",
  );
  assert.equal(win.configDir, "C:/Users/t/AppData/Roaming/arness");
  assert.equal(win.stateDir, "C:/Users/t/AppData/Local/arness");
  const noEnv = defaultDirs({}, "win32");
  assert.match(noEnv.configDir, /AppData[/\\]Roaming[/\\]arness$/);
  assert.match(noEnv.stateDir, /AppData[/\\]Local[/\\]arness$/);
});
