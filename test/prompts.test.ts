/**
 * The prompt contract, enforced.
 *
 * Three things can rot silently here and only show up as worse model
 * behaviour: a prompt file drifting out of its class (a spec that lost its
 * Example), a rewrite that quietly dropped a demand from the old prompt, and a
 * unit that grew back after someone tightened it. None of them fails a
 * compile. So this file checks the format, the demand mapping, the token
 * floors, and — the invariant the whole optimizer rests on — that the composed
 * system prompt is a pure function of its inputs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  audit,
  classOf,
  parseBudgets,
  parseDemands,
  unmapped,
  validate,
  type UnitClass,
} from "../src/capabilities/prompts.ts";
import { loadConfig } from "../src/core/config.ts";
import { loadSkills } from "../src/core/skills.ts";
import {
  loadPrompts,
  promptsDir,
  readPrompt,
} from "../src/core/system-prompt.ts";
import {
  composeSystemPrompt,
  createSessionHost,
} from "../src/core/session-host.ts";
import { REVIEW_PROMPT } from "../src/capabilities/review.ts";

const GOOD_SPEC = [
  "// extract(transcript: string, stored: Fact[]) -> Extract",
  'interface Extract { facts: Fact[]; reply: "STORED" | "NOTHING" }',
  "",
  "Constraints",
  "- one checkable statement",
  "",
  "Example",
  '- input: nothing durable → { facts: [], reply: "NOTHING" }',
].join("\n");

const GOOD_CONTRACT = [
  "<!-- contract: session -->",
  "arness, a local coding harness.",
  "",
  "Invariants",
  "- one checkable statement",
].join("\n");

test("a spec is checked against the four functional-prompting invariants", () => {
  assert.deepEqual(validate(GOOD_SPEC, "spec"), []);
  // Each invariant, removed one at a time, must be named — not just counted.
  const cases: [string, RegExp][] = [
    [GOOD_SPEC.replace(/^\/\/.*$/m, ""), /signature/],
    [GOOD_SPEC.replace(/-> Extract/, "-> Verdict"), /no interface/],
    [GOOD_SPEC.replace(/^Constraints$/m, "Notes"), /Constraints/],
    [GOOD_SPEC.replace(/^Example$/m, "Sample"), /Example/],
    [GOOD_SPEC.replace(/^interface.*$/m, ""), /no interface/],
  ];
  for (const [text, problem] of cases) {
    const found = validate(text, "spec");
    assert.ok(
      found.some((p) => problem.test(p)),
      `expected ${problem} for:\n${text}\ngot: ${found.join("; ")}`,
    );
  }
});

test("a contract is held to its own class, and a fake return type fails it", () => {
  assert.deepEqual(validate(GOOD_CONTRACT, "contract"), []);
  assert.match(
    validate(GOOD_CONTRACT.replace(/^Invariants$/m, "Notes"), "contract").join(),
    /Invariants/,
  );
  assert.match(
    validate(GOOD_CONTRACT.replace(/^<!--.*$/m, ""), "contract").join(),
    /contract/,
  );
  // The whole point of the second class: a session prompt has no return type,
  // and a signature on one is a promise nothing can check.
  assert.match(
    validate(`${GOOD_CONTRACT}\n// run(x: string) -> Thing`, "contract").join(),
    /no return type/,
  );
});

test("classOf reads the marker, and an unmarked file is a spec", () => {
  assert.equal(classOf(GOOD_CONTRACT), "contract");
  assert.equal(classOf(GOOD_SPEC), "spec");
});

test("a demand is mapped only when kept with a slot or deleted with a reason", () => {
  const demands = parseDemands(
    [
      "before: 42",
      "## D1",
      "demand: kept demand",
      "disposition: kept",
      "slot: constraints",
      "## D2",
      "demand: kept without a slot",
      "disposition: kept",
      "## D3",
      "demand: deleted with a reason",
      "disposition: deleted",
      "reason: the schema already says it",
      "## D4",
      "demand: no disposition at all",
    ].join("\n"),
  );
  assert.equal(demands.length, 4);
  assert.equal(demands[0]?.before, 42, "the file-level before applies");
  assert.equal(unmapped(demands[0]!), false);
  assert.equal(unmapped(demands[1]!), true, "kept with no slot is unmapped");
  assert.equal(unmapped(demands[2]!), false);
  assert.equal(unmapped(demands[3]!), true, "no disposition is unmapped");
});

test("parseBudgets reads key: token lines under the header", () => {
  const budgets = parseBudgets("# floors\n\nsystem: 88\ntool:read: 105\n");
  assert.equal(budgets.get("system"), 88);
  assert.equal(budgets.get("tool:read"), 105);
  assert.equal(budgets.size, 2, "comments and blanks are not units");
});

test("every shipped prompt file satisfies its own class", async () => {
  const prompts = await loadPrompts(promptsDir());
  assert.ok(prompts.has("system"), "the session prompt ships");
  assert.ok(prompts.has("review"), "the review prompt ships");
  for (const [name, text] of prompts) {
    if (name.endsWith(".demands") || name === "budgets") continue;
    const cls: UnitClass = classOf(text);
    assert.deepEqual(
      validate(text, cls),
      [],
      `assets/prompts/${name}.md is not a valid ${cls}`,
    );
  }
});

test("the review prompt the harness sends is the audited spec file", () => {
  assert.ok(REVIEW_PROMPT.trim() !== "", "REVIEW_PROMPT came back empty");
  assert.deepEqual(validate(REVIEW_PROMPT, classOf(REVIEW_PROMPT)), []);
});

test("every arness unit is mapped and inside its budget", async () => {
  const work = await mkdtemp(join(tmpdir(), "arness-prompts-"));
  const cfg = await loadConfig({
    env: {},
    cwd: work,
    dirs: { configDir: join(work, "config"), stateDir: work },
  });
  const host = await createSessionHost(cfg, {
    noExt: true,
    index: false,
    reportSkills: false,
  });
  try {
    const report = audit(host.registry);
    const budgets = parseBudgets(readPrompt("budgets"));
    assert.ok(report.units.length > 20, "the audit saw the real tool list");
    for (const unit of report.units) {
      assert.deepEqual(
        unit.unmapped,
        [],
        `assets/prompts/*: ${unit.id} has unmapped demands`,
      );
      const budget = budgets.get(unit.id);
      assert.ok(
        budget !== undefined,
        `${unit.id} is measured but unbudgeted: add a line to budgets.md`,
      );
      assert.ok(
        unit.tokens <= budget,
        `${unit.id} grew to ${unit.tokens} tokens, over its ${budget} budget`,
      );
    }
  } finally {
    await host.stop("exit");
  }
});

test("the composed system prompt is a pure function of its inputs", async () => {
  const work = await mkdtemp(join(tmpdir(), "arness-prefix-"));
  const cfg = await loadConfig({
    env: {},
    cwd: work,
    dirs: { configDir: join(work, "config"), stateDir: work },
  });
  const skills = await loadSkills(cfg.skills.skillsDir, cfg.cwd);
  const one = await composeSystemPrompt(cfg, skills, "");
  const two = await composeSystemPrompt(cfg, skills, "");
  assert.equal(one, two, "two compositions must be byte-identical");
  // ...and the equality is not vacuous: different inputs, different prompt.
  const withMemory = await composeSystemPrompt(cfg, skills, "a stored fact");
  assert.notEqual(withMemory, one, "memory reaches the prompt");
  assert.ok(one.includes("<!-- contract: session -->"), "the prompt file is in");
});

test("one instructions file: the global one, unless the repo opts in", async () => {
  const work = await mkdtemp(join(tmpdir(), "arness-agents-"));
  const dirs = { configDir: join(work, "config"), stateDir: join(work, "state") };
  await mkdir(dirs.configDir, { recursive: true });
  await writeFile(join(dirs.configDir, "AGENTS.md"), "GLOBAL-RULE");
  await writeFile(join(work, "AGENTS.md"), "PROJECT-ONLY-RULE");
  const cfg = await loadConfig({ env: {}, cwd: work, dirs });
  const skills = await loadSkills(cfg.skills.skillsDir, cfg.cwd);

  const off = await composeSystemPrompt(cfg, skills, "");
  assert.ok(off.includes("GLOBAL-RULE"), "the one instructions file is in");
  assert.ok(
    !off.includes("PROJECT-ONLY-RULE"),
    "a repo's AGENTS.md is not injected unless the repo asks",
  );

  const on = await composeSystemPrompt({ ...cfg, projectAgents: true }, skills, "");
  assert.ok(on.includes("PROJECT-ONLY-RULE"), "the opt-in brings the repo's file in");
});

test("no prompt file carries a clock, a date, or a session counter", async () => {
  const prompts = await loadPrompts(promptsDir());
  // session-host.ts:79-80 states this as a hard invariant and the optimizer has
  // a cache-break detector for it; this is the check that says so at the source.
  const volatile_ = [/\b20\d\d-\d\d-\d\d\b/, /\b\d{1,2}:\d{2}:\d{2}\b/, /\bsession [0-9a-f]{8,}\b/i];
  for (const [name, text] of prompts) {
    for (const pattern of volatile_) {
      assert.ok(
        !pattern.test(text),
        `assets/prompts/${name}.md matches ${pattern}: the cached prefix would move every turn`,
      );
    }
  }
});
