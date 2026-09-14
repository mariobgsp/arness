/**
 * Agent delegation capability, depth-1 blocking in-process spawn.
 *
 * One file: role overlays (arness-owned dirs plus two seed assets, foreign
 * frontmatter keys preserved in `meta`), the `task` tool with depth cap,
 * semaphore, per-child timeout, output cap, pre-spawn token budget, and abort.
 * Accounting flows into the existing `usage` and ledger events only — the
 * child's `runTurn` appends them — reusing the single `chars/4` estimator.
 * `stopAgentCapability` is a no-op plus unregister; there is no child process
 * to kill in-process.
 */

import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentsConfig, ArnessConfig } from "../core/config.ts";
import { runTurn } from "../core/loop.ts";
import type { Session } from "../core/session.ts";
import { estimateTokens } from "../core/tokens.ts";
import type { Provider } from "../providers/types.ts";
import type { Tool, ToolContext, ToolOutcome } from "../tools/registry.ts";
import { ToolRegistry } from "../tools/registry.ts";

export const DEPTH_VAR = "ARNESS_DEPTH";

export interface Role {
  name: string;
  description: string;
  tools: string[];
  body: string;
  meta: Record<string, unknown>;
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

export function currentDepth(
  env: Record<string, string | undefined> = process.env,
): number {
  const n = Number(env[DEPTH_VAR] ?? "0");
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** Hand-rolled frontmatter: `---` block, `key: value` lines, `[a, b]` lists.
 *  Known keys (`name`, `description`, `tools`) are typed; every foreign key
 *  survives in `meta`, never dropped. Never throws. */
export function parseRoleFile(name: string, text: string): Role {
  const role: Role = { name, description: "", tools: [], body: text, meta: {} };
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return role;
  const lines = text.split("\n");
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if ((lines[i] ?? "").trim() === "---") {
      end = i;
      break;
    }
  }
  if (end < 0) return role;
  role.body = lines
    .slice(end + 1)
    .join("\n")
    .trim();
  for (const line of lines.slice(1, end)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (key === "") continue;
    if (key === "name" || key === "description") {
      if (key === "name" && value !== "") role.name = value;
      if (key === "description") role.description = value;
    } else if (key === "tools") {
      const list =
        value.startsWith("[") && value.endsWith("]")
          ? value.slice(1, -1).split(",")
          : value.split(",");
      role.tools = list.map((t) => t.trim()).filter((t) => t !== "");
    } else {
      role.meta[key] = value;
    }
  }
  return role;
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

function seedDir(): string {
  // Compiled single-binary (bun build --compile): import.meta.url points
  // inside $bunfs, so source-relative seeds don't exist; the installer lays
  // assets/ next to the executable instead.
  if (import.meta.url.includes("$bunfs"))
    return join(dirname(process.execPath), "assets", "agents");
  return join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "assets",
    "agents",
  );
}

async function loadDir(dir: string, into: Map<string, Role>): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return; // missing dir: seeds or defaults cover it, never fatal
  }
  for (const file of entries.sort()) {
    if (!file.endsWith(".md")) continue;
    try {
      const text = await readFile(join(dir, file), "utf8");
      const role = parseRoleFile(file.replace(/\.md$/, ""), text);
      into.set(role.name, role);
    } catch {
      // unreadable role: skipped, never fatal
    }
  }
}

/** Seeds first, then user dirs override. Only arness-owned paths, never read
 *  from another harness's directories. Cold-loads every spawn until spawn
 *  latency says otherwise. */
export async function loadRoles(
  rolesDir: string,
  cwd: string,
  extraDirs: string[] = [],
): Promise<Map<string, Role>> {
  const roles = new Map<string, Role>();
  await loadDir(seedDir(), roles);
  await loadDir(expandHome(rolesDir), roles);
  await loadDir(join(cwd, ".arness", "roles"), roles);
  for (const dir of extraDirs) await loadDir(dir, roles);
  return roles;
}

/** Present but sequential in v1: `maxParallel: 1` default, one failing slot
 *  never touches its siblings. */
class Semaphore {
  #permits: number;
  #queue: (() => void)[] = [];
  constructor(permits: number) {
    this.#permits = Math.max(1, Math.trunc(permits));
  }
  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("aborted");
    if (this.#permits > 0) {
      this.#permits -= 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const i = this.#queue.indexOf(resolve);
        if (i >= 0) this.#queue.splice(i, 1);
        reject(new Error("aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#queue.push(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      });
    });
    this.#permits -= 1;
  }
  release(): void {
    this.#permits += 1;
    this.#queue.shift()?.();
  }
}

