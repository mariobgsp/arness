#!/usr/bin/env node
/**
 * Measure what arness actually sends: the real system prompt and the real tool
 * definitions, through the real session host, priced by the same estimator the
 * optimizer uses. Not a claim about file sizes — the numbers a request carries.
 *
 * `--snapshot` prints the current per-tool tokens, which is how the audit and
 * the budget test know what a rewrite saved: the pre-rewrite numbers land in
 * `assets/prompts/tools.demands.md` as `before:` baselines, by hand, once.
 *
 *   node --run prompt-size             # report only
 *   node --run prompt-size --snapshot  # include the per-tool baseline dump
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const q = (p) => JSON.stringify(join(root, p));

// A driver rather than an import: this runs the session host the way the
// harness does, and the printed numbers are the ones a provider receives.
const driver = `
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from ${q("src/core/config.ts")};
import { createSessionHost } from ${q("src/core/session-host.ts")};
import { estimateTokens, estimateTools } from ${q("src/core/tokens.ts")};
import { audit, parseBudgets, renderAudit } from ${q("src/capabilities/prompts.ts")};
import { promptsDir } from ${q("src/core/system-prompt.ts")};

const work = await mkdtemp(join(tmpdir(), "arness-prompt-size-"));
const cfg = await loadConfig({ env: {}, cwd: work, dirs: { configDir: join(work, "config"), stateDir: work } });
const host = await createSessionHost(cfg, { noExt: true, index: false, reportSkills: false });
const specs = host.registry.specs();
const budgets = parseBudgets(await readFile(join(promptsDir(), "budgets.md"), "utf8").catch(() => ""));
console.log(renderAudit(audit(host.registry), budgets));
console.log("");
console.log("composed system prompt: " + estimateTokens(host.systemPrompt) + " tokens (" + host.systemPrompt.length + " chars)");
console.log("tool definitions:      " + estimateTools(specs) + " tokens across " + specs.length + " tools");
console.log("request prefix total:  " + (estimateTokens(host.systemPrompt) + estimateTools(specs)) + " tokens");
if (process.argv.includes("--snapshot")) {
  console.log("");
  console.log("per-tool baseline (before the rewrite):");
  for (const s of specs) console.log("  " + s.name + ": " + estimateTokens(JSON.stringify(s)));
}
await host.stop("done");
`;

const dir = await mkdtemp(join(tmpdir(), "arness-ps-"));
const file = join(dir, "driver.ts");
await writeFile(file, driver);
const child = spawn(process.execPath, [file, ...process.argv.slice(2)], {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
});
let out = "";
child.stdout.on("data", (c) => {
  out += String(c);
});
child.stderr.on("data", (c) => process.stderr.write(String(c)));
const code = await new Promise((res) => child.on("close", res));
process.stdout.write(out);
process.exit(code ?? 0);
