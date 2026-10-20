/**
 * Config resolution: defaults <- ~/.config/arness/arness.json <- env <- CLI.
 * One place, so no other module ever reads process.env for a tunable.
 * Readers tolerate unknown keys; a malformed file is a hard error, never a
 * silent fallback to defaults (a typo in a path is not "no config").
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";

import { readApiKey } from "./auth.ts";

export interface ModelLimits {
  contextWindow: number;
  maxOutputTokens: number;
}

export interface OptimizerConfig {
  /** Anthropic-style tail breakpoint. Off by default: it is a preference, not a
   *  measured result — the active provider does not honour breakpoints at all,
   *  so the ledger has no cache-write tokens to judge it by. See PLAN.md. */
  tailBreakpoint: boolean;
  rtk: boolean;
  /** Lossy: stub tool results from turns before the current one. Off by default,
   *  always reported when on. */
  prune: boolean;
  /** Clamp floor. Reasoning tokens count against max_tokens, so a tiny cap
   *  produces reasoning-only turns. */
  maxTokensFloor: number;
  /** Headroom kept below the context window when clamping. Tens of thousands:
   *  this is what absorbs an estimate that was wrong in the generous direction. */
  reserveTokens: number;
}

export interface ArnessConfig {
  search: SearchConfig;
  agents: AgentsConfig;
  skills: SkillsConfig;
  memory: MemoryConfig;
  review: ReviewConfig;
  todo: TodoConfig;
  mcp: McpConfig;
  lsp: LspConfig;
  model: string;
  provider: string;
  baseUrl: string;
  apiKey: string;
  /** Explicit output cap; the clamp still applies. */
  maxTokens: number | null;
  optimizer: OptimizerConfig;
  notices: NoticesConfig;
  theme: ThemeConfig;
  /** Core approval rules. An empty list means every tool call asks. */
  approvals: ApprovalsConfig;
  /** model-id pattern (substring, `*` wildcard) -> limits. First match wins. */
  modelLimits: Record<string, ModelLimits>;
  configDir: string;
  stateDir: string;
  cwd: string;
  /** Inject the nearest project AGENTS.md, walking up from cwd. Off by
   *  default: one instructions file in the config dir is the rule, and a repo
   *  that wants its own says so here instead of every repo quietly adding a
   *  second copy of the same rules to the prefix. */
  projectAgents: boolean;
}

/** Approval rules live in config as raw data and are parsed by
 *  `core/approvals.ts`. Kept untyped here on purpose: a rule with a bad verdict
 *  must be DROPPED at parse time, and a type would make that a compile error
 *  in a config file the user hand-writes. */
export interface ApprovalsConfig {
  rules?: unknown;
}

/** Theme variant selection. `auto` follows omarchy when a staged theme exists
 *  (missing tokens come from the builtin matching omarchy's own mode, dark
 *  when there is no staged theme at all); `dark`/`light` force a builtin. */
export interface ThemeConfig {
  mode: "auto" | "dark" | "light";
}

export interface NoticesConfig {
  /** Say so when a turn's prompt cache misses unexpectedly. */
  cacheMiss: boolean;
}

export interface SearchConfig {
  provider: string;
  apiKeyEnv: string;
  /** Resolved from env at load; empty means the tool stays disabled. */
  apiKey: string;
  timeoutMs: number;
  maxChars: number;
  maxResults: number;
}

export interface AgentsConfig {
  maxDepth: number;
  maxParallel: number;
  timeoutMs: number;
  maxOutputChars: number;
  maxChildTokens: number;
  rolesDir: string;
}

export interface SkillsConfig {
  skillsDir: string;
  maxEntries: number;
  maxIndexChars: number;
}

/** A foreign store to import facts from once, at session start. Off by default:
 *  nothing outside arness's own state directory is read unless configured. */
export interface MemoryAdoptConfig {
  /** Human label; `"user"` imports into USER.md, anything else into MEMORY.md. */
  name: string;
  path: string;
  mode: "read" | "readwrite";
}

