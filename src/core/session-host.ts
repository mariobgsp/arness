/**
 * The session host: one assembly of a working session, shared by every
 * front-end.
 *
 * NOT to be confused with `src/ext/host.ts`, which is the *extension* host —
 * the `ArnessHost` object a third-party extension receives. That one is
 * `createHost(deps: HostDeps)`, per-extension and revocable. This one is
 * `createSessionHost(cfg)`, whole-process and not. Two different objects, two
 * different files, and the names now say which is which.
 *
 * Before this module the assembly lived inside `main.ts` and was unreachable
 * from anywhere else, so a second front-end had no choice but to copy it — and
 * two copies drift. Here the *decisions* stay in `main.ts` (which front-end to
 * run, what to print); the *order and the lifetimes* live here, once.
 *
 * The order is load-bearing and is preserved from the code that ran before:
 *
 *   1. registry, then todo  — todo registers tools and must see the registry
 *   2. skills, then memory  — both frozen once, both feed the prompt
 *   3. prompt, then review  — review inherits the session's ONE system prompt
 *   4. mcp, lsp, search      — each may fail to start without failing the host
 *   5. agents                — needs the prompt and the provider
 *   6. extensions            — last, so it can gate everything above
 *
 * Shutdown is the same order reversed, with ONE exception: the review runs
 * BEFORE memory stops, because the review's only writable tool is memory's.
 * Losing that ordering is a silent data bug, so it is asserted by a comment
 * and by `test/session-host.test.ts`.
 */

import { join } from "node:path";

import { resolveLimits, type ArnessConfig } from "./config.ts";
import { openSession, sessionDir, type Session } from "./session.ts";
import type { Event } from "./events.ts";
import type { LoopDeps } from "./loop.ts";
import { loadSkills, renderSkillsIndex, type Skill } from "./skills.ts";
import {
  assembleSystemPrompt,
  findProjectAgents,
  loadPrompts,
  promptsDir,
  readTextOrEmpty,
} from "./system-prompt.ts";
import { ledgerPath } from "../optimizer/report.ts";
import { openIndex, type DerivedIndex } from "../gui/index-store.ts";
import {
  buildApprovalTable,
  type ApprovalTable,
  type ApprovalVerdict,
} from "./approvals.ts";
import type { WireToolCall } from "../providers/types.ts";
import { createOpenAIProvider } from "../providers/openai.ts";
import { startMcpServers, stopMcpServers } from "../capabilities/mcp.ts";
import { startLspServers, stopLspServers } from "../capabilities/lsp.ts";
import {
  startSearchCapability,
  stopSearchCapability,
} from "../capabilities/search.ts";
import { registerPromptsTool } from "../capabilities/prompts.ts";
import { startAgentCapability, stopAgentCapability } from "../capabilities/agents.ts";
import { startTodoCapability, type TodoManager } from "../capabilities/todo.ts";
import { startTodoGuard, type TodoGuardManager } from "../capabilities/todo-guard.ts";
import { startMemoryCapability, type MemoryManager } from "../capabilities/memory.ts";
import {
  formatReview,
  startReviewCapability,
  type ReviewManager,
} from "../capabilities/review.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { bashTool } from "../tools/bash.ts";
import { editTool, readTool, writeTool } from "../tools/fs.ts";
import { findTool, grepTool, lsTool } from "../tools/search.ts";
import { SLASH_COMMANDS } from "./commands.ts";
import type { ExtCommandTable } from "./commands.ts";
import type { ExtToolGate } from "./loop.ts";
import { HookBus } from "../ext/hooks.ts";
import { ExtensionLoader } from "../ext/loader.ts";
import { bundledExtensionsDir, userExtensionsDir } from "../ext/types.ts";

/** The session prose moved to `assets/prompts/system.md` (a contract, read
 *  through `loadPrompts` below): arness-owned prompt text lives in files the
 *  `prompt_audit` capability can measure, not in a constant buried here. */

export interface ExtSystem {
  loader: ExtensionLoader;
  bus: HookBus;
  gate: ExtToolGate;
  commands: ExtCommandTable;
}

