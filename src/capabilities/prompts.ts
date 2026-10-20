/**
 * Prompt audit: the model-bound text arness owns, measured and checked.
 *
 * Three surfaces, one report: the prompt files in `assets/prompts/`, the
 * descriptions of the tools arness registers itself, and — for reference — the
 * text arness deliberately does NOT own (global/project AGENTS.md, the skills
 * index, the memory block, extension and MCP tools). The last group is the
 * bulk of a real request's prefix and none of it is arness text, so the report
 * names it rather than pretending to budget it.
 *
 * Read-only on purpose. The audit is the harness half of the functional
 * prompting loop: it measures, classifies, and checks the format; the session
 * model does the rewriting, with `assets/prompts/*.demands.md` as its
 * behaviour checklist. An auditor that also wrote the prompt would need a
 * model inside the request path, which is exactly where no model belongs.
 *
 * The two classes, because a session prompt is not a function call:
 *   - `spec` — a real function: fenced `->` signature, return `interface`,
 *     `Constraints`, `Example`. `assets/prompts/review.md` is the reference.
 *   - `contract` — the session prompt: a `<!-- contract: ... -->` marker and an
 *     `Invariants` list. It declares what it governs and refuses to invent a
 *     return type for a whole session of model behaviour.
 *
 * Token counts come from the one estimator the optimizer already prices with
 * (`core/tokens.ts`), so a number in this report and a number in `/savings`
 * are the same currency. `before:` is recorded in the demands file, because
 * after the rewrite the original text exists only in git history — which has
 * nothing to say about a freshly cloned tree.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { estimateTokens } from "../core/tokens.ts";
import { promptsDir } from "../core/system-prompt.ts";
import type { ToolOutcome, ToolRegistry } from "../tools/registry.ts";

export type UnitClass = "spec" | "contract" | "tool";

export interface Demand {
  id: string;
  tool?: string;
  before?: number;
  demand: string;
  disposition: "kept" | "deleted";
  slot?: string;
  reason?: string;
}

export interface Unit {
  /** `system`, `review`, or `tool:<name>`. */
  id: string;
  name: string;
  cls: UnitClass;
  tokens: number;
  before?: number;
  /** Format problems, if any. */
  problems: string[];
  /** Demand ids in this unit's demands file with no usable disposition. */
  unmapped: string[];
  /** The text itself, so the caller can print a skeleton or measure it. */
  text: string;
}

export interface AuditReport {
  units: Unit[];
  /** Tools arness does not own: extension and MCP passthrough. */
  excluded: { name: string; tokens: number }[];
  excludedTokens: number;
  promptsDir: string;
}

const SPEC_SIGNATURE = /^[ \t]*(?:\/\/[ \t]*)?([a-z][A-Za-z0-9_]*)\(([^)]*)\)[ \t]*->[ \t]*([A-Za-z][A-Za-z0-9_]*)/m;
const CONTRACT_MARKER = /^[ \t]*<!--\s*contract:/m;

/** `spec` unless the file declares itself a contract. */
export function classOf(text: string): UnitClass {
  return CONTRACT_MARKER.test(text) ? "contract" : "spec";
}

/**
 * The four invariants of functional prompting, ported from the skill's
 * validator so arness never shells out to a script in someone's home
 * directory. Class-aware: a contract is checked for its marker and its
 * invariants, and is failed for carrying a signature, because a fake return
 * type on a session prompt is a lie the format invites.
 */
export function validate(text: string, cls: UnitClass): string[] {
  const problems: string[] = [];
  if (cls === "contract") {
    if (!CONTRACT_MARKER.test(text))
      problems.push("missing <!-- contract: ... --> marker on the first line");
    if (!/^Invariants[ \t]*$/m.test(text))
      problems.push("missing Invariants header");
    if (SPEC_SIGNATURE.test(text))
      problems.push(
        "a contract has no return type; the -> signature belongs to a spec",
      );
    return problems;
  }
  const sig = SPEC_SIGNATURE.exec(text);
  if (!sig) problems.push("missing fenced -> signature, e.g. extract(x: string) -> Y");
  if (!/^Constraints[ \t]*$/m.test(text)) problems.push("missing Constraints header");
  if (!/^Example[ \t]*$/m.test(text)) problems.push("missing Example header");
  // A capitalized return type is a promise of a shape; the shape has to exist.
  const ret = sig?.[3] ?? "";
  if (/^[A-Z]/.test(ret) && !new RegExp(`\\binterface\\s+${ret}\\b`).test(text))
    problems.push(`return type ${ret} is capitalized but has no interface`);
  return problems;
}

