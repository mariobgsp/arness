/**
 * Deterministic system-prompt assembly.
 *
 * Order is fixed: [static prose][global AGENTS.md][project AGENTS.md]
 * [skills index][ponytail]. No timestamps, no dates, no counters — volatile
 * content here would invalidate the cached prefix every turn. Pure function
 * of its inputs: same parts in, same prompt out. Callers read the files;
 * this module only joins.
 *
 * The prompts surface stays empty but tolerant: `loadPrompts` reads an
 * arness-owned prompts directory and returns {.md name -> body}, yielding an
 * empty map when the directory is missing or holds nothing loadable.
 */

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export interface SystemPromptParts {
  prose: string;
  globalAgents: string;
  projectAgents: string;
  skillsIndex: string;
  ponytail: string;
}

export function assembleSystemPrompt(parts: SystemPromptParts): string {
  return [
    parts.prose,
    parts.globalAgents,
    parts.projectAgents,
    parts.skillsIndex,
    parts.ponytail,
  ]
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .join("\n\n");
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