/** Loader + bus + loop gate, wired to one registry. Null under --no-ext. */
export function buildExtSystem(
  cfg: ArnessConfig,
  sessionId: string,
  registry: ToolRegistry,
  /** Where extension diagnostics go. The TUI points this at its panel, so a
   *  log line never lands in the chat; a headless front-end keeps stderr. */
  log: (msg: string) => void = (msg) => console.error(msg),
): ExtSystem {
  const bus = new HookBus();
  const commands: ExtCommandTable = new Map();
  const loader = new ExtensionLoader({
    bundledDir: bundledExtensionsDir(cfg.cwd),
    userDir: userExtensionsDir(cfg.configDir),
    registry,
    commands,
    builtinCommands: SLASH_COMMANDS,
    bus,
    config: cfg,
    sessionId,
    // A front-end that owns a screen routes these into its own region rather
    // than the transcript. console.error is the headless default.
    log: (msg) => log(msg),
  });
  const gate: ExtToolGate = {
    turnStart: (input) => bus.emit("turn_start", { input }),
    turnEnd: (usage, totals) => bus.emit("turn_end", { usage, totals }),
    checkTool: (name, args) => bus.checkTool(name, args),
    noteTool: (name, ok, output) => bus.noteTool(name, ok, output),
    noteStream: (delta) => bus.noteStream(delta.kind, delta.chars, delta.atMs),
  };
  return { loader, bus, gate, commands };
}

/**
 * The session's ONE system prompt. Assembled once at session start and passed
 * unchanged to every loop the session runs — print, TUI, cockpit, and child
 * agents. Re-composing per turn (re-reading memory, rescanning skills) would
 * shift the cached prefix on every write and the optimizer would report it as a
 * cache break, correctly.
 */
export async function composeSystemPrompt(
  cfg: ArnessConfig,
  skills: Map<string, Skill>,
  memory: string,
): Promise<string> {
  // Read once, here: the prompts surface is session-frozen for the same
  // reason the memory block is. A per-turn re-read would shift the prefix.
  const prompts = await loadPrompts(promptsDir());
  return assembleSystemPrompt({
    prose: prompts.get("system") ?? "",
    globalAgents: await readTextOrEmpty(join(cfg.configDir, "AGENTS.md")),
    // Off unless the operator asks: the config-dir AGENTS.md is the one
    // instructions file, and a repo opts in explicitly (config projectAgents,
    // or ARNESS_PROJECT_AGENTS=1 for one run) rather than by existing.
    projectAgents: cfg.projectAgents ? await findProjectAgents(cfg.cwd) : "",
    skillsIndex: renderSkillsIndex(skills, {
      maxEntries: cfg.skills.maxEntries,
      maxChars: cfg.skills.maxIndexChars,
    }),
    ponytail: "",
    memory,
  });
}

/** `/skill <name>` reader over the frozen map: full bodies on explicit demand
 *  only, never injected into the prompt. */
export function skillReader(
  skills: Map<string, Skill>,
): (name: string) => Promise<string | null> {
  return async (name) => skills.get(name)?.body ?? null;
}

/** Duplicate names inside one skills root are a load-time loss the prompt alone
 *  cannot show; say it once, on stderr, before the UI owns the terminal. */
export function reportSkillProblems(problems: string[]): void {
  for (const p of problems) process.stderr.write(`arness: skills: ${p}\n`);
}

/** The store lives under the state dir, never anywhere else: the only writer
 *  of an arness-owned memory file is this harness. */
export function memoryDir(cfg: ArnessConfig): string {
  return join(cfg.stateDir, "memory");
}

export function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of [
    readTool(),
    writeTool(),
    editTool(),
    grepTool(),
    findTool(),
    lsTool(),
    bashTool(),
  ]) {
    registry.register(tool);
  }
  registerPromptsTool(registry);
  return registry;
}

export interface CreateSessionHostOptions {
  /** Skip loading extensions entirely (`--no-ext`). */
  noExt?: boolean;
  /** Where extension diagnostics (host.log) go. The TUI hands this to its panel
   *  region so token-rate never lands in the chat; default is stderr. */
  log?: (msg: string) => void;
  /** Print duplicate-skill diagnostics to stderr. Default true. */
  reportSkills?: boolean;
  /** Write every event into the derived index as it lands. Default true: the
   *  index is a read model with no migration story, and a silently disabled
   *  index would present an empty graph as if it were the truth. */
  index?: boolean;
  /** The figure this session belongs to, when one is in play. Its durable rules
   *  are already folded into the system prompt the caller passes in. */
  figure?: string | null;
  /** Approval table. Built from config when absent. */
  approvals?: ApprovalTable;
  /** Ask the operator when a rule says `ask`. A front-end with no way to ask
   *  (print mode) passes one that refuses, so an unanswerable prompt fails
   *  closed rather than silently allowing. */
  confirm?: (approval: ApprovalVerdict, call: WireToolCall) => Promise<boolean>;
  /** Appended to the composed system prompt, once, at session start. This is
   *  how a figure's durable rules enter the prompt without the front-end
   *  re-composing it — re-composing per turn would shift the cached prefix. */
  systemPromptSuffix?: string;
}

/**
 * Why a host is shutting down. `dry-run` is load-bearing: a dry run is defined
 * as "sends no request", so it must not trigger the review's session-end pass
 * even when `review.onSessionEnd` is on. Treating it as an ordinary exit would
 * turn a no-network command into one that spends tokens.
 */
