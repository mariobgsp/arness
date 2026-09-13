/**
 * --print-config must never print live secrets. Spawn-based: proves the real
 * CLI path redacts, not just a helper.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

test("--print-config redacts live keys but shows env names", async () => {
  const child = spawn(
    process.execPath,
    ["src/main.ts", "--print-config"],
    {
      env: {
        ...process.env,
        ARNESS_API_KEY: "live-provider-key-abc123",
        ARNESS_BRAVE_KEY: "live-search-key-def456",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  child.stdout?.on("data", (c: unknown) => {
    stdout += String(c);
  });
  const exitCode: number = await new Promise((resolve, reject) => {
    const kill = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("--print-config timed out"));
    }, 15_000);
    child.on("error", (err: Error) => {
      clearTimeout(kill);
      reject(err);
    });
    child.on("close", (code: number | null) => {
      clearTimeout(kill);
      resolve(code ?? -1);
    });
  });
  assert.equal(exitCode, 0);
  assert.ok(!stdout.includes("live-provider-key-abc123"), "provider key leaked");
  assert.ok(!stdout.includes("live-search-key-def456"), "search key leaked");
  assert.ok(stdout.includes("[redacted]"), "redaction marker present");
  // Env var NAMES are safe to show and useful for debugging missing keys.
  assert.ok(stdout.includes("ARNESS_BRAVE_KEY"), "env name should stay visible");
});
