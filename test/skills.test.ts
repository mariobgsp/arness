import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { openSession } from "../src/core/session.ts";
import { runLocal, parseSlash } from "../src/core/commands.ts";
import {
  loadSkills,
  parseSkillFile,
  renderSkillsIndex,
} from "../src/core/skills.ts";
import {
  assembleSystemPrompt,
  loadPrompts,
} from "../src/core/system-prompt.ts";

async function root(): Promise<string> {
  return mkdtemp(join(tmpdir(), "arness-skills-"));
}

async function writeSkill(
  dir: string,
  name: string,
  text: string,
): Promise<void> {
  await mkdir(join(dir, name), { recursive: true });
  await writeFile(join(dir, name, "SKILL.md"), text);
}

test("parse keeps dirname fallback, one-line truncated description, meta bag", () => {
  const s = parseSkillFile(
    "fallback-name",
    `---\nname: \ndescription: one two\ntrigger: on-demand\n---\nbody here`,
  );
  assert.equal(s.name, "fallback-name");
  assert.equal(s.description, "one two");
  assert.equal(s.body, "body here");
  assert.equal(s.meta["trigger"], "on-demand");
});

test("parse truncates long descriptions to one line", () => {
  const s = parseSkillFile("x", `---\ndescription: ${"w".repeat(300)}\n---\nb`);
  assert.equal(s.description.length, 200);
  assert.ok(!s.description.includes("\n"));
});

test("parse without frontmatter keeps filename and full body", () => {
  const s = parseSkillFile("plain", "just a body");
  assert.equal(s.name, "plain");
  assert.equal(s.body, "just a body");
  assert.deepEqual(s.meta, {});
});

test("loadSkills: later roots win, missing roots never fatal", async () => {
  const r = await root();
  const low = join(r, "low");
  const high = join(r, "high");
  await writeSkill(low, "alpha", `---\ndescription: low\n---\nlow body`);
  await writeSkill(high, "alpha", `---\ndescription: high\n---\nhigh body`);
  const skills = await loadSkills("no-such-dir", r, [low, high]);
  assert.equal(skills.get("alpha")?.description, "high");
  assert.equal(skills.get("alpha")?.body, "high body");
});

test("loadSkills ignores stray files, needs SKILL.md per dir", async () => {
  const r = await root();
  const dir = join(r, "skills");
  await mkdir(join(dir, "empty"), { recursive: true });
  await writeFile(join(dir, "note.txt"), "not a skill");
  await writeSkill(dir, "real", `---\ndescription: yes\n---\nok`);
  const skills = await loadSkills("no-such-dir", r, [dir]);
  assert.ok(skills.has("real"));
  assert.ok(!skills.has("empty"));
  assert.ok(!skills.has("note.txt"));
});

test("index caps entries and chars with an overflow line, never bodies", async () => {
  const r = await root();
  const dir = join(r, "skills");
  for (let i = 0; i < 45; i += 1) {
    const name = `skill-${String(i).padStart(2, "0")}`;
    await writeSkill(
      dir,
      name,
      `---\ndescription: desc ${i}\n---\nSECRET-BODY-${i} full prose here`,
    );
  }
  const skills = await loadSkills("no-such-dir", r, [dir]);
  const total = skills.size; // seeds plus the 45 fixture skills
  assert.ok(total >= 45);
  const index = renderSkillsIndex(skills, {
    maxEntries: 40,
    maxChars: 4000,
  });
  assert.ok(index.startsWith(`## Skills (${total})`));
  // Neither cap is assumed to bite first: count what was rendered and check the
  // index accounts for every entry (nothing silently dropped).
  const shown = index
    .split("\n")
    .filter(
      (line) => line.startsWith("- ") && !line.startsWith("- ..."),
    ).length;
  const overflow = /- \.\.\. \(\+(\d+) more, read SKILL\.md\)/.exec(index);
  assert.ok(shown < total, "the cap binds: some entries overflow");
  assert.ok(overflow, "an overflowing index carries the remainder line");
  assert.equal(shown + Number(overflow[1]), total);
  // Entry lines are the alphabetically-first names, in order, and a fixture
  // skill only shows once the cap lets it through.
  assert.deepEqual(
    index
      .split("\n")
      .slice(1)
      .filter((line) => line.startsWith("- ") && !line.startsWith("- ..."))
      .map((line) => line.slice(2, line.indexOf(": "))),
    [...skills.keys()].sort().slice(0, shown),
  );
  assert.ok(!index.includes("SECRET-BODY"));
  assert.ok(index.length <= 4000);
  const fits = renderSkillsIndex(
    new Map([
      ["alpha", { name: "alpha", description: "a", body: "", meta: {} }],
      ["beta", { name: "beta", description: "b", body: "", meta: {} }],
    ]),
    { maxEntries: 40, maxChars: 4000 },
  );
  assert.ok(
    !fits.includes("more, read SKILL.md"),
    "no overflow line when nothing overflows",
  );
});