export type StopReason = "exit" | "dry-run" | "error";

export interface SessionHost {
  readonly cfg: ArnessConfig;
  readonly session: Session;
  readonly registry: ToolRegistry;
  readonly provider: ReturnType<typeof createOpenAIProvider>;
  readonly systemPrompt: string;
  readonly skills: Map<string, Skill>;
  readonly contextWindow: number;
  readonly todo: TodoManager;
  readonly memory: MemoryManager;
  readonly review: ReviewManager;
  readonly ext: ExtSystem | null;
  /** Where extension diagnostics land. A front-end with its own screen
   *  reassigns `.write` once its regions exist. */
  readonly extLog: { write: (msg: string) => void };
  /**
   * What `ExtensionLoader.load()` actually accepted, and what it refused. The
   * result used to be dropped here, which left a front-end unable to say which
   * extensions were running rather than merely on disk.
   */
  readonly extSummary: {
    loaded: string[];
    skipped: { name: string; reason: string }[];
  } | null;
  /** The open derived index, or null when indexing is off. The index is a read
   *  model: deleting it is safe, and `reindex` rebuilds it from the logs. */
  readonly index: DerivedIndex | null;
  /**
   * The common `LoopDeps` a front-end needs, already carrying write-through
   * indexing and the figure's cache reason. A front-end adds only what is truly
   * its own (an `emit`, a signal, a coalescer) — the shared half cannot drift,
   * because there is only one copy of it.
   */
  loopDeps: () => LoopDeps;
  readSkill: (name: string) => Promise<string | null>;
  memoryReport: () => ReturnType<MemoryManager["report"]>;
  memoryTurn: () => void;
  stop: (reason: StopReason) => Promise<void>;
}

/**
 * Assemble one working session. The caller owns the returned host and MUST call
 * `stop()` exactly once, in a `finally`.
 *
 * `stop()` is idempotent: a second call is a no-op rather than a double teardown
 * of a capability whose tools are already unregistered.
 */
