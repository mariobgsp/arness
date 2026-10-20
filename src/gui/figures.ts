/**
 * Figures: a persistent assistant identity, and a Role promoted.
 *
 * A figure is a role file in the config dir that has been given a name you
 * return to. It gains exactly three things a subagent role does not have:
 *
 *   1. its own session history (its own log, so its own branches)
 *   2. its durable rules folded into the session's ONE system prompt
 *   3. its own prefix, therefore its own cache — labelled as expected
 *
 * There is deliberately no new frontmatter dialect. `parseRoleFile` already
 * keeps unknown keys in `meta` rather than dropping them, so a figure is a role
 * file plus a few well-known keys, and a role that gains those keys keeps
 * working as a role.
 *
 * Memory stays global (see CONTEXT.md): a figure changes the rules, not the
 * facts. Two figures therefore share one memory store by design.
 */

import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { ArnessConfig } from "../core/config.ts";

export interface Figure {
  name: string;
  description: string;
  /** Durable rules. Injected into the system prompt; must stay true. */
  rules: string;
  /** Least-privilege tool allowlist. Empty means "inherit everything". */
  tools: string[];
  /** Model override. Empty means "inherit the session's model". */
  model: string;
  /** Where it was defined, for display. Never used to load. */
  source: string;
  meta: Record<string, unknown>;
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isValidFigureName(name: string): boolean {
  return NAME_RE.test(name);
}

/** Directory roots, in resolution order. Later wins on a name collision, which
 *  matches how roles and skills already resolve — one rule, not two. */
export function figureRoots(cfg: ArnessConfig): string[] {
  return [
    join(cfg.configDir, "figures"),
    join(cfg.cwd, ".arness", "figures"),
  ];
}

/** A hand-rolled frontmatter read, matching `parseRoleFile`'s dialect: `---`
 *  block of `key: value`, `[a, b]` or bare comma lists, everything unrecognized
 *  kept in `meta`. */
function parseFigureFile(
  text: string,
  name: string,
  source: string,
): Figure | null {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  const head = m[1] ?? "";
  const body = (m[2] ?? "").trim();

  const meta: Record<string, unknown> = {};
  let description = "";
  let tools: string[] = [];
  let model = "";
  let declaredName = "";

  for (const line of head.split("\n")) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    const raw = line.slice(at + 1).trim();
    switch (key) {
      case "name":
        declaredName = raw;
        break;
      case "description":
        description = raw;
        break;
      case "model":
        model = raw;
        break;
      case "tools": {
        const inner = raw.startsWith("[") && raw.endsWith("]")
          ? raw.slice(1, -1)
          : raw;
        tools = inner
          .split(",")
          .map((t) => t.trim().replace(/^["']|["']$/g, ""))
          .filter((t) => t !== "");
        break;
      }
      default:
        meta[key] = raw; // never dropped
    }
  }
  // The filename is the identity; a mismatched `name:` is kept, not obeyed,
  // because two files claiming one name is the confusing case.
  if (declaredName !== "" && declaredName !== name) meta.name = declaredName;
  return { name, description, rules: body, tools, model, source, meta };
}

export async function loadFigures(cfg: ArnessConfig): Promise<Figure[]> {
  const out = new Map<string, Figure>();
  for (const root of figureRoots(cfg)) {
    let files: string[];
    try {
      files = await readdir(root);
    } catch {
      continue; // a missing directory is normal, never an error
    }
    for (const file of files.sort()) {
      if (!file.endsWith(".md")) continue;
      const name = file.slice(0, -3);
      if (!isValidFigureName(name)) continue;
      let text: string;
      try {
        text = await readFile(join(root, file), "utf8");
      } catch {
        continue;
      }
      const parsed = parseFigureFile(text, name, root);
      if (parsed) out.set(name, parsed); // later root wins
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function loadFigure(
  cfg: ArnessConfig,
  name: string,
): Promise<Figure | null> {
  if (!isValidFigureName(name)) return null;
  const all = await loadFigures(cfg);
  return all.find((f) => f.name === name) ?? null;
}

/** The default figure used when none is named. It has no file, no rules, and no
 *  override — it is the plain harness, so "no figure" stays a real state rather
 *  than a half-configured one. */
export function defaultFigure(): Figure {
  return {
    name: "",
    description: "the plain harness: no figure, no extra rules",
    rules: "",
    tools: [],
    model: "",
    source: "",
    meta: {},
  };
}

/** Write a new figure. Idempotent by design: creating a figure that already
 *  exists overwrites it, because the alternative — silently refusing — leaves
 *  the user editing files by hand with no feedback. */
export async function saveFigure(
  cfg: ArnessConfig,
  figure: Pick<Figure, "name" | "description" | "rules" | "tools" | "model">,
): Promise<{ ok: boolean; path: string; message: string }> {
  if (!isValidFigureName(figure.name))
    return {
      ok: false,
      path: "",
      message: "a figure name must be lowercase letters, digits, dash or underscore",
    };
  const root = figureRoots(cfg)[0] ?? "";
  const path = join(root, `${figure.name}.md`);
  const head = [
    "---",
    `name: ${figure.name}`,
    `description: ${figure.description}`,
    `tools: [${figure.tools.join(", ")}]`,
    `model: ${figure.model}`,
    "---",
  ].join("\n");
  await mkdir(root, { recursive: true });
  await writeFile(path, `${head}\n${figure.rules.trim()}\n`, "utf8");
  return { ok: true, path, message: `wrote ${path}` };
}

/** The block appended to the session prompt for a figure.
 *
 * It goes in the PROMPT, once, at session start — never per turn. Re-reading it
 * would shift the cached prefix on every write, which is exactly the regression
 * the optimizer exists to prevent. */
export function figurePromptBlock(figure: Figure | null): string {
  if (!figure || figure.name === "") return "";
  const lines: string[] = [];
  if (figure.description !== "") lines.push(figure.description);
  if (figure.rules !== "") lines.push(figure.rules);
  if (lines.length === 0) return "";
  return [
    `## Figure: ${figure.name}`,
    "",
    "Durable rules for this conversation. Everything not stated here is an",
    "ordinary request in the chat box; these stay true until the figure changes.",
    "",
    ...lines,
  ].join("\n");
}