/** Opt-in discipline for the todo capability. Off by default: a plain run
 *  registers no guard tools and vetoes nothing, so its tool list and prompt are
 *  byte-identical to one without this section. */
export interface TodoConfig {
  /** Refuse the first mutating tool call of a turn until a todo list exists, and
   *  register the `crew_open`/`crew_close` close-out bracket. */
  guard: boolean;
}

export interface MemoryConfig {
  /** Hard per-target character caps. The cap is the consolidation engine: an
   *  over-budget write is refused, never truncated. */
  memoryCap: number;
  userCap: number;
  adopt: MemoryAdoptConfig[];
}

/** Auto-learn review cadence. OFF by default: a plain run never forks a branch
 *  and never spends a token reviewing, so the default configuration behaves
 *  exactly like a build without this section. */
export interface ReviewConfig {
  /** Review every N completed turns. `0` = off (the default). */
  everyTurns: number;
  /** Run one review when the session ends. Off by default. */
  onSessionEnd: boolean;
}

export interface McpServerConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Overrides the default 60s `tools/call` timeout only. Null = default. */
  timeoutMs: number | null;
  disabled: boolean;
}

export interface McpConfig {
  servers: Record<string, McpServerConfig>;
}

export interface LspServerConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Overrides the default idle shutdown only. Null = default. */
  idleMs: number | null;
  disabled: boolean;
}

export interface LspConfig {
  servers: Record<string, LspServerConfig>;
  defaultIdleMs?: number | null;
}

export class ConfigError extends Error {}

const DEFAULTS: Omit<
  ArnessConfig,
  "configDir" | "stateDir" | "cwd" | "projectAgents"
> = {
  search: {
    provider: "disabled",
    apiKeyEnv: "ARNESS_BRAVE_KEY",
    apiKey: "",
    timeoutMs: 15_000,
    maxChars: 4000,
    maxResults: 5,
  },
  agents: {
    maxDepth: 1,
    maxParallel: 1,
    timeoutMs: 120_000,
    maxOutputChars: 8000,
    maxChildTokens: 4000,
    rolesDir: "~/.config/arness/roles",
  },
  skills: {
    skillsDir: "~/.config/arness/skills",
    maxEntries: 80,
    maxIndexChars: 6000,
  },
  memory: {
    memoryCap: 2200,
    userCap: 1375,
    adopt: [],
  },
  review: { everyTurns: 0, onSessionEnd: false },
  todo: { guard: false },
  mcp: { servers: {} },
  lsp: { servers: {}, defaultIdleMs: null },
  // Bare id, like `/connect` stores it: the default endpoint is a router that
  // splits on `/` and reads the left half as a provider name, so a prefixed id
  // ("deepseek/deepseek-v4-flash") is a 400 there, not a model.
  model: "deepseek-v4-flash",
  provider: "openai",
  baseUrl: "http://127.0.0.1:20128/v1",
  apiKey: "placeholder",
  maxTokens: null,
  optimizer: {
    tailBreakpoint: false,
    rtk: true,
    prune: false,
    maxTokensFloor: 1024,
    reserveTokens: 32_000,
  },
  notices: { cacheMiss: true },
  theme: { mode: "auto" },
  // No rules: every tool call asks. The safe default, and the reason the
  // approval table lives in core rather than in an optional extension.
  approvals: { rules: [] },
  modelLimits: {
    "*claude*": { contextWindow: 1_000_000, maxOutputTokens: 64_000 },
    "*deepseek*": { contextWindow: 1_048_576, maxOutputTokens: 384_000 },
    "*": { contextWindow: 200_000, maxOutputTokens: 8_192 },
  },
};

export interface ConfigDirs {
  configDir: string;
  stateDir: string;
}

