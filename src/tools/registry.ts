/**
 * One registry, one namespace rule. The parameter check is hand-written
 * (~25 lines) instead of pulling in a schema library: tool arguments come from
 * a model, so the job is "reject obviously wrong", not "validate a spec".
 */

import type { ToolSpec } from "../providers/types.ts";

export type ParamType = "string" | "number" | "boolean" | "array" | "object";

export interface ParamSpec {
  type: ParamType;
  description?: string;
  items?: ParamSpec;
  enum?: string[];
}

export interface ToolSchema {
  type: "object";
  properties: Record<string, ParamSpec>;
  required?: string[];
  /** Default: tolerate extra keys (models add noise), but see additionalProperties:false. */
  additionalProperties?: boolean;
}

export interface ToolOutcome {
  ok: boolean;
  output: string;
  meta?: Record<string, unknown>;
}

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
}

export interface Tool {
  name: string;
  description: string;
  parameters: ToolSchema;
  source: "core" | "capability" | "extension";
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome>;
}

export class ToolError extends Error {}

/**
 * Namespace rule: `_` groups capabilities (`lsp_diagnostics`).
 *
 * The separator is `_` and not `.` because a tool name is transmitted as a
 * provider function name, and providers constrain those to `[a-zA-Z0-9_-]`.
 * A dot passes every local check — fixtures accept it, `--dry-run` never sends
 * a request — and then 400s the WHOLE turn at the wire, naming one tool and
 * killing every other tool in the same request. Rejecting it here turns that
 * silent, ship-blocking wire failure into one loud error at registration.
 */
export function validateToolName(name: string): string | null {
  if (name === "") return "tool name is empty";
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
    return (
      `invalid tool name "${name}": letters, digits, _ and - only, starting ` +
      `with a letter (provider function-name charset; a dot is not usable)`
    );
  }
  return null;
}

export function checkParams(schema: ToolSchema, args: unknown): string | null {
  if (typeof args !== "object" || args === null || Array.isArray(args))
    return "arguments must be an object";
  const obj = args as Record<string, unknown>;
  for (const key of schema.required ?? []) {
    if (obj[key] === undefined) return `missing required parameter "${key}"`;
  }
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    const spec = schema.properties[key];
    if (!spec) {
      if (schema.additionalProperties === false)
        return `unknown parameter "${key}"`;
      continue;
    }
    const problem = checkValue(key, value, spec);
    if (problem) return problem;
  }
  return null;
}

function checkValue(
  key: string,
  value: unknown,
  spec: ParamSpec,
): string | null {
  const actual = Array.isArray(value) ? "array" : typeof value;
  if (actual !== spec.type)
    return `parameter "${key}" must be ${spec.type}, got ${actual}`;
  if (spec.enum && !spec.enum.includes(String(value))) {
    return `parameter "${key}" must be one of ${spec.enum.join(", ")}`;
  }
  if (spec.type === "array" && spec.items) {
    for (const item of value as unknown[]) {
      const problem = checkValue(`${key}[]`, item, spec.items);
      if (problem) return problem;
    }
  }
  return null;
}

export class ToolRegistry {
  #tools = new Map<string, Tool>();

  register(tool: Tool): void {
    const problem = validateToolName(tool.name);
    if (problem) throw new ToolError(problem);
    if (this.#tools.has(tool.name))
      throw new ToolError(`duplicate tool name: ${tool.name}`);
    this.#tools.set(tool.name, tool);
  }

  has(name: string): boolean {
    return this.#tools.has(name);
  }

  /** Remove one tool by name. No-op when absent; for capability re-lists. */
  unregister(name: string): void {
    this.#tools.delete(name);
  }

  get(name: string): Tool | undefined {
    return this.#tools.get(name);
  }

  list(): Tool[] {
    return [...this.#tools.values()];
  }

  specs(): ToolSpec[] {
    return this.list().map((t) => ({
      name: t.name,
      description: t.description,
      parameters: { ...t.parameters },
    }));
  }

  /** Never throws: a bad tool call is a tool_result like any other. */
  async run(
    name: string,
    args: unknown,
    ctx: ToolContext,
  ): Promise<ToolOutcome> {
    const tool = this.#tools.get(name);
    if (!tool) return { ok: false, output: `unknown tool: ${name}` };
    let parsed: unknown = args;
    if (typeof args === "string") {
      try {
        parsed = args.trim() === "" ? {} : JSON.parse(args);
      } catch (err) {
        return {
          ok: false,
          output: `invalid arguments for ${name}: not JSON (${errText(err)})`,
        };
      }
    }
    const problem = checkParams(tool.parameters, parsed);
    if (problem)
      return { ok: false, output: `invalid arguments for ${name}: ${problem}` };
    try {
      return await tool.run(parsed as Record<string, unknown>, ctx);
    } catch (err) {
      return { ok: false, output: `${name} failed: ${errText(err)}` };
    }
  }
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
