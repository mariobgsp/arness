/**
 * Skills: progressive disclosure, not extension commands.
 *
 * Dozens of skills cannot fit in a system prompt, and one slash command per
 * skill is O(N) code with TUI churn. The loader is O(1): scan the three
 * arness-owned roots, build a capped index of one line per skill, and read a
 * full body only on explicit `/skill <name>` demand. Full bodies are never
 * injected into the prompt.
 *
 * Roots low to high: bundled `assets/skills/`, user `skillsDir`, then
 * `<cwd>/.arness/skills/`. One `SKILL.md` per directory, later roots win on
 * name collision, a missing root is skipped never fatal. Unknown frontmatter
 * keys survive in `meta`, never dropped. The loaded map is the frozen
 * snapshot: held from session start, never re-scanned mid-session (a rescan
 * would shift the cached prefix every turn).
 */

import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Skill {
  name: string;
  description: string;
  body: string;
  meta: Record<string, unknown>;
}

export interface SkillsIndexOptions {
  maxEntries: number;
  maxChars: number;
}

export const DEFAULT_MAX_ENTRIES = 40;
export const DEFAULT_MAX_CHARS = 4000;

/** One-line description ceiling: the index stays scannable. */
const DESCRIPTION_CHARS = 200;

/** Hand-rolled frontmatter, same shape as role files: `---` block,
 *  `key: value` lines. `name` falls back to the directory name,
 *  `description` is collapsed to one line and truncated, every other key
 *  lands in `meta` verbatim. Never throws. */
export function parseSkillFile(dirName: string, text: string): Skill {
  const skill: Skill = {
    name: dirName,
    description: "",
    body: text,
    meta: {},
  };
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return skill;
  const lines = text.split("\n");
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if ((lines[i] ?? "").trim() === "---") {
      end = i;
      break;
    }
  }
  if (end < 0) return skill;
  skill.body = lines
    .slice(end + 1)
    .join("\n")
    .trim();
  for (const line of lines.slice(1, end)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (key === "") continue;
    if (key === "name") {
      if (value !== "") skill.name = value;
    } else if (key === "description") {
      skill.description = value
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, DESCRIPTION_CHARS);
    } else {
      skill.meta[key] = value;
    }
  }
  return skill;
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

function seedDir(): string {
  return join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "assets",
    "skills",
  );
}

async function loadSkillsDir(
  dir: string,
  into: Map<string, Skill>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // missing root: the other roots cover it, never fatal
  }
  const names = entries
    .map((e) => e.name)
    .sort((a, b) => (a < b ? -1 : 1));
  for (const name of names) {
    const entry = entries.find((e) => e.name === name);
    if (!entry?.isDirectory()) continue;
    try {
      const text = await readFile(join(dir, name, "SKILL.md"), "utf8");
      const skill = parseSkillFile(name, text);
      into.set(skill.name, skill);
    } catch {
      // unreadable skill: skipped, never fatal
    }
  }
}

/** Seeds first, then user and project overlays override. Only arness-owned
 *  paths, never another tool's directories. */
export async function loadSkills(
  skillsDir: string,
  cwd: string,
  extraDirs: string[] = [],
): Promise<Map<string, Skill>> {
  const skills = new Map<string, Skill>();
  await loadSkillsDir(seedDir(), skills);
  await loadSkillsDir(expandHome(skillsDir), skills);
  await loadSkillsDir(join(cwd, ".arness", "skills"), skills);
  for (const dir of extraDirs) await loadSkillsDir(dir, skills);
  return skills;
}

/** Capped index block for the system prompt: header plus one line per skill,
 *  alpha-sorted, at most `maxEntries` lines and `maxChars` chars. Overflow
 *  collapses to one line naming the remainder; bodies never appear here. */
export function renderSkillsIndex(
  skills: Map<string, Skill>,
  opts: SkillsIndexOptions = {
    maxEntries: DEFAULT_MAX_ENTRIES,
    maxChars: DEFAULT_MAX_CHARS,
  },
): string {
  const names = [...skills.keys()].sort((a, b) => (a < b ? -1 : 1));
  const header = `## Skills (${names.length})`;
  const lines: string[] = [header];
  let used = header.length;
  let shown = 0;
  for (const name of names) {
    const desc = skills.get(name)?.description ?? "";
    const line = `- ${name}: ${desc}`;
    if (shown >= opts.maxEntries || used + 1 + line.length > opts.maxChars)
      break;
    lines.push(line);
    used += 1 + line.length;
    shown += 1;
  }
  const rest = names.length - shown;
  if (rest > 0) lines.push(`- ... (+${rest} more, read SKILL.md)`);
  return lines.join("\n");
}
