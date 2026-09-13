/**
 * Deterministic system-prompt assembly.
 *
 * Order is fixed: [static prose][global AGENTS.md][project AGENTS.md]
 * [skills index][memory][ponytail]. No timestamps, no dates, no counters —
 * volatile content here would invalidate the cached prefix every turn. Pure
 * function of its inputs: same parts in, same prompt out. Callers read the
 * files; this module only joins.
 *
 * `memory` is a frozen snapshot taken at session start: re-reading the store
 * per turn would flip the cached prefix on every memory write. See
 * `capabilities/memory.ts`.
 *
 * The prompts surface stays empty but tolerant: `loadPrompts` reads an
 * arness-owned prompts directory and returns {.md name -> body}, yielding an
 * empty map when the directory is missing or holds nothing loadable.
 */

import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export interface SystemPromptParts {
  prose: string;
  globalAgents: string;
  projectAgents: string;
  skillsIndex: string;
  /** Frozen session-start memory block; empty when nothing is stored. */
  memory?: string;
  ponytail: string;
}

export function assembleSystemPrompt(parts: SystemPromptParts): string {
  return [
    parts.prose,
    parts.globalAgents,
    parts.projectAgents,
    parts.skillsIndex,
    parts.memory ?? "",
    parts.ponytail,
  ]
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .join("\n\n");
}

/** A missing or unreadable instructions file is a normal state, never fatal:
 *  the prompt just lacks that part. */
export async function readTextOrEmpty(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

/** Project AGENTS.md: the nearest one above `cwd`, walked to the filesystem
 *  root. Nearest wins so the most specific instructions are the ones applied;
 *  a pure function of the path, so the prompt stays deterministic. */
export async function findProjectAgents(cwd: string): Promise<string> {
  let dir = resolve(cwd);
  for (;;) {
    const text = await readTextOrEmpty(join(dir, "AGENTS.md"));
    if (text.trim() !== "") return text;
    const parent = dirname(dir);
    if (parent === dir) return "";
    dir = parent;
  }
}

export async function loadPrompts(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return out; // no prompts surface yet: empty, never fatal
  }
  for (const file of entries.sort()) {
    if (!file.endsWith(".md")) continue;
    try {
      out.set(
        file.replace(/\.md$/, ""),
        await readFile(join(dir, file), "utf8"),
      );
    } catch {
      // unreadable prompt: skipped, never fatal
    }
  }
  return out;
}
