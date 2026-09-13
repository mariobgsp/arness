#!/usr/bin/env node
/**
 * Live end-to-end smoke check against the configured provider.
 *
 * This exists because the whole test suite can be green while the harness
 * cannot complete a single real turn. A concrete instance: every tool name was
 * validated against the provider's function-name charset only at the wire, so
 * four tools named `lsp.diagnostics`-style 400'd EVERY request — while 284
 * tests passed, because the fixture provider accepts any tool name and
 * `--dry-run` never sends one. Fixtures validate our assumptions; only a real
 * request validates the contract.
 *
 * What it proves, in one provider round trip that requires a tool call:
 *   1. the request is accepted (no schema 400, no auth failure),
 *   2. the model actually called a tool and used the result,
 *   3. token accounting and the cache reading came back non-empty,
 *   4. a session event log was written.
 *
 * Costs a real (small) request. Not part of `node --run verify`, which must
 * stay offline and deterministic. Run it when the provider, routing, or tool
 * schema changes — exactly the changes the offline suite cannot catch.
 *
 *   node --run smoke            # or: node scripts/smoke.mjs
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const TIMEOUT_MS = 300_000;

/** The expected answer comes from the repo itself, so the check cannot drift. */
async function expectedVersion() {
  try {
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    if (typeof pkg.version !== "string" || pkg.version === "")
      throw new Error("package.json has no " + "version" + " string");
    return pkg.version;
  } catch (err) {
    // The smoke check is the thing you run when something is already wrong, so
    // it must report a broken repo clearly rather than throw a raw parse error.
    console.error(`smoke: cannot read ${join(root, "package.json")}: ${err.message}`);
    process.exit(2);
  }
}

const expected = await expectedVersion();

const prompt =
  "Read the file package.json in the current directory and reply with only the value of its version field.";

function run() {
  return new Promise((resolve) => {
    const started = Date.now();
    execFile(
      process.execPath,
      ["src/main.ts", "-p", prompt],
      { cwd: root, timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          code: err?.code ?? 0,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          ms: Date.now() - started,
        });
      },
    );
  });
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
}

console.log(`smoke: live provider round trip (expecting version ${expected})\n`);
const r = await run();
const out = `${r.stdout}\n${r.stderr}`;

check(
  "process exited cleanly",
  r.code === 0,
  `exit ${r.code} after ${(r.ms / 1000).toFixed(1)}s`,
);

// The failure this script exists for: the provider rejecting the request.
const rejection = out.match(/(?:^|\n)\s*(?:arness: provider \d+ [^\n]*)/)?.[0];
check(
  "request accepted by the provider",
  rejection === undefined,
  rejection ? rejection.trim() : "no provider error line",
);

// A tool must have run: the model cannot know the version otherwise.
check(
  `answer contains the real version (${expected})`,
  r.stdout.includes(expected),
  `stdout: ${JSON.stringify(r.stdout.trim().slice(-120))}`,
);

// Token accounting must have produced a real reading.
const turn = out.match(/arness: (\d+(?:\.\d+)?k?) in · (\d+) out[^\n]*/)?.[0];
check(
  "token accounting reported",
  turn !== undefined && /\d/.test(turn),
  turn ? turn.trim() : "no 'arness: <n> in · <n> out' line found",
);

const cache = out.match(/cache (\d+)%/)?.[1];
check(
  "cache reading present",
  cache !== undefined,
  cache === undefined ? "no 'cache N%' in the summary" : `cache ${cache}%`,
);

const session = out.match(/arness: session (\S+\.jsonl)/)?.[1];
check("session event log written", session !== undefined, session ?? "none");

console.log("checks");
for (const c of checks) console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name} — ${c.detail}`);

const failed = checks.filter((c) => !c.ok);
console.log(
  `\n${checks.length - failed.length}/${checks.length} passed` +
    (failed.length > 0 ? ` — ${failed.length} FAILED` : ""),
);
for (const c of failed) console.error(`smoke failed: ${c.name} (${c.detail})`);
process.exit(failed.length === 0 ? 0 : 1);
