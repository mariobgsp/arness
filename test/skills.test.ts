import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { openSession } from "../src/core/session.ts";
import { runLocal, parseSlash } from "../src/core/commands.ts";
import {
  DEFAULT_MAX_CHARS,
  DEFAULT_MAX_ENTRIES,
  loadSkills,
  parseSkillFile,
  renderSkillsIndex,
  skillsSeedDir,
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

test("parse keeps dirname fallback, one-line collapsed description, meta bag", () => {
  const s = parseSkillFile(
    "fallback-name",
    `---\nname: \ndescription: one two\ntrigger: on-demand\n---\nbody here`,
  );
  assert.equal(s.name, "fallback-name");
  assert.equal(s.description, "one two");
  assert.equal(s.body, "body here");
  assert.equal(s.meta["trigger"], "on-demand");
});

test("parse collapses a long description to one line WITHOUT cutting it", () => {
  const s = parseSkillFile("x", `---\ndescription: ${"w".repeat(300)}\n---\nb`);
  // The prompt renderer decides what fits; the parsed model keeps full fidelity
  // for `/skill` and any other consumer.
  assert.equal(s.description.length, 300);
  assert.ok(!s.description.includes("\n"));
});

test("parse reads a YAML block scalar, never a literal '|'", () => {
  const s = parseSkillFile(
    "x",
    `---\nname: x\ndescription: |\n  first line\n  second line\nmeta-key: kept\n---\nbody`,
  );
  assert.equal(s.description, "first line second line");
  assert.equal(s.meta["meta-key"], "kept");
  const folded = parseSkillFile(
    "y",
    `---\ndescription: >-\n  folded\n  text\n---\nb`,
  );
  assert.equal(folded.description, "folded text");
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

test("index names every skill in the roster, details capped by entries and chars", async () => {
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
  const names = [...skills.keys()].sort();
  assert.ok(total >= 45);
  const index = renderSkillsIndex(skills, {
    maxEntries: DEFAULT_MAX_ENTRIES,
    maxChars: 4000,
  });
  const lines = index.split("\n");
  assert.equal(
    lines[0],
    `## Skills (${total}) — bodies: ${skillsSeedDir()}/<name>/SKILL.md`,
  );
  // NOTHING is invisible: the roster names every entry, whatever the caps do.
  const roster = lines
    .filter((line) => line.startsWith("all: ") || line.startsWith("  "))
    .join(" ")
    .replace(/\s+/g, " ");
  for (const name of names)
    assert.ok(roster.includes(name), `${name} in roster`);
  // Detail lines are the alphabetically-first names, in order, and the char cap
  // (not the entry cap) decides how many fit.
  const details = lines.filter(
    (line) => line.startsWith("- ") && !line.startsWith("- ..."),
  );
  assert.ok(
    details.length < total,
    "the char cap binds: some entries overflow",
  );
  assert.deepEqual(
    details.map((line) => line.slice(2, line.indexOf(": "))),
    names.slice(0, details.length),
  );
  // The overflow line is actionable: a count, a list command, and a path.
  const overflow =
    /- \.\.\. \(\+(\d+) more: ls (.+), then read \2\/<name>\/SKILL\.md\)$/.exec(
      lines[lines.length - 1] ?? "",
    );
  assert.ok(
    overflow,
    `actionable overflow line, got: ${lines[lines.length - 1]}`,
  );
  assert.equal(overflow[2], skillsSeedDir());
  // Every name is either a detail line or inside the stated overflow count —
  // the tail the detail cap dropped is exactly the tail the line admits to.
  assert.equal(details.length + Number(overflow[1]), total);
  assert.deepEqual(
    names.filter((n) => !details.some((l) => l.startsWith(`- ${n}: `))),
    names.slice(details.length),
  );
  assert.ok(!index.includes("SECRET-BODY"));
  assert.ok(index.length <= 4000, `index ${index.length} within 4000`);
  const fits = renderSkillsIndex(
    new Map([
      ["alpha", { name: "alpha", description: "a", body: "", meta: {} }],
      ["beta", { name: "beta", description: "b", body: "", meta: {} }],
    ]),
    { maxEntries: DEFAULT_MAX_ENTRIES, maxChars: 4000 },
  );
  assert.ok(!fits.includes("more:"), "no overflow line when nothing overflows");
  assert.ok(fits.includes("- alpha: a") && fits.includes("- beta: b"));
});

test("index truncates a detail description at a word boundary, visibly", () => {
  const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
  const index = renderSkillsIndex(
    new Map([
      ["long", { name: "long", description: words, body: "", meta: {} }],
    ]),
    { maxEntries: 10, maxChars: 10_000 },
  );
  const line = index.split("\n").at(-1) ?? "";
  assert.match(line, /…$/);
  assert.ok(
    line.length < words.length,
    "the rendered line is shorter than the full description",
  );
  assert.ok(/\bword\d+…$/.test(line), `cut at a word boundary, got: ${line}`);
  const rendered = line.slice(line.indexOf(": ") + 2);
  assert.ok(rendered.length <= 100, `rendered desc ${rendered.length} <= 100`);
});

test("a tiny char budget still names every skill and states where the bodies are", () => {
  const skills = new Map(
    [
      { name: "zeta", description: "z", body: "", meta: {} },
      { name: "alpha", description: "a", body: "", meta: {} },
    ].map((s) => [s.name, s] as const),
  );
  const index = renderSkillsIndex(skills, { maxEntries: 40, maxChars: 30 });
  const lines = index.split("\n");
  assert.ok(lines[0]?.startsWith("## Skills (2) — bodies: "), lines[0]);
  const roster = lines
    .filter((line) => line.startsWith("all: ") || line.startsWith("  "))
    .join(" ");
  assert.ok(roster.includes("alpha") && roster.includes("zeta"));
  // No detail line fits at all under this budget, and that is stated, not hidden.
  assert.ok(!lines.some((line) => line.startsWith("- zeta:")));
  assert.match(index, /- \.\.\. \(\+2 more: ls .+, then read .+\/SKILL\.md\)$/);
});

test("a duplicate frontmatter name inside one root is reported, not silent", async () => {
  const r = await root();
  const dir = join(r, "skills");
  await writeSkill(
    dir,
    "alpha",
    `---\nname: shared\ndescription: first\n---\nb1`,
  );
  await writeSkill(
    dir,
    "beta",
    `---\nname: shared\ndescription: second\n---\nb2`,
  );
  const problems: string[] = [];
  const skills = await loadSkills("no-such-dir", r, [dir], problems);
  // One of the two directories lost its slot: `shared` exists once, not twice.
  assert.ok(skills.has("shared"));
  assert.equal(
    skills.get("shared")?.description,
    "second",
    "later directory in the root wins",
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? "", /duplicate skill name "shared"/);
});

test("the shipped index carries every SKILL.md on disk within the default caps", async () => {
  const seed = skillsSeedDir();
  const onDisk: string[] = [];
  for (const entry of await readdir(seed, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const ok = await readFile(join(seed, entry.name, "SKILL.md"), "utf8").then(
      () => true,
      () => false,
    );
    if (ok) onDisk.push(entry.name);
  }
  const r = await root();
  const problems: string[] = [];
  const skills = await loadSkills("no-such-dir", r, [], problems);
  assert.deepEqual(problems, []);
  // A load-time loss (name collision, unreadable file) fails here instead of
  // leaving a green suite over a smaller map.
  assert.equal(skills.size, onDisk.length);
  const cfg = await loadConfig({ env: {}, cwd: r });
  const index = renderSkillsIndex(skills, {
    maxEntries: cfg.skills.maxEntries,
    maxChars: cfg.skills.maxIndexChars,
  });
  const roster = index
    .split("\n")
    .filter((line) => line.startsWith("all: ") || line.startsWith("  "))
    .join(" ")
    .replace(/\s+/g, " ");
  for (const name of onDisk)
    assert.ok(roster.includes(name), `${name} in roster`);
  // Pinned to the real budget: one more skill cannot push the fixed parts past
  // the cap unnoticed, and with maxEntries at 80 the entry cap is not what
  // decides what shows.
  assert.ok(
    index.length <= cfg.skills.maxIndexChars,
    `shipped index ${index.length} > cap ${cfg.skills.maxIndexChars}`,
  );
  assert.ok(cfg.skills.maxEntries >= onDisk.length);
  const details = index
    .split("\n")
    .filter((line) => line.startsWith("- ") && !line.startsWith("- ..."));
  assert.ok(details.length > 0, "the budget buys real detail lines");
  const descs = details.map((line) => line.slice(line.indexOf(": ") + 2));
  assert.ok(
    descs.every((desc) => desc.length <= 101),
    "detail descriptions stay pointer-sized",
  );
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
  assert.equal(cfg.skills.maxEntries, DEFAULT_MAX_ENTRIES);
  assert.equal(cfg.skills.maxEntries, 80);
  assert.equal(cfg.skills.maxIndexChars, DEFAULT_MAX_CHARS);
  assert.equal(cfg.skills.maxIndexChars, 6000);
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
