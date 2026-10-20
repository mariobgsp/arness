#!/usr/bin/env node
/**
 * check-names — guard for a hard project rule: this repository never names
 * another harness, its packages, its publisher, or its config paths.
 *
 * Decisions in this repo are stated on their own reasoning. A reference to
 * something else is either (a) drift we want caught, or (b) a dependency we
 * said we would not have.
 *
 * Usage:  node scripts/check-names.mjs [dir] [--fix-hint]
 * Exit:   0 clean, 1 violations found.
 *
 * The patterns are assembled from fragments on purpose: this file must not
 * itself contain a literal match for what it forbids.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, extname, sep } from "node:path";

const P = "p" + "i"; // the token we forbid
const PUBLISHER = "@" + "earendil" + "-" + "works";

const RULES = [
  {
    name: "bare foreign token",
    // standalone token, or one glued to a path/extension (e.g. .X/ , X.json)
    re: new RegExp(`(^|[^A-Za-z])${P}([^A-Za-z]|$)`, "i"),
    hint: "use a neutral descriptor, or describe the behaviour instead of the source",
  },
  {
    name: "foreign publisher scope",
    re: new RegExp(PUBLISHER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"),
    hint: "this scope must not appear as a dependency or an import",
  },
  {
    name: "foreign packages",
    re: new RegExp(
      `\\b${P}-(coding-agent|lens|memory|tui|ai|subagents|agent-core|background-tasks|web-access|cc-extensions|generative-ui|fff|intercom|lens-navigation)\\b`,
      "i",
    ),
    hint: "rewrite onto the local extension contract instead",
  },
];

const SCAN_EXT = new Set([
  ".ts",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".md",
  ".sh",
  ".bash",
  ".tpl",
  ".toml",
  ".yaml",
  ".yml",
  ".txt",
  ".ini",
  ".conf",
]);

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".cache",
  "." + P,
  ".arness",
  "sessions",
  "state",
]);

/**
 * One named exception, by design. `docs/inspiration.md` records where the GUI's
 * product shapes came from so a later reader can judge the choices. It is a
 * design note, not a dependency or a port: nothing there is inherited, and no
 * foreign contract is followed. The rule exists to stop accidental inheritance,
 * so the note is exempt and everything else stays guarded.
 */
const SKIP_FILES = new Set(["docs/inspiration.md"]);

const MAX_BYTES = 2 * 1024 * 1024;

async function* walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // unreadable dir: not this script's job to fail the build
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      yield* walk(full);
    } else if (e.isFile()) {
      yield full;
    }
  }
}

function offsetToLine(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++)
    if (text[i] === "\n") line++;
  return line;
}

const root = process.argv[2] ?? process.cwd();
const violations = [];
let scanned = 0;

for await (const file of walk(root)) {
  if (SKIP_FILES.has(relative(root, file).split(sep).join("/"))) continue;
  if (!SCAN_EXT.has(extname(file))) continue;
  let info;
  try {
    info = await stat(file);
  } catch {
    continue;
  }
  if (!info.isFile() || info.size > MAX_BYTES) continue;

  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    continue;
  }
  scanned++;

  for (const rule of RULES) {
    const global = new RegExp(
      rule.re.source,
      rule.re.flags.includes("g") ? rule.re.flags : rule.re.flags + "g",
    );
    let m;
    while ((m = global.exec(text)) !== null) {
      const found = m[0].trim() || m[0];
      violations.push({
        file: relative(root, file),
        line: offsetToLine(text, m.index),
        rule: rule.name,
        found,
        hint: rule.hint,
      });
      if (m.index === global.lastIndex) global.lastIndex++;
    }
  }
}

if (violations.length === 0) {
  console.log(`check-names: clean — ${scanned} files scanned, 0 violations`);
  process.exit(0);
}

const byFile = new Map();
for (const v of violations) {
  if (!byFile.has(v.file)) byFile.set(v.file, []);
  byFile.get(v.file).push(v);
}

console.error(
  `check-names: ${violations.length} violation(s) in ${byFile.size} file(s)\n`,
);
for (const [file, vs] of [...byFile].sort()) {
  console.error(`  ${file}`);
  for (const v of vs) {
    console.error(`    ${v.line}: [${v.rule}] "${v.found}" — ${v.hint}`);
  }
}
console.error(`\nScanned ${scanned} text files under ${root}`);
console.error(
  `Rule: this repository names no other harness. See CONTEXT.md decision 12.`,
);
process.exit(1);