export async function createSessionHost(
  cfg: ArnessConfig,
  opts: CreateSessionHostOptions = {},
): Promise<SessionHost> {
  const limits = resolveLimits(cfg.model, cfg.modelLimits);
  const session = await openSession({
    dir: sessionDir(cfg.stateDir, cfg.cwd),
    cwd: cfg.cwd,
  });
  const registry = buildRegistry();
  const provider = createOpenAIProvider({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
  });
  const ledger = ledgerPath(cfg.stateDir);

  // Tracked for teardown, in the order they were acquired. Each may throw on
  // start, so a failing MCP server must not take down what came before it.
  let mcp: Awaited<ReturnType<typeof startMcpServers>> | undefined;
  let lsp: Awaited<ReturnType<typeof startLspServers>> | undefined;
  let search: Awaited<ReturnType<typeof startSearchCapability>> | undefined;
  let agents: Awaited<ReturnType<typeof startAgentCapability>> | undefined;
  let guard: TodoGuardManager | undefined;

  // Core, not an extension, so it starts before the try below: the todo list is
  // a session-level facility and a failing capability must not take it down.
  const todo = startTodoCapability(session, registry);

  // Skills and memory are loaded ONCE, here: the same frozen map feeds both the
  // prompt and `/skill`, and memory's snapshot is frozen for the whole session.
  const skillProblems: string[] = [];
  const skills = await loadSkills(
    cfg.skills.skillsDir,
    cfg.cwd,
    [],
    skillProblems,
  );
  if (opts.reportSkills !== false) reportSkillProblems(skillProblems);

  const memory = await startMemoryCapability(cfg.memory, registry, {
    session,
    dir: memoryDir(cfg),
  });
  const basePrompt = await composeSystemPrompt(cfg, skills, memory.snapshot());
  const systemPrompt =
    opts.systemPromptSuffix === undefined || opts.systemPromptSuffix === ""
      ? basePrompt
      : `${basePrompt}\n\n${opts.systemPromptSuffix}`;
  // Record which facts the frozen block actually SELECTED, once, at session
  // start. The prompt itself is never re-read (that would shift the cached
  // prefix every write); only the on-disk counters move, and only through the
  // memory manager's own drift-guarded writer.
  await memory.noteInjection(0, memory.selected());

  // Auto-learn is off by default: with review.everyTurns 0 and onSessionEnd
  // false this manager never forks and never spends a token.
  const review = startReviewCapability(cfg.review, {
    session,
    provider,
    registry,
    memory,
    config: cfg,
    systemPrompt,
    ledgerPath: ledger,
  });

  // Core, not an extension: an approval default that could be removed with an
  // extension is not a default. Built from config; empty means "ask".
  const approvals = opts.approvals ?? buildApprovalTable(cfg.approvals?.rules);

  // The derived index. Opened here so the front-end can read it, and attached to
  // the loop's onEvent seam so it stays current mid-turn. A failure to open is
  // never fatal: the log is authoritative and `reindex` can rebuild, so a
  // missing or locked index must not stop a session.
  let index: DerivedIndex | null = null;
  if (opts.index !== false) {
    try {
      index = openIndex(cfg.stateDir);
      index.registerSession(session.id, session.path, cfg.cwd, opts.figure ?? null);
    } catch {
      index = null;
    }
  }

  try {
    mcp = await startMcpServers(cfg.mcp, registry);
    lsp = await startLspServers(cfg.lsp, registry);
    search = await startSearchCapability(cfg.search, registry);
    agents = await startAgentCapability(cfg.agents, registry, {
      session,
      provider,
      config: cfg,
      cwd: cfg.cwd,
      ledgerPath: ledger,
      systemPrompt,
    });

    const extLog: { write: (msg: string) => void } = {
      write: opts.log ?? ((msg) => console.error(msg)),
    };
    const ext = opts.noExt === true ? null : buildExtSystem(cfg, session.id, registry, (m) => extLog.write(m));
    const extSummary = ext === null ? null : await ext.loader.load();
    if (ext) {
      // Opt-in: false registers no tools and installs no hook.
      guard = startTodoGuard(cfg.todo.guard, todo, registry, ext.bus);
      await ext.bus.emit("session_start", {
        sessionId: session.id,
        cwd: cfg.cwd,
      });
    }

    let stopped = false;
    const stop = async (reason: StopReason): Promise<void> => {
      if (stopped) return;
      stopped = true;
      if (ext) {
        await ext.bus.emit("session_end", {
          sessionId: session.id,
          reason,
        });
      }
      if (agents !== undefined) await stopAgentCapability(agents);
      if (search !== undefined) await stopSearchCapability(search);
      if (lsp !== undefined) await stopLspServers(lsp);
      if (mcp !== undefined) await stopMcpServers(mcp);
      if (guard !== undefined) guard.stop();
      // Before memory.stop(): the review writes through the memory tools, which
      // `memory.stop()` is about to unregister. Reversing these two is a silent
      // data bug, so the order is asserted in test/host.test.ts.
      //
      // A dry run is "sends no request", so it skips the review even when
      // review.onSessionEnd is on. Anything else runs the session-end pass.
      if (reason !== "dry-run") {
        const outcome = await review.sessionEnd();
        // A review nobody asked for speaks once on stderr; a skip — the common
        // case, and the whole default configuration — says nothing.
        if (outcome !== null && outcome.status !== "skipped")
          console.error(`arness: ${formatReview(outcome)}`);
      }
      todo.stop();
      memory.stop();
      // Last: the review above forks and appends, so an index closed before it
      // would silently lose the turn it just wrote.
      if (index) {
        try {
          index.close();
        } catch {
          // a read model failing to close is not a session failure
        }
      }
    };

    return {
      cfg,
      session,
      registry,
      provider,
      systemPrompt,
      skills,
      contextWindow: limits.contextWindow,
      todo,
      memory,
      review,
      ext,
      // A front-end with its own screen reassigns `.write` once it exists, so
      // the panel and the chat stay separate without this seam growing.
      extLog,
      extSummary,
      index,
      loopDeps: () => ({
        provider,
        session,
        registry,
        config: cfg,
        cwd: cfg.cwd,
        ledgerPath: ledger,
        systemPrompt,
        figure: opts.figure ?? null,
        approvals,
        ...(opts.confirm !== undefined ? { confirm: opts.confirm } : {}),
        // A figure's own rules are its own prompt, so its own prefix. Labelling
        // the re-read keeps a normal switch from reading as a cache regression.
        ...(opts.figure !== undefined && opts.figure !== null
          ? { cacheReason: "figure_switch" }
          : {}),
        ...(ext ? { ext: ext.gate } : {}),
        ...(index !== null
          ? {
              onEvent: (e: Event): void => {
                index.indexEvent(session.id, e, opts.figure ?? null);
              },
            }
          : {}),
      }),
      readSkill: skillReader(skills),
      memoryReport: () => memory.report(),
      memoryTurn: () => memory.newTurn(),
      stop,
    };
  } catch (err) {
    // Startup failed partway: unwind exactly what was acquired, in reverse, and
    // let the caller report the original error.
    if (agents !== undefined) await stopAgentCapability(agents);
    if (search !== undefined) await stopSearchCapability(search);
    if (lsp !== undefined) await stopLspServers(lsp);
    if (mcp !== undefined) await stopMcpServers(mcp);
    if (guard !== undefined) guard.stop();
    // Startup never completed, so there is no conversation to review and no
    // session_start was emitted to compensate for.
    todo.stop();
    memory.stop();
    throw err;
  }
}