export interface AgentChildInput {
  description: string;
  role: Role;
  prompt: string;
  maxTokens: number;
  systemPrompt: string;
  signal: AbortSignal;
  depth: number;
}

export interface AgentCapabilityDeps {
  session: Session;
  provider: Provider;
  /** Parent turn config; the child reuses it with only maxTokens overridden. */
  config: ArnessConfig;
  cwd: string;
  ledgerPath?: string;
  systemPrompt?: string;
  /** Test hook: extra role dirs appended last (highest precedence). */
  rolesDirs?: string[];
  /** Test hook: replaces the in-process `runTurn` child. */
  runChild?: (input: AgentChildInput) => Promise<string>;
}

export interface AgentManager {
  stop(): Promise<void>;
}

function tryRegister(registry: ToolRegistry, tool: Tool): boolean {
  if (registry.has(tool.name)) {
    console.error(
      `arness: agents: skipping tool "${tool.name}": name collision`,
    );
    return false;
  }
  registry.register(tool);
  return true;
}

function capOutput(
  text: string,
  cap: number,
): { text: string; truncated: boolean } {
  if (text.length <= cap) return { text, truncated: false };
  return {
    text: `${text.slice(0, cap)}\u2026[truncated ${text.length - cap} chars]\u2026`,
    truncated: true,
  };
}

/**
 * Least-privilege allowlist, exported so tests can prove what reaches a child:
 * only tools the role names, never `task` (depth backstop), unknown names
 * ignored, empty list means a tool-less child. The role file's `tools:` list
 * used to be decorative while children held bash and write.
 */
export function filterChildTools(
  all: Tool[],
  role: Pick<Role, "tools">,
): Tool[] {
  const allowed = new Set(
    (role.tools ?? []).map((t) => t.trim().toLowerCase()),
  );
  return all.filter(
    (tool) => tool.name !== "task" && allowed.has(tool.name.toLowerCase()),
  );
}

function quoteChild(role: string, depth: number, json: string): string {
  const date = new Date().toISOString().slice(0, 10);
  // The role slot carries a model-supplied fallback name: same delimiter-break
  // risk as a URL, same one-line sanitize.
  const safeRole = role.replace(/[\[\]\r\n]/g, "");
  return `[untrusted agent: ${safeRole} depth ${depth} fetched ${date}]${json}[/untrusted]`;
}

function normalizeChild(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") {
    return JSON.stringify({
      summary: "",
      findings: [],
      files: [],
      followUps: [],
    });
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed) && typeof parsed.summary === "string") {
      return JSON.stringify({
        summary: parsed.summary,
        findings: Array.isArray(parsed.findings) ? parsed.findings : [],
        files: Array.isArray(parsed.files) ? parsed.files : [],
        followUps: Array.isArray(parsed.followUps) ? parsed.followUps : [],
      });
    }
  } catch {
    // not JSON: wrapped below as the summary
  }
  return JSON.stringify({
    summary: trimmed,
    findings: [],
    files: [],
    followUps: [],
  });
}