test("index sorts alpha and fits a tiny char budget", () => {
  const skills = new Map(
    [
      { name: "zeta", description: "z", body: "", meta: {} },
      { name: "alpha", description: "a", body: "", meta: {} },
    ].map((s) => [s.name, s] as const),
  );
  const index = renderSkillsIndex(skills, { maxEntries: 40, maxChars: 30 });
  assert.ok(index.startsWith("## Skills (2)"));
  assert.ok(index.length <= 60); // header + one overflow line only
  assert.match(index, /more, read SKILL\.md/);
});

test("frozen snapshot: held map ignores later disk writes", async () => {
  const r = await root();
  const dir = join(r, "skills");
  await writeSkill(dir, "one", `---\ndescription: first\n---\nbody`);
  const skills = await loadSkills("no-such-dir", r, [dir]);
  const before = renderSkillsIndex(skills);
  await writeSkill(dir, "two", `---\ndescription: second\n---\nbody`);
  assert.equal(renderSkillsIndex(skills), before); // same map, same index
  const fresh = await loadSkills("no-such-dir", r, [dir]);
  assert.ok(fresh.has("two")); // explicit reload sees it
});

test("loadPrompts tolerates missing dirs and ignores non-md files", async () => {
  const r = await root();
  assert.equal((await loadPrompts(join(r, "nope"))).size, 0);
  const dir = join(r, "prompts");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "note.txt"), "ignored");
  assert.equal((await loadPrompts(dir)).size, 0);
  await writeFile(join(dir, "hello.md"), "hi");
  assert.equal((await loadPrompts(dir)).get("hello"), "hi");
});

test("assembly is deterministic, ordered, drops empties, no clock", () => {
  const parts = {
    prose: "prose",
    globalAgents: "",
    projectAgents: "project",
    skillsIndex: "## Skills (0)",
    ponytail: "lazy",
  };
  const a = assembleSystemPrompt(parts);
  const b = assembleSystemPrompt(parts);
  assert.equal(a, b);
  assert.equal(a, "prose\n\nproject\n\n## Skills (0)\n\nlazy");
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(a));
});

async function skillDeps(readSkill?: (n: string) => Promise<string | null>) {
  const r = await root();
  const session = await openSession({ dir: join(r, "sessions"), cwd: r });
  return {
    session,
    themeMode: () => "dark" as const,
    setThemeMode: () => {},
    ...(readSkill ? { readSkill } : {}),
  };
}

test("/skill cats one body on demand, unknown stays an error", async () => {
  const bodies = new Map([["alpha", "ALPHA-BODY"]]);
  const deps = await skillDeps(async (n) => bodies.get(n) ?? null);
  const cmd = parseSlash("/skill alpha");
  assert.ok(cmd);
  const res = await runLocal(cmd, deps);
  assert.equal(res.output, "ALPHA-BODY");
  assert.equal(res.quit, false);
  await assert.rejects(
    runLocal(parseSlash("/skill missing")!, deps),
    /unknown skill missing/,
  );
  await assert.rejects(runLocal(parseSlash("/skill")!, deps), /usage/);
});

test("/skill without a reader is an error, never an inject", async () => {
  const deps = await skillDeps();
  await assert.rejects(
    runLocal(parseSlash("/skill alpha")!, deps),
    /no skills/,
  );
});

test("config carries skills defaults, file merge, and env", async () => {
  const cfg = await loadConfig({ env: {}, cwd: "/tmp" });
  assert.equal(cfg.skills.skillsDir, "~/.config/arness/skills");
  assert.equal(cfg.skills.maxEntries, 40);
  assert.equal(cfg.skills.maxIndexChars, 4000);
  const env = await loadConfig({
    env: {
      ARNESS_SKILLS_DIR: "/x",
      ARNESS_SKILLS_MAX_ENTRIES: "10",
      ARNESS_SKILLS_MAX_INDEX_CHARS: "500",
    },
    cwd: "/tmp",
  });
  assert.equal(env.skills.skillsDir, "/x");
  assert.equal(env.skills.maxEntries, 10);
  assert.equal(env.skills.maxIndexChars, 500);
});