/** One `## D<n>` block per demand, `key: value` lines beneath it. A file-level
 *  `before:` (before the first block) is the pre-rewrite token count for the
 *  unit; a per-tool override inside a block wins, which is how one aggregate
 *  demands file carries a different baseline for each of 27 tool specs. */
export function parseDemands(text: string): Demand[] {
  const out: Demand[] = [];
  let current: Partial<Demand> | null = null;
  let fileBefore: number | undefined;
  const flush = (): void => {
    if (current && typeof current.demand === "string" && current.id) {
      current.before ??= fileBefore;
      out.push(current as Demand);
    }
    current = null;
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const head = /^##\s+(D\d+)\s*$/.exec(line);
    if (head) {
      flush();
      current = { id: head[1] };
      continue;
    }
    if (!current) {
      const top = /^before:\s*(\d+)$/.exec(line);
      if (top) fileBefore = Number(top[1]);
      continue;
    }
    const kv = /^([a-z]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1] ?? "";
    const value = (kv[2] ?? "").trim();
    if (key === "tool") current.tool = value;
    else if (key === "before") current.before = Number(value) || 0;
    else if (key === "demand") current.demand = value;
    else if (key === "slot") current.slot = value;
    else if (key === "reason") current.reason = value;
    else if (key === "disposition")
      current.disposition = value === "deleted" ? "deleted" : "kept";  }
  flush();
  return out;
}

/** A demand is mapped when it is kept with a slot, or deleted with a reason. */
export function unmapped(d: Demand): boolean {
  return d.disposition === "kept"
    ? d.slot === undefined || d.slot === ""
    : d.disposition !== "deleted" || d.reason === undefined || d.reason === "";
}

/** `key: tokens` lines under the header. */
export function parseBudgets(text: string): Map<string, number> {
  const out = new Map<string, number>();
  let inHeader = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("#")) {
      inHeader = true;
      continue;
    }
    if (!inHeader || line === "") continue;
    const kv = /^([A-Za-z][\w:.-]*):[ \t]*(\d+)$/.exec(line);
    if (kv) out.set(kv[1] ?? "", Number(kv[2] ?? 0));
  }
  return out;
}

function readOr(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** A short spec skeleton, so the rewriting model starts from the shape. */
export function skeleton(cls: UnitClass, name: string): string {
  if (cls === "contract")
    return [
      `<!-- contract: ${name} -->`,
      "",
      "Inputs: <what this prompt is composed from>.",
      "",
      "Invariants",
      "- <one checkable statement>",
    ].join("\n");
  return [
    `// ${name}(<input>: <type>) -> <Output>`,
    `interface <Output> { <field>: <type> }`,
    "",
    "Constraints",
    "- <one checkable statement>",
    "",
    "Example",
    "- input: <smallest input that pins the shape>",
    "  output: <the shape it produces>",
  ].join("\n");
}

function promptUnits(dir: string): Unit[] {
  const units: Unit[] = [];
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return units;
  }
  for (const file of files.sort()) {
    if (!file.endsWith(".md") || file.endsWith(".demands.md")) continue;
    if (file === "budgets.md") continue;
    const name = file.replace(/\.md$/, "");
    const text = readOr(join(dir, file));
    if (text.trim() === "") continue;
    const cls = classOf(text);
    const demands = parseDemands(readOr(join(dir, `${name}.demands.md`)));
    const before = demands.find((d) => d.before !== undefined)?.before;
    units.push({
      id: name,
      name,
      cls,
      tokens: estimateTokens(text),
      before,
      problems: validate(text, cls),
      unmapped: demands.filter(unmapped).map((d) => d.id),
      text,
    });
  }
  return units;
}

function toolUnits(
  registry: ToolRegistry,
  demands: Demand[],
): { units: Unit[]; excluded: { name: string; tokens: number }[] } {
  const units: Unit[] = [];
  const excluded: { name: string; tokens: number }[] = [];
  for (const tool of registry.list()) {
    // arness text is what arness wrote. Extensions and MCP tools are somebody
    // else's description, and rewriting them is not this capability's call.
    if (tool.source === "extension") {
      excluded.push({
        name: tool.name,
        tokens: estimateTokens(
          JSON.stringify({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          }),
        ),
      });
      continue;
    }
    const tokens = estimateTokens(
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }),
    );
    const mine = demands.filter((d) => d.tool === tool.name);
    units.push({
      id: `tool:${tool.name}`,
      name: tool.name,
      cls: "tool",
      tokens,
      before: mine.find((d) => d.before !== undefined)?.before,
      problems: [],
      unmapped: mine.filter(unmapped).map((d) => d.id),
      text: tool.description,
    });
  }
  return { units, excluded };
}