/** OS-native state root: %LOCALAPPDATA% on Windows, XDG or ~/.local/state
 *  elsewhere. Omarchy is Linux-only, so on other systems the omarchy lookup
 *  under this root simply misses and the builtin theme wins. */
export function stateHomeDir(
  env: Record<string, string | undefined> = {},
  os: string = platform(),
): string {
  if (os === "win32")
    return env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  return env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
}

export function defaultDirs(
  env: Record<string, string | undefined> = {},
  os: string = platform(),
): ConfigDirs {
  if (os === "win32") {
    const appData = env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return {
      configDir: env.ARNESS_CONFIG_DIR ?? join(appData, "arness"),
      stateDir: env.ARNESS_STATE_DIR ?? join(stateHomeDir(env, os), "arness"),
    };
  }
  const configHome = env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  const stateHome = stateHomeDir(env, os);
  return {
    configDir: env.ARNESS_CONFIG_DIR ?? join(configHome, "arness"),
    stateDir: env.ARNESS_STATE_DIR ?? join(stateHome, "arness"),
  };
}

export function configPath(configDir: string): string {
  return join(configDir, "arness.json");
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** Merge a parsed file over defaults. Unknown keys are ignored on purpose:
 *  an older binary must not choke on a newer config. */
function mergeFile(
  base: ArnessConfig,
  raw: unknown,
  path: string,
): ArnessConfig {
  if (!isRecord(raw))
    throw new ConfigError(`bad config ${path}: top level must be an object`);
  const out: ArnessConfig = {
    ...base,
    search: { ...base.search },
    agents: { ...base.agents },
    skills: { ...base.skills },
    memory: { ...base.memory, adopt: base.memory.adopt.map((a) => ({ ...a })) },
    review: { ...base.review },
    optimizer: { ...base.optimizer },
    notices: { ...base.notices },
    theme: { ...base.theme },
    approvals: { ...base.approvals },
    todo: { ...base.todo },
    modelLimits: { ...base.modelLimits },
    mcp: { servers: { ...base.mcp.servers } },
    lsp: {
      servers: { ...base.lsp.servers },
      defaultIdleMs: base.lsp.defaultIdleMs,
    },
  };
  const str = (key: "model" | "provider" | "baseUrl" | "apiKey"): void => {
    const v = raw[key];
    if (v === undefined) return;
    if (typeof v !== "string")
      throw new ConfigError(`bad config ${path}: "${key}" must be a string`);
    out[key] = v;
  };
  str("model");
  str("provider");
  str("baseUrl");
  str("apiKey");
  if (raw.approvals !== undefined) {
    if (!isRecord(raw.approvals))
      throw new ConfigError(`bad config ${path}: "approvals" must be an object`);
    // `rules` stays `unknown` on purpose: a bad verdict is dropped by the
    // approval parser, not turned into a config error, so one wrong rule cannot
    // stop the harness from starting.
    out.approvals = { rules: raw.approvals.rules };
  }
  if (raw.maxTokens !== undefined && raw.maxTokens !== null) {
    if (typeof raw.maxTokens !== "number")
      throw new ConfigError(`bad config ${path}: "maxTokens" must be a number`);
    out.maxTokens = raw.maxTokens;
  }
  if (raw.optimizer !== undefined) {
    if (!isRecord(raw.optimizer))
      throw new ConfigError(
        `bad config ${path}: "optimizer" must be an object`,
      );
    const o = raw.optimizer;
    if (typeof o.tailBreakpoint === "boolean")
      out.optimizer.tailBreakpoint = o.tailBreakpoint;
    if (typeof o.rtk === "boolean") out.optimizer.rtk = o.rtk;
    if (typeof o.prune === "boolean") out.optimizer.prune = o.prune;
    if (typeof o.maxTokensFloor === "number")
      out.optimizer.maxTokensFloor = o.maxTokensFloor;
    if (typeof o.reserveTokens === "number")
      out.optimizer.reserveTokens = o.reserveTokens;
  }
  if (raw.notices !== undefined) {
    if (!isRecord(raw.notices))
      throw new ConfigError(`bad config ${path}: "notices" must be an object`);
    if (typeof raw.notices.cacheMiss === "boolean")
      out.notices.cacheMiss = raw.notices.cacheMiss;
  }
  if (raw.modelLimits !== undefined) {
    if (!isRecord(raw.modelLimits))
      throw new ConfigError(
        `bad config ${path}: "modelLimits" must be an object`,
      );
    for (const [pattern, v] of Object.entries(raw.modelLimits)) {
      if (
        !isRecord(v) ||
        typeof v.contextWindow !== "number" ||
        typeof v.maxOutputTokens !== "number"
      ) {
        throw new ConfigError(
          `bad config ${path}: modelLimits["${pattern}"] needs numeric contextWindow + maxOutputTokens`,
        );
      }
      out.modelLimits[pattern] = {
        contextWindow: v.contextWindow,
        maxOutputTokens: v.maxOutputTokens,
      };
    }
  }
  if (raw.mcp !== undefined) {
    if (!isRecord(raw.mcp))
      throw new ConfigError(`bad config ${path}: "mcp" must be an object`);
    if (raw.mcp.servers !== undefined) {
      if (!isRecord(raw.mcp.servers))
        throw new ConfigError(
          `bad config ${path}: "mcp.servers" must be an object`,
        );
      for (const [server, entry] of Object.entries(raw.mcp.servers)) {
        if (!isRecord(entry))
          throw new ConfigError(
            `bad config ${path}: "mcp.servers["${server}"]" must be an object`,
          );
        if (typeof entry.command !== "string" || entry.command === "")
          throw new ConfigError(
            `bad config ${path}: "mcp.servers["${server}"].command" must be a non-empty string`,
          );
        const args = entry.args ?? [];
        if (!Array.isArray(args) || !args.every((a) => typeof a === "string"))
          throw new ConfigError(
            `bad config ${path}: "mcp.servers["${server}"].args" must be an array of strings`,
          );
        const env = entry.env ?? {};
        if (
          !isRecord(env) ||
          !Object.values(env).every((v) => typeof v === "string")
        )
          throw new ConfigError(
            `bad config ${path}: "mcp.servers["${server}"].env" must be a string map`,
          );
        const timeoutMs = entry.timeoutMs ?? null;
        if (timeoutMs !== null && typeof timeoutMs !== "number")
          throw new ConfigError(
            `bad config ${path}: "mcp.servers["${server}"].timeoutMs" must be a number`,
          );
        // NaN would become a 0ms instant timeout in setTimeout; negatives and
        // Infinity are never what anyone meant. Hard error, like everything else here.
        if (
          timeoutMs !== null &&
          (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
        )
          throw new ConfigError(
            `bad config ${path}: "mcp.servers["${server}"].timeoutMs" must be a positive finite number`,
          );
        const disabled = entry.disabled ?? false;
        if (typeof disabled !== "boolean")
          throw new ConfigError(
            `bad config ${path}: "mcp.servers["${server}"].disabled" must be a boolean`,
          );
        out.mcp.servers[server] = {
          command: entry.command,
          args: [...args],
          env: { ...(env as Record<string, string>) },
          timeoutMs,
          disabled,
        };
      }
    }
  }
  if (raw.lsp !== undefined) {
    if (!isRecord(raw.lsp))
      throw new ConfigError(`bad config ${path}: "lsp" must be an object`);
    if (raw.lsp.servers !== undefined) {
      if (!isRecord(raw.lsp.servers))
        throw new ConfigError(
          `bad config ${path}: "lsp.servers" must be an object`,
        );
      for (const [server, entry] of Object.entries(raw.lsp.servers)) {
        if (!isRecord(entry))
          throw new ConfigError(
            `bad config ${path}: "lsp.servers["${server}"]" must be an object`,
          );
        if (typeof entry.command !== "string" || entry.command === "")
          throw new ConfigError(
            `bad config ${path}: "lsp.servers["${server}"].command" must be a non-empty string`,
          );
        const args = entry.args ?? [];
        if (!Array.isArray(args) || !args.every((a) => typeof a === "string"))
          throw new ConfigError(
            `bad config ${path}: "lsp.servers["${server}"].args" must be an array of strings`,
          );
        const env = entry.env ?? {};
        if (
          !isRecord(env) ||
          !Object.values(env).every((v) => typeof v === "string")
        )
          throw new ConfigError(
            `bad config ${path}: "lsp.servers["${server}"].env" must be a string map`,
          );
        const idleMs = entry.idleMs ?? null;
        if (idleMs !== null && typeof idleMs !== "number")
          throw new ConfigError(
            `bad config ${path}: "lsp.servers["${server}"].idleMs" must be a number`,
          );
        if (idleMs !== null && (!Number.isFinite(idleMs) || idleMs <= 0))
          throw new ConfigError(
            `bad config ${path}: "lsp.servers["${server}"].idleMs" must be a positive finite number`,
          );
        const disabled = entry.disabled ?? false;
        if (typeof disabled !== "boolean")
          throw new ConfigError(
            `bad config ${path}: "lsp.servers["${server}"].disabled" must be a boolean`,
          );
        out.lsp.servers[server] = {
          command: entry.command,
          args: [...args],
          env: { ...(env as Record<string, string>) },
          idleMs,
          disabled,
        };
      }
    }
    if (raw.lsp.defaultIdleMs !== undefined && raw.lsp.defaultIdleMs !== null) {
      if (typeof raw.lsp.defaultIdleMs !== "number")
        throw new ConfigError(
          `bad config ${path}: "lsp.defaultIdleMs" must be a number`,
        );
      if (!Number.isFinite(raw.lsp.defaultIdleMs) || raw.lsp.defaultIdleMs <= 0)
        throw new ConfigError(
          `bad config ${path}: "lsp.defaultIdleMs" must be a positive finite number`,
        );
      out.lsp.defaultIdleMs = raw.lsp.defaultIdleMs;
    }
  }
  if (raw.search !== undefined) {
    if (!isRecord(raw.search))
      throw new ConfigError(`bad config ${path}: "search" must be an object`);
    const s = raw.search;
    if (s.provider !== undefined) {
      if (typeof s.provider !== "string")
        throw new ConfigError(
          `bad config ${path}: "search.provider" must be a string`,
        );
      out.search.provider = s.provider;
    }
    if (s.apiKeyEnv !== undefined) {
      if (typeof s.apiKeyEnv !== "string")
        throw new ConfigError(
          `bad config ${path}: "search.apiKeyEnv" must be a string`,
        );
      out.search.apiKeyEnv = s.apiKeyEnv;
    }
    const searchNum = (key: "timeoutMs" | "maxChars" | "maxResults"): void => {
      const v = s[key];
      if (v === undefined) return;
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0)
        throw new ConfigError(
          `bad config ${path}: "search.${key}" must be a positive finite number`,
        );
      out.search[key] = v;
    };
    searchNum("timeoutMs");
    searchNum("maxChars");
    searchNum("maxResults");
    if (typeof s.apiKey === "string" && s.apiKey !== "")
      throw new ConfigError(
        `bad config ${path}: "search.apiKey" must not be set in the file (use the env name in apiKeyEnv)`,
      );
  }
  if (raw.agents !== undefined) {
    if (!isRecord(raw.agents))
      throw new ConfigError(`bad config ${path}: "agents" must be an object`);
    const a = raw.agents;
    const agentsInt = (
      key:
        | "maxDepth"
        | "maxParallel"
        | "timeoutMs"
        | "maxOutputChars"
        | "maxChildTokens",
    ): void => {
      const v = a[key];
      if (v === undefined) return;
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0)
        throw new ConfigError(
          `bad config ${path}: "agents.${key}" must be a positive finite number`,
        );
      out.agents[key] = v;
    };
    agentsInt("maxDepth");
    agentsInt("maxParallel");
    agentsInt("timeoutMs");
    agentsInt("maxOutputChars");
    agentsInt("maxChildTokens");
    if (a.rolesDir !== undefined) {
      if (typeof a.rolesDir !== "string")
        throw new ConfigError(
          `bad config ${path}: "agents.rolesDir" must be a string`,
        );
      out.agents.rolesDir = a.rolesDir;
    }
  }
  if (raw.skills !== undefined) {
    if (!isRecord(raw.skills))
      throw new ConfigError(`bad config ${path}: "skills" must be an object`);
    const s = raw.skills;
    if (s.skillsDir !== undefined) {
      if (typeof s.skillsDir !== "string")
        throw new ConfigError(
          `bad config ${path}: "skills.skillsDir" must be a string`,
        );
      out.skills.skillsDir = s.skillsDir;
    }
    const skillsInt = (key: "maxEntries" | "maxIndexChars"): void => {
      const v = s[key];
      if (v === undefined) return;
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0)
        throw new ConfigError(
          `bad config ${path}: "skills.${key}" must be a positive finite number`,
        );
      out.skills[key] = v;
    };
    skillsInt("maxEntries");
    skillsInt("maxIndexChars");
  }
  if (raw.memory !== undefined) {
    if (!isRecord(raw.memory))
      throw new ConfigError(`bad config ${path}: "memory" must be an object`);
    const m = raw.memory;
    const memoryInt = (key: "memoryCap" | "userCap"): void => {
      const v = m[key];
      if (v === undefined) return;
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0)
        throw new ConfigError(
          `bad config ${path}: "memory.${key}" must be a positive finite number`,
        );
      out.memory[key] = v;
    };
    memoryInt("memoryCap");
    memoryInt("userCap");
    if (m.adopt !== undefined) {
      if (!Array.isArray(m.adopt))
        throw new ConfigError(
          `bad config ${path}: "memory.adopt" must be an array`,
        );
      for (const entry of m.adopt) {
        if (!isRecord(entry))
          throw new ConfigError(
            `bad config ${path}: "memory.adopt[]" must be an object`,
          );
        if (typeof entry.name !== "string" || entry.name === "")
          throw new ConfigError(
            `bad config ${path}: "memory.adopt[].name" must be a non-empty string`,
          );
        if (typeof entry.path !== "string" || entry.path === "")
          throw new ConfigError(
            `bad config ${path}: "memory.adopt[].path" must be a non-empty string`,
          );
        const mode = entry.mode ?? "read";
        if (mode !== "read" && mode !== "readwrite")
          throw new ConfigError(
            `bad config ${path}: "memory.adopt[].mode" must be read|readwrite`,
          );
        out.memory.adopt.push({ name: entry.name, path: entry.path, mode });
      }
    }
  }
  if (raw.review !== undefined) {
    if (!isRecord(raw.review))
      throw new ConfigError(`bad config ${path}: "review" must be an object`);
    const r = raw.review;
    if (r.everyTurns !== undefined) {
      // 0 is the off switch, so negatives stay a hard error rather than
      // silently meaning "off" for someone who meant "every turn".
      if (
        typeof r.everyTurns !== "number" ||
        !Number.isInteger(r.everyTurns) ||
        r.everyTurns < 0
      )
        throw new ConfigError(
          `bad config ${path}: "review.everyTurns" must be a non-negative integer (0 = off)`,
        );
      out.review.everyTurns = r.everyTurns;
    }
    if (r.onSessionEnd !== undefined) {
      if (typeof r.onSessionEnd !== "boolean")
        throw new ConfigError(
          `bad config ${path}: "review.onSessionEnd" must be a boolean`,
        );
      out.review.onSessionEnd = r.onSessionEnd;
    }
  }
  if (raw.todo !== undefined) {
    if (!isRecord(raw.todo))
      throw new ConfigError(`bad config ${path}: "todo" must be an object`);
    const g = raw.todo.guard;
    if (g !== undefined) {
      if (typeof g !== "boolean")
        throw new ConfigError(
          `bad config ${path}: "todo.guard" must be a boolean`,
        );
      out.todo.guard = g;
    }
  }
  if (raw.theme !== undefined) {
    if (!isRecord(raw.theme))
      throw new ConfigError(`bad config ${path}: "theme" must be an object`);
    const m = raw.theme.mode;
    if (m !== undefined) {
      if (m !== "auto" && m !== "dark" && m !== "light")
        throw new ConfigError(
          `bad config ${path}: "theme.mode" must be auto|dark|light`,
        );
      out.theme.mode = m;
    }
  }
  return out;
}