export async function startAgentCapability(
  cfg: AgentsConfig,
  registry: ToolRegistry,
  deps: AgentCapabilityDeps,
): Promise<AgentManager> {
  const depth = currentDepth();
  // Depth 1 or deeper: `task` is not registered, so a nested spawn surfaces as
  // a parent-visible unknown-tool message instead of a fork bomb.
  if (depth >= Math.max(1, cfg.maxDepth)) return { stop: async () => {} };

  // Parallel fan-out above 1 is accepted by config but not enabled: depth
  // currently rides process.env around an await, which interleaves under real
  // parallelism. Clamp until depth travels explicitly rather than globally.
  const parallel = Math.min(1, cfg.maxParallel);
  if (parallel !== cfg.maxParallel)
    console.error(
      `arness: agents.maxParallel ${cfg.maxParallel} not enabled in v1; running sequential`,
    );
  const sem = new Semaphore(parallel);
  const basePrompt = deps.systemPrompt ?? "";

  const defaultRunChild = async (input: AgentChildInput): Promise<string> => {
    const childRegistry = new ToolRegistry();
    for (const tool of filterChildTools(registry.list(), input.role))
      childRegistry.register(tool);
    const parentBranch = deps.session.currentBranchId;
    const fork = await deps.session.forkBranch();
    const prev = process.env[DEPTH_VAR];
    process.env[DEPTH_VAR] = String(input.depth);
    try {
      const result = await runTurn(
        {
          provider: deps.provider,
          session: deps.session,
          registry: childRegistry,
          config: { ...deps.config, maxTokens: input.maxTokens },
          cwd: deps.cwd,
          ...(deps.ledgerPath ? { ledgerPath: deps.ledgerPath } : {}),
          systemPrompt: `${basePrompt}\n\n${input.role.body}`.trim(),
          maxSteps: 8,
          signal: input.signal,
        },
        input.prompt,
      );
      return result.text;
    } finally {
      if (prev === undefined) delete process.env[DEPTH_VAR];
      else process.env[DEPTH_VAR] = prev;
      try {
        await deps.session.switchBranch(parentBranch);
      } catch {
        void fork;
      }
    }
  };

  tryRegister(registry, {
    name: "task",
    description:
      "Delegate to a child agent (depth-1, blocking). Returns capped JSON quoted as untrusted.",
    source: "capability",
    parameters: {
      type: "object",
      properties: {
        description: { type: "string", description: "short task label" },
        role: { type: "string", description: "role overlay (default explore)" },
        prompt: { type: "string", description: "full child prompt" },
        maxTokens: {
          type: "number",
          description: "child output cap (default 2000)",
        },
        timeoutMs: {
          type: "number",
          description: "child timeout (default 120000)",
        },
      },
      required: ["description", "prompt"],
      additionalProperties: false,
    },
    async run(args, ctx: ToolContext): Promise<ToolOutcome> {
      const startedAt = Date.now();
      const description = String(args.description ?? "").trim();
      const prompt = String(args.prompt ?? "");
      if (description === "" || prompt === "")
        return {
          ok: false,
          output: "task failed: description and prompt are required",
        };
      if (estimateTokens(prompt) > cfg.maxChildTokens)
        return {
          ok: false,
          output: `task failed: prompt exceeds pre-spawn token budget (${cfg.maxChildTokens} tokens)`,
        };
      // Model-supplied, so capped like fetch: an unbounded timeoutMs would
      // block the turn for hours.
      const timeoutMs = Math.min(
        300_000,
        typeof args.timeoutMs === "number" && args.timeoutMs > 0
          ? Math.trunc(args.timeoutMs)
          : cfg.timeoutMs,
      );
      const maxTokens =
        typeof args.maxTokens === "number" && args.maxTokens > 0
          ? Math.trunc(args.maxTokens)
          : 2000;
      let release: (() => void) | null = null;
      try {
        if (ctx.signal?.aborted) return { ok: false, output: "task aborted" };
        await sem.acquire(ctx.signal);
        release = (): void => sem.release();
        const roles = await loadRoles(cfg.rolesDir, deps.cwd, deps.rolesDirs);
        const roleName =
          typeof args.role === "string" && args.role !== ""
            ? args.role
            : "explore";
        const role = roles.get(roleName) ?? {
          name: roleName,
          description: "",
          tools: [],
          body: "",
          meta: {},
        };
        const ctl = new AbortController();
        const onAbort = (): void => ctl.abort();
        ctx.signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => ctl.abort(), timeoutMs);
        timer.unref?.();
        const childDepth = depth + 1;
        let raw: string;
        try {
          const run = deps.runChild ?? defaultRunChild;
          raw = await run({
            description,
            role,
            prompt,
            maxTokens,
            systemPrompt: basePrompt,
            signal: ctl.signal,
            depth: childDepth,
          });
        } catch (err) {
          if (ctl.signal.aborted && !ctx.signal?.aborted)
            return {
              ok: false,
              output: `task failed: child timed out after ${timeoutMs}ms`,
            };
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === "aborted" || ctx.signal?.aborted)
            return { ok: false, output: "task aborted" };
          return { ok: false, output: `task failed: ${msg}` };
        } finally {
          clearTimeout(timer);
          ctx.signal?.removeEventListener("abort", onAbort);
        }
        if (ctl.signal.aborted && !ctx.signal?.aborted)
          return {
            ok: false,
            output: `task failed: child timed out after ${timeoutMs}ms`,
          };
        const normalized = normalizeChild(raw);
        const { text, truncated } = capOutput(normalized, cfg.maxOutputChars);
        const ms = Date.now() - startedAt;
        return {
          ok: true,
          output: quoteChild(role.name, childDepth, text),
          meta: {
            role: role.name,
            depth: childDepth,
            tokens: estimateTokens(raw),
            ms,
            truncated,
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, output: `task failed: ${msg}` };
      } finally {
        release?.();
      }
    },
  });

  return {
    async stop(): Promise<void> {
      registry.unregister("task"); // no-op plus unregister; no process to kill
    },
  };
}

export async function stopAgentCapability(mgr: AgentManager): Promise<void> {
  await mgr.stop();
}