export function audit(registry: ToolRegistry, only?: string): AuditReport {
  const dir = promptsDir();
  const prompts = promptUnits(dir);
  const toolDemands = parseDemands(readOr(join(dir, "tools.demands.md")));
  const { units: tools, excluded } = toolUnits(registry, toolDemands);
  let units = [...prompts, ...tools];
  if (only !== undefined && only !== "")
    units = units.filter((u) => u.id === only || u.name === only);
  units.sort((a, b) => b.tokens - a.tokens);
  return {
    units,
    excluded,
    excludedTokens: excluded.reduce((sum, e) => sum + e.tokens, 0),
    promptsDir: dir,
  };
}

const row = (u: Unit): string => {
  const before = u.before ?? 0;
  const delta = before > 0 ? `${u.tokens - before}` : "-";
  const verdict = u.problems.length > 0 ? "FORMAT" : "ok";
  return `${u.id}\t${u.cls}\t${u.tokens}\t${before || "-"}\t${delta}\t${verdict}`;
};

export function renderAudit(report: AuditReport, budgets: Map<string, number>) {
  const total = report.units.reduce((s, u) => s + u.tokens, 0);
  const before = report.units.reduce((s, u) => s + (u.before ?? 0), 0);
  const lines = [
    `prompt audit — ${report.units.length} unit${
      report.units.length === 1 ? "" : "s"
    }, ${total} tokens${
      before > 0
        ? ` (was ${before}, ${before - total >= 0 ? "saved" : "grew"} ${Math.abs(before - total)})`
        : ""
    }`,
    `unit\tclass\ttokens\tbefore\tdelta\tverdict`,
    ...report.units.map(row),
  ];
  const fails: string[] = [];
  for (const u of report.units) {
    for (const p of u.problems) fails.push(`${u.id}: ${p}`);
    if (u.unmapped.length > 0)
      fails.push(`${u.id}: unmapped demands ${u.unmapped.join(", ")}`);
    const budget = budgets.get(u.id);
    if (budget !== undefined && u.tokens > budget)
      fails.push(`${u.id}: ${u.tokens} tokens over its ${budget} budget`);
  }
  if (fails.length > 0) lines.push("FAIL", ...fails.map((f) => `- ${f}`));
  else lines.push("all units: format ok, demands mapped, within budget");
  lines.push(
    `excluded, not arness text: global+project AGENTS.md, skills index, memory block, ` +
      `${report.excluded.length} extension tools (${report.excludedTokens} tokens)`,
  );
  lines.push(`prompts dir: ${report.promptsDir}`);
  return lines.join("\n");
}

/**
 * The audit tool, registered against the registry it audits: the tool list is
 * the live one, not a source scan, so a description is measured exactly as the
 * provider will receive it. Stateless — it holds nothing between calls — so
 * there is no session lifecycle to unwind.
 */
export function registerPromptsTool(registry: ToolRegistry): void {
  registry.register({
    name: "prompt_audit",
    description:
      "Audit arness prompts and tool descriptions: tokens vs the recorded before, format, unmapped demands, budget. Read-only.",
    source: "capability",
    parameters: {
      type: "object" as const,
      properties: {
        unit: {
          type: "string" as const,
          description: "unit id, e.g. review or tool:read (default: all)",
        },
      },
      required: [] as string[],
      additionalProperties: false as const,
    },
    async run(args: Record<string, unknown>): Promise<ToolOutcome> {
      const dir = promptsDir();
      const unit = typeof args.unit === "string" ? args.unit : "";
      const budgets = parseBudgets(readOr(join(dir, "budgets.md")));
      const report = audit(registry, unit);
      if (report.units.length === 0)
        return {
          ok: false,
          output: `prompt_audit: no unit matches "${unit}" in ${dir}`,
        };
      const text = renderAudit(report, budgets);
      // A failing audit is still a successful call: the report IS the answer.
      // Exit status belongs to the operator, who reads it; a model that gets
      // ok:false for "your prompt is malformed" learns nothing new.
      return { ok: true, output: text };
    },
  });
}

/** Exported for the tests, which check the two classes without a registry. */
export const internals = { promptUnits, toolUnits, readOr, row };