function applyEnv(
  base: ArnessConfig,
  env: Record<string, string | undefined>,
): ArnessConfig {
  const out: ArnessConfig = {
    ...base,
    search: { ...base.search },
    agents: { ...base.agents },
    skills: { ...base.skills },
    memory: { ...base.memory },
    review: { ...base.review },
    optimizer: { ...base.optimizer },
    notices: { ...base.notices },
    theme: { ...base.theme },
    approvals: { ...base.approvals },
    todo: { ...base.todo },
  };
  if (env.ARNESS_SEARCH_PROVIDER)
    out.search.provider = env.ARNESS_SEARCH_PROVIDER;
  // The key itself lives only in the named env var; its absence means the
  // search tool stays disabled, never a crash. The value is never logged.
  out.search.apiKey = env[out.search.apiKeyEnv] ?? "";
  if (env.ARNESS_MODEL) out.model = env.ARNESS_MODEL;
  if (env.ARNESS_PROVIDER) out.provider = env.ARNESS_PROVIDER;
  if (env.ARNESS_BASE_URL) out.baseUrl = env.ARNESS_BASE_URL;
  if (env.ARNESS_API_KEY) out.apiKey = env.ARNESS_API_KEY;
  if (env.ARNESS_MAX_TOKENS) {
    const n = Number(env.ARNESS_MAX_TOKENS);
    if (!Number.isFinite(n))
      throw new ConfigError(`bad env ARNESS_MAX_TOKENS: not a number`);
    out.maxTokens = n;
  }
  if (env.ARNESS_TAIL_BREAKPOINT)
    out.optimizer.tailBreakpoint = env.ARNESS_TAIL_BREAKPOINT === "1";
  if (env.ARNESS_SKILLS_DIR) out.skills.skillsDir = env.ARNESS_SKILLS_DIR;
  if (env.ARNESS_PROJECT_AGENTS)
    out.projectAgents = env.ARNESS_PROJECT_AGENTS === "1";
  if (env.ARNESS_SKILLS_MAX_ENTRIES) {
    const n = Number(env.ARNESS_SKILLS_MAX_ENTRIES);
    if (!Number.isFinite(n))
      throw new ConfigError(`bad env ARNESS_SKILLS_MAX_ENTRIES: not a number`);
    out.skills.maxEntries = n;
  }
  if (env.ARNESS_SKILLS_MAX_INDEX_CHARS) {
    const n = Number(env.ARNESS_SKILLS_MAX_INDEX_CHARS);
    if (!Number.isFinite(n))
      throw new ConfigError(
        `bad env ARNESS_SKILLS_MAX_INDEX_CHARS: not a number`,
      );
    out.skills.maxIndexChars = n;
  }
  if (env.ARNESS_MEMORY_CAP) {
    const n = Number(env.ARNESS_MEMORY_CAP);
    if (!Number.isFinite(n))
      throw new ConfigError(`bad env ARNESS_MEMORY_CAP: not a number`);
    out.memory.memoryCap = n;
  }
  if (env.ARNESS_USER_MEMORY_CAP) {
    const n = Number(env.ARNESS_USER_MEMORY_CAP);
    if (!Number.isFinite(n))
      throw new ConfigError(`bad env ARNESS_USER_MEMORY_CAP: not a number`);
    out.memory.userCap = n;
  }
  if (env.ARNESS_REVIEW_EVERY_TURNS) {
    const n = Number(env.ARNESS_REVIEW_EVERY_TURNS);
    if (!Number.isInteger(n) || n < 0)
      throw new ConfigError(
        `bad env ARNESS_REVIEW_EVERY_TURNS: must be a non-negative integer`,
      );
    out.review.everyTurns = n;
  }
  if (env.ARNESS_REVIEW_ON_SESSION_END)
    out.review.onSessionEnd = env.ARNESS_REVIEW_ON_SESSION_END === "1";
  if (env.ARNESS_TODO_GUARD) out.todo.guard = env.ARNESS_TODO_GUARD === "1";
  return out;
}

