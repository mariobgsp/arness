/**
 * Skills: progressive disclosure, not extension commands.
 *
 * Dozens of skills cannot fit in a system prompt, and one slash command per
 * skill is O(N) code with TUI churn. The loader is O(1): scan the three
 * arness-owned roots, build a capped index, and read a full body only on
 * explicit demand. Full bodies are never injected into the prompt.
 *
 * The index names EVERY skill in an alphabetical roster (nothing is invisible
 * at any count), then spends the remaining budget on `- <name>: <description>`
 * detail lines. Its header names the directory the bodies live in, so a body is
 * reachable from the index alone.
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
  maxEntries?: number;
  maxChars?: number;
  /** Directory holding `<name>/SKILL.md`; defaults to the shipped root. */
  bodiesRoot?: string;
}

/** High enough that the entry cap is not the binding constraint at the 64-skill
 *  scale this loader is sized for; the char cap bites first and honestly. */
export const DEFAULT_MAX_ENTRIES = 80;
export const DEFAULT_MAX_CHARS = 6000;

/** Detail-line description ceiling: the index is a pointer, not a document. */
const RENDER_DESC_CHARS = 100;
/** Roster wrap width, so the all-names line stays readable. */
const ROSTER_WIDTH = 76;

/** Hand-rolled frontmatter, same shape as role files: `---` block,
 *  `key: value` lines. `name` falls back to the directory name,
 *  `description` is collapsed to one line, every other key lands in `meta`
 *  verbatim. Never throws. */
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
  const front = lines.slice(1, end);
  for (let i = 0; i < front.length; i += 1) {
    const line = front[i] ?? "";
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (key === "") continue;
    // YAML block scalar (`|`, `|-`, `>`, `>-`): the value is the indented block
    // that follows. Collapsing it keeps a future port from shipping a literal
    // "|" as the description.
    if (/^[|>][+-]?$/.test(value)) {
      const block: string[] = [];
      while (i + 1 < front.length) {
        const next = front[i + 1] ?? "";
        if (next.trim() !== "" && !/^\s/.test(next)) break;
        i += 1;
        block.push(next.trim());
      }
      value = block.join(" ").trim();
    }
    if (key === "name") {
      if (value !== "") skill.name = value;
    } else if (key === "description") {
      // Newlines collapse to one line; the length is NOT cut here, so `/skill`
      // and any consumer of the parsed model keep the full text. The renderer
      // truncates what goes into the prompt.
      skill.description = value.replace(/\s+/g, " ").trim();
    } else {
      skill.meta[key] = value;
    }
  }
  return skill;
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

export function skillsSeedDir(): string {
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
  problems?: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // missing root: the other roots cover it, never fatal
  }
  const names = entries.map((e) => e.name).sort((a, b) => (a < b ? -1 : 1));
  const seenHere = new Set<string>();
  for (const name of names) {
    const entry = entries.find((e) => e.name === name);
    if (!entry?.isDirectory()) continue;
    try {
      const text = await readFile(join(dir, name, "SKILL.md"), "utf8");
      const skill = parseSkillFile(name, text);
      // Two directories inside ONE root resolving to the same name is a load-time
      // loss, not the intended later-root-wins override: say so. Overrides across
      // roots stay silent, they are the documented overlay behaviour.
      if (seenHere.has(skill.name))
        problems?.push(
          `duplicate skill name "${skill.name}" in ${dir}: ${name}/SKILL.md lost to an earlier directory`,
        );
      seenHere.add(skill.name);
      into.set(skill.name, skill);
    } catch {
      // unreadable skill: skipped, never fatal
    }
  }
}

/** Seeds first, then user and project overlays override. Only arness-owned
 *  paths, never another tool's directories. Duplicate names inside one root are
 *  appended to `problems` (a load-time loss that is otherwise invisible). */
export async function loadSkills(
  skillsDir: string,
  cwd: string,
  extraDirs: string[] = [],
  problems: string[] = [],
): Promise<Map<string, Skill>> {
  const skills = new Map<string, Skill>();
  await loadSkillsDir(skillsSeedDir(), skills, problems);
  await loadSkillsDir(expandHome(skillsDir), skills, problems);
  await loadSkillsDir(join(cwd, ".arness", "skills"), skills, problems);
  for (const dir of extraDirs) await loadSkillsDir(dir, skills, problems);
  return skills;
}

/** Word-boundary cut with a visible ellipsis, never a silent mid-word slice. */
function truncateAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  const head = space > 0 ? cut.slice(0, space) : cut;
  return `${head.trimEnd()}…`;
}

/** Complete alphabetical roster, wrapped: every name, always, at any count. */
function renderRoster(names: string[]): string {
  const lines: string[] = [];
  let line = "all: ";
  for (const name of names) {
    const glued = line === "all: " ? name : `, ${name}`;
    if (line !== "all: " && line.length + glued.length > ROSTER_WIDTH) {
      lines.push(`${line},`);
      line = `  ${name}`;
    } else {
      line += glued;
    }
  }
  lines.push(line);
  return lines.join("\n");
}

/** Capped index block for the system prompt: header naming the bodies root, an
 *  alphabetical roster naming EVERY skill, then `- <name>: <description>`
 *  detail lines while the char budget lasts. Overflow collapses to one line
 *  naming the count, a list command, and the per-skill path, so its remainder
 *  stays reachable. Header, roster and overflow line are always emitted — the
 *  caps bound the detail lines, and `maxChars` is honoured whenever the fixed
 *  parts leave room for any of them. Bodies never appear here. */
export function renderSkillsIndex(
  skills: Map<string, Skill>,
  opts: SkillsIndexOptions = {},
): string {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const root = opts.bodiesRoot ?? skillsSeedDir();
  const names = [...skills.keys()].sort((a, b) => (a < b ? -1 : 1));
  const header = `## Skills (${names.length}) — bodies: ${root}/<name>/SKILL.md`;
  if (names.length === 0) return header;
  const roster = renderRoster(names);
  const overflow = (n: number): string =>
    `- ... (+${n} more: ls ${root}, then read ${root}/<name>/SKILL.md)`;
  const lines: string[] = [header, roster];
  let used = header.length + 1 + roster.length;
  let shown = 0;
  for (const name of names) {
    if (shown >= maxEntries) break;
    const desc = skills.get(name)?.description ?? "";
    const line = `- ${name}: ${truncateAtWord(desc, RENDER_DESC_CHARS)}`;
    // Reserve the overflow line's length, so appending it cannot overshoot.
    const rest = names.length - shown - 1;
    const reserve = rest > 0 ? 1 + overflow(rest).length : 0;
    if (used + 1 + line.length + reserve > maxChars) break;
    lines.push(line);
    used += 1 + line.length;
    shown += 1;
  }
  const rest = names.length - shown;
  if (rest > 0) lines.push(overflow(rest));
  return lines.join("\n");
}