/**
 * Merge a patch into arness.json, creating it when absent. The one writer of
 * that file: `/connect` uses it to record provider, baseUrl and model, and
 * nothing else edits the file behind loadConfig's back. A patch of an unknown
 * key is rejected rather than silently stored.
 */
export async function saveConfigPatch(
  configDir: string,
  patch: Partial<Pick<ArnessConfig, "model" | "provider" | "baseUrl">>,
): Promise<string> {
  const path = configPath(configDir);
  let current: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (isRecord(parsed)) current = parsed;
  } catch {
    // no file yet, or unreadable: start from empty and let the write replace it
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (k !== "model" && k !== "provider" && k !== "baseUrl")
      throw new ConfigError(`saveConfigPatch: refusing to write key "${k}"`);
    current[k] = v;
  }
  await mkdir(configDir, { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(current, null, 2)}\n`);
  await rename(tmp, path);
  return path;
}

export interface LoadConfigOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  dirs?: ConfigDirs;
}

export async function loadConfig(
  opts: LoadConfigOptions = {},
): Promise<ArnessConfig> {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const dirs = opts.dirs ?? defaultDirs(env);
  let cfg: ArnessConfig = {
    ...DEFAULTS,
    optimizer: { ...DEFAULTS.optimizer },
    notices: { ...DEFAULTS.notices },
    theme: { ...DEFAULTS.theme },
    review: { ...DEFAULTS.review },
    todo: { ...DEFAULTS.todo },
    modelLimits: { ...DEFAULTS.modelLimits },
    ...dirs,
    cwd,
    projectAgents: false,
  };
  const path = configPath(dirs.configDir);
  let text: string | null = null;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") {
      throw new ConfigError(
        `bad config ${path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (text !== null) {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new ConfigError(
        `bad config ${path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    cfg = mergeFile(cfg, raw, path);
  }
  const out = applyEnv(cfg, env);
  // The stored key is the LAST word, not the first: a provider key set in the
  // config file or exported for this run always wins over what /connect wrote,
  // so switching providers for one shell does not need a config edit.
  if (!out.apiKey || out.apiKey === "placeholder")
    out.apiKey = await readApiKey(dirs.configDir, out.provider);
  return out;
}

/** First matching pattern wins; patterns are checked longest-first so a specific
 *  override beats a broad fallback regardless of key order. */
export function resolveLimits(
  model: string,
  table: Record<string, ModelLimits>,
): ModelLimits {
  const patterns = Object.keys(table).sort((a, b) => b.length - a.length);
  for (const p of patterns) {
    const limits = table[p];
    if (!limits) continue;
    if (p === "*") continue;
    const needle = p.replace(/\*/g, "").toLowerCase();
    if (needle === "" ? true : model.toLowerCase().includes(needle))
      return limits;
  }
  const fallback = table["*"];
  if (!fallback) throw new ConfigError('modelLimits has no "*" fallback entry');
  return fallback;
}
