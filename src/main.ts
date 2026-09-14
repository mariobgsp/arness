/**
 * arness entry point: parse argv, wire core, run.
 *
 * Wiring lives here on purpose — `core/` owns behaviour, this file owns the
 * decisions about which implementation goes where.
 */

import { parseArgs } from "node:util";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, resolveLimits, type ArnessConfig } from "./core/config.ts";
import { createCoalescer } from "./core/render.ts";
import { openSession, sessionDir } from "./core/session.ts";
import { loadSkills, renderSkillsIndex, type Skill } from "./core/skills.ts";
import {
  assembleSystemPrompt,
  findProjectAgents,
  readTextOrEmpty,
} from "./core/system-prompt.ts";
import { formatCount, formatTotals, formatTurnLine } from "./core/tokens.ts";
import { buildRequest, humanBytes } from "./optimizer/index.ts";
import {
  calibrationRatio,
  formatInline,
  formatSavings,
  ledgerPath,
  readLedger,
  summarize,
  type LedgerRow,
} from "./optimizer/report.ts";
import { createOpenAIProvider } from "./providers/openai.ts";
import { startMcpServers, stopMcpServers } from "./capabilities/mcp.ts";
import { startLspServers, stopLspServers } from "./capabilities/lsp.ts";
import {
  SEARCH_SYSTEM_NOTE,
  startSearchCapability,
  stopSearchCapability,
} from "./capabilities/search.ts";
import {
  startAgentCapability,
  stopAgentCapability,
} from "./capabilities/agents.ts";
import { startTodoCapability } from "./capabilities/todo.ts";
import {
  startTodoGuard,
  type TodoGuardManager,
} from "./capabilities/todo-guard.ts";
import { startMemoryCapability } from "./capabilities/memory.ts";
import {
  formatReview,
  startReviewCapability,
  type ReviewOutcome,
} from "./capabilities/review.ts";
import { bashTool } from "./tools/bash.ts";
import { editTool, readTool, writeTool } from "./tools/fs.ts";
import { ToolRegistry } from "./tools/registry.ts";
import { findTool, grepTool, lsTool } from "./tools/search.ts";
import { SLASH_COMMANDS } from "./core/commands.ts";
import {
  runTurn,
  optimizeOptions,
  type ExtToolGate,
  type TurnResult,
} from "./core/loop.ts";
import { HookBus } from "./ext/hooks.ts";
import { ExtensionLoader } from "./ext/loader.ts";
import type { ExtCommandTable } from "./core/commands.ts";
import { bundledExtensionsDir, userExtensionsDir } from "./ext/types.ts";

/** Release tag baked in at build time (`--define arnessVersion:"…"`).
 *  Falls back to the env only for dev runs, where no build step exists. */
declare const arnessVersion: string | undefined;

function resolveVersion(): string {
  if (typeof arnessVersion === "string" && arnessVersion !== "")
    return arnessVersion;
  const fromEnv = process.env.ARNESS_VERSION;
  if (typeof fromEnv === "string" && fromEnv !== "") return fromEnv;
  return "0.0.0-dev";
}

const VERSION = resolveVersion();

/**
 * Deterministic by construction: no timestamp, no date, no session counter.
 * A per-turn timestamp here would invalidate the prompt prefix every request.
 * This is the PROSE part only — the session prompt is assembled once by
 * `composeSystemPrompt` below (prose + AGENTS.md + skills index + memory).
 */
const DEFAULT_SYSTEM_PROMPT = `You are arness, a local coding harness running on the user's machine.
Use the tools to inspect the filesystem and run commands instead of guessing.
Answer in the user's language, keep it short, and do not narrate tool use.
${SEARCH_SYSTEM_NOTE}`;

/**
 * The session's ONE system prompt. Assembled once at session start and passed
 * unchanged to every loop the session runs — print, TUI, and child agents.
 * Re-composing per turn (re-reading memory, rescanning skills) would shift the
 * cached prefix on every write and the optimizer would report it as a cache
 * break, correctly.
 */
export async function composeSystemPrompt(
  cfg: ArnessConfig,
  skills: Map<string, Skill>,
  memory: string,
): Promise<string> {
  return assembleSystemPrompt({
    prose: DEFAULT_SYSTEM_PROMPT,
    globalAgents: await readTextOrEmpty(join(cfg.configDir, "AGENTS.md")),
    projectAgents: await findProjectAgents(cfg.cwd),
    skillsIndex: renderSkillsIndex(skills, {
      maxEntries: cfg.skills.maxEntries,
      maxChars: cfg.skills.maxIndexChars,
    }),
    ponytail: "",
    memory,
  });
}

/** Duplicate names inside one skills root are a load-time loss the prompt alone
 *  cannot show; say it once, on stderr, before the UI owns the terminal. */
function reportSkillProblems(problems: string[]): void {
  for (const p of problems) process.stderr.write(`arness: skills: ${p}\n`);
}

/** `/skill <name>` reader over the frozen map: full bodies on explicit demand
 *  only, never injected into the prompt. */
export function skillReader(
  skills: Map<string, Skill>,
): (name: string) => Promise<string | null> {
  return async (name) => skills.get(name)?.body ?? null;
}

export const USAGE = `arness — a local AI coding harness

usage: arness [options] [prompt]

options:
  -p, --print <text>    run one turn and print the answer, then exit
      --tui             interactive inline TUI (default when stdio is a TTY)
      --dry-run         print the optimizer report and send no request
      --model <id>      model id (default: config)
      --base-url <url>  provider base URL (default: config)
      --theme <mode>    single-run theme override: auto|dark|light
      --print-theme     print {source,variant} + values and exit
      --debug           TUI: show optimizer lines + full tool output
      --no-ext          skip loading extensions
      --print-config    print resolved config as JSON and exit
      --savings         print optimizer totals from the ledger and exit
  -h, --help            show this help
  -v, --version         print version
`;

export interface Cli {
  print?: string;
  tui: boolean;
  dryRun: boolean;
  model?: string;
  baseUrl?: string;
  theme?: string;
  printTheme: boolean;
  debug: boolean;
  noExt: boolean;
  printConfig: boolean;
  savings: boolean;
  help: boolean;
  version: boolean;
  positionals: string[];
}

export function parseCli(argv: string[]): Cli {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      print: { type: "string", short: "p" },
      tui: { type: "boolean" },
      "dry-run": { type: "boolean" },
      model: { type: "string" },
      "base-url": { type: "string" },
      theme: { type: "string" },
      "print-theme": { type: "boolean" },
      debug: { type: "boolean" },
      "no-ext": { type: "boolean" },
      "print-config": { type: "boolean" },
      savings: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const v = parsed.values;
  return {
    ...(typeof v.print === "string" ? { print: v.print } : {}),
    tui: v.tui === true,
    dryRun: v["dry-run"] === true,
    ...(typeof v.model === "string" ? { model: v.model } : {}),
    ...(typeof v["base-url"] === "string" ? { baseUrl: v["base-url"] } : {}),
    ...(typeof v.theme === "string" ? { theme: v.theme } : {}),
    printTheme: v["print-theme"] === true,
    debug: v.debug === true,
    noExt: v["no-ext"] === true,
    printConfig: v["print-config"] === true,
    savings: v.savings === true,
    help: v.help === true,
    version: v.version === true,
    positionals: parsed.positionals,
  };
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
  return registry;
}

/** The store lives under the state dir, never anywhere else: the only writer
 *  of an arness-owned memory file is this harness. */
export function memoryDir(cfg: ArnessConfig): string {
  return join(cfg.stateDir, "memory");
}

/** A review the operator did not ask for speaks once on stderr; a skip (the
 *  common case, and the whole default configuration) says nothing. */
async function noticeReview(
  run: () => Promise<ReviewOutcome | null>,
): Promise<void> {
  try {
    const outcome = await run();
    if (outcome !== null && outcome.status !== "skipped")
      console.error(`arness: ${formatReview(outcome)}`);
  } catch {
    // a review never fails the run that triggered it
  }
}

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
    log: (msg) => console.error(msg),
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
 * `arness -p "…" | head` closes stdout early. An unhandled EPIPE on stdout
 * prints a stack trace and exits non-zero; a consumer that stopped reading is
 * not a failure of this program, so leave quietly.
 */
function quietOnEpipe(): void {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(0);
    throw err;
  });
}

export async function main(argv: string[]): Promise<number> {
  quietOnEpipe();
  let cli: Cli;
  try {
    cli = parseCli(argv);
  } catch (err) {
    console.error(
      `arness: ${err instanceof Error ? err.message : String(err)}`,
    );
    console.error("arness: try `arness --help`");
    return 2;
  }
  if (cli.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (cli.version) {
    console.log(VERSION);
    return 0;
  }

  let cfg: ArnessConfig;
  try {
    cfg = await loadConfig();
  } catch (err) {
    console.error(
      `arness: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
  if (cli.model) cfg.model = cli.model;
  if (cli.baseUrl) cfg.baseUrl = cli.baseUrl;
  if (cli.theme !== undefined) {
    if (cli.theme !== "auto" && cli.theme !== "dark" && cli.theme !== "light") {
      console.error("arness: --theme must be auto|dark|light");
      return 2;
    }
    cfg.theme.mode = cli.theme;
  }

  if (cli.printConfig) {
    // Never print live secrets: --print-config output gets pasted into chats
    // and issues, and a printed key is burned. Explicitly listed fields are
    // deliberate: a generic deep-redactor hides future secrets silently, while
    // this list is reviewable. apiKeyEnv stays — it is a variable NAME.
    // Empty stays empty so "no key configured" remains visible.
    const safe = {
      ...cfg,
      apiKey:
        typeof cfg.apiKey === "string" && cfg.apiKey !== ""
          ? "[redacted]"
          : cfg.apiKey,
      search: {
        ...cfg.search,
        apiKey:
          typeof cfg.search.apiKey === "string" && cfg.search.apiKey !== ""
            ? "[redacted]"
            : cfg.search.apiKey,
      },
    };
    console.log(JSON.stringify(safe, null, 2));
    return 0;
  }

  if (cli.printTheme) return printTheme(cfg);

  const prompt = cli.print ?? cli.positionals.join(" ").trim();
  // --tui, or the default when stdio is a TTY and no print prompt was given.
  // A piped stdin/stdout with --tui falls back to print mode.
  const wantTui =
    !cli.dryRun &&
    (cli.tui ||
      (cli.print === undefined &&
        prompt === "" &&
        process.stdin.isTTY === true &&
        process.stdout.isTTY === true));
  if (wantTui) {
    if (process.stdin.isTTY !== true || process.stdout.isTTY !== true)
      console.error("arness: --tui needs a TTY; falling back to print mode");
    else return runTui(cfg, cli);
  }
  if (prompt === "" && !cli.dryRun) {
    if (cli.savings) return printSavings(cfg);
    console.error(USAGE.trimEnd());
    console.error(
      "arness: pass -p <prompt> for print mode, or run in a TTY for the TUI",
    );
    return 2;
  }

  return runPrint(cfg, cli, prompt);
}

async function printTheme(cfg: ArnessConfig): Promise<number> {
  const { loadTheme } = await import("./tui/theme.ts");
  const loaded = await loadTheme({ mode: cfg.theme.mode });
  console.log(
    JSON.stringify({ source: loaded.source, variant: loaded.variant }),
  );
  for (const [k, v] of Object.entries(loaded.theme)) console.log(`${k} ${v}`);
  return 0;
}

async function runTui(cfg: ArnessConfig, cli: Cli): Promise<number> {
  const { startTui } = await import("./tui/tui.ts");
  const limits = resolveLimits(cfg.model, cfg.modelLimits);
  const session = await openSession({
    dir: sessionDir(cfg.stateDir, cfg.cwd),
    cwd: cfg.cwd,
  });
  const registry = buildRegistry();
  // Acquired inside the try: if a future edit lets startMcpServers throw after
  // server 1 spawned, the finally still stops it instead of orphaning it.
  let mcp: Awaited<ReturnType<typeof startMcpServers>> | undefined;
  let lsp: Awaited<ReturnType<typeof startLspServers>> | undefined;
  let search: Awaited<ReturnType<typeof startSearchCapability>> | undefined;
  let agents: Awaited<ReturnType<typeof startAgentCapability>> | undefined;
  let extForTui: ExtSystem | null | undefined;
  let guard: TodoGuardManager | undefined;
  // Core, not an extension, so it starts outside the try: the todo list is a
  // session-level facility and a failing MCP server must not take it down.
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
  reportSkillProblems(skillProblems);
  const memory = await startMemoryCapability(cfg.memory, registry, {
    session,
    dir: memoryDir(cfg),
  });
  const systemPrompt = await composeSystemPrompt(
    cfg,
    skills,
    memory.snapshot(),
  );
  // Auto-learn is off by default: with review.everyTurns 0 and onSessionEnd
  // false this manager never forks and never spends a token.
  const review = startReviewCapability(cfg.review, {
    session,
    provider: createOpenAIProvider({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
    }),
    registry,
    memory,
    config: cfg,
    systemPrompt,
    ledgerPath: ledgerPath(cfg.stateDir),
  });
  try {
    mcp = await startMcpServers(cfg.mcp, registry);
    lsp = await startLspServers(cfg.lsp, registry);
    search = await startSearchCapability(cfg.search, registry);
    agents = await startAgentCapability(cfg.agents, registry, {
      session,
      provider: createOpenAIProvider({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
      }),
      config: cfg,
      cwd: cfg.cwd,
      ledgerPath: ledgerPath(cfg.stateDir),
      systemPrompt,
    });
    const ext = cli.noExt ? null : buildExtSystem(cfg, session.id, registry);
    extForTui = ext;
    if (ext) {
      await ext.loader.load();
      // Opt-in: false registers no tools and installs no hook.
      guard = startTodoGuard(cfg.todo.guard, todo, registry, ext.bus);
      await ext.bus.emit("session_start", {
        sessionId: session.id,
        cwd: cfg.cwd,
      });
    }
    return await startTui(
      {
        session,
        provider: createOpenAIProvider({
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
        }),
        registry,
        config: cfg,
        ledgerPath: ledgerPath(cfg.stateDir),
        systemPrompt,
        contextWindow: limits.contextWindow,
        themeMode: cfg.theme.mode,
        readSkill: skillReader(skills),
        memoryReport: () => memory.report(),
        memoryTurn: () => memory.newTurn(),
        learnRun: async () => formatReview(await review.run("manual")),
        reviewTurn: async (ok: boolean) => {
          const outcome = await review.turnDone(ok);
          return outcome === null || outcome.status === "skipped"
            ? ""
            : formatReview(outcome);
        },
        ...(ext ? { extCommands: ext.commands } : {}),
        ...(ext ? { ext: ext.gate } : {}),
      },
      { debug: cli.debug, verbose: cli.debug },
    );
  } finally {
    // Before any capability is stopped: the review writes through the memory
    // tools, which `memory.stop()` is about to unregister.
    await noticeReview(() => review.sessionEnd());
    if (extForTui !== undefined && extForTui !== null) {
      await extForTui.bus.emit("session_end", {
        sessionId: session.id,
        reason: "exit",
      });
    }
    if (agents !== undefined) await stopAgentCapability(agents);
    if (search !== undefined) await stopSearchCapability(search);
    if (lsp !== undefined) await stopLspServers(lsp);
    if (mcp !== undefined) await stopMcpServers(mcp);
    if (guard !== undefined) guard.stop();
    todo.stop();
    memory.stop();
  }
}

async function printSavings(cfg: ArnessConfig): Promise<number> {
  const rows = await readLedger(ledgerPath(cfg.stateDir));
  console.log(formatSavings(summarize(rows)));
  return 0;
}

async function runPrint(
  cfg: ArnessConfig,
  cli: Cli,
  prompt: string,
): Promise<number> {
  const limits = resolveLimits(cfg.model, cfg.modelLimits);
  const session = await openSession({
    dir: sessionDir(cfg.stateDir, cfg.cwd),
    cwd: cfg.cwd,
  });
  const registry = buildRegistry();
  // Print mode runs one turn then exits, so the manager is not tracked for
  // cleanup the way the interactive path's capabilities are.
  const todo = startTodoCapability(session, registry);
  const skillProblems: string[] = [];
  const skills = await loadSkills(
    cfg.skills.skillsDir,
    cfg.cwd,
    [],
    skillProblems,
  );
  reportSkillProblems(skillProblems);
  const memory = await startMemoryCapability(cfg.memory, registry, {
    session,
    dir: memoryDir(cfg),
  });
  const systemPrompt = await composeSystemPrompt(
    cfg,
    skills,
    memory.snapshot(),
  );
  // Print mode is one turn: the interactive cadence has nothing to count, so
  // only the session-end trigger applies here. Off by default either way.
  const mcp = await startMcpServers(cfg.mcp, registry);
  const lsp = await startLspServers(cfg.lsp, registry);
  const provider = createOpenAIProvider({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
  });
  // Print mode is one turn: the interactive cadence has nothing to count, so
  // only the session-end trigger applies here. Off by default either way.
  const review = startReviewCapability(cfg.review, {
    session,
    provider,
    registry,
    memory,
    config: cfg,
    systemPrompt,
    ledgerPath: ledgerPath(cfg.stateDir),
  });
  const search = await startSearchCapability(cfg.search, registry);
  const agents = await startAgentCapability(cfg.agents, registry, {
    session,
    provider,
    config: cfg,
    cwd: cfg.cwd,
    ledgerPath: ledgerPath(cfg.stateDir),
    systemPrompt,
  });
  const ext = cli.noExt ? null : buildExtSystem(cfg, session.id, registry);
  let guard: TodoGuardManager | undefined;
  if (ext) {
    await ext.loader.load();
    // Opt-in: false registers no tools and installs no hook.
    guard = startTodoGuard(cfg.todo.guard, todo, registry, ext.bus);
    await ext.bus.emit("session_start", {
      sessionId: session.id,
      cwd: cfg.cwd,
    });
  }
  const tools = registry
    .specs()
    .map((t) => t.name)
    .join(", ");

  if (cli.dryRun) {
    await stopAgentCapability(agents);
    await stopSearchCapability(search);
    await stopLspServers(lsp);
    await stopMcpServers(mcp);
    memory.stop();
    await session.appendEvent("user_message", { text: prompt });
    const { request, report } = buildRequest(
      session,
      session.currentBranchId,
      optimizeOptions(cfg, {
        // the same calibration a real turn uses, so the printed clamp is honest
        estimateRatio: await calibrationRatio(ledgerPath(cfg.stateDir)),
        systemPrompt,
        tools: registry.specs(),
      }),
    );
    console.log(`arness --dry-run: no request sent (${session.path})`);
    console.log(
      `model        ${report.model} (ctx ${limits.contextWindow}, max out ${limits.maxOutputTokens})`,
    );
    console.log(`messages     ${report.messages}`);
    console.log(`est input    ${report.estInput} tokens (~, chars/4)`);
    console.log(
      `max_tokens   ${report.maxTokens}${report.clamped ? " (clamped)" : ""}`,
    );
    console.log(
      `breakpoints  [${report.cacheBreakpoints.join(", ")}] start-relative`,
    );
    console.log(`prefix hash  ${report.stablePrefixHash}`);
    console.log(`body hash    ${report.bodyHash}`);
    if (report.refused) console.log(`refused      ${report.refused}`);
    console.log("stages");
    for (const stage of report.stages) {
      const delta =
        stage.name === "clamp"
          ? `${stage.bytesBefore} -> ${stage.bytesAfter}`
          : `${humanBytes(stage.bytesBefore)} -> ${humanBytes(stage.bytesAfter)}`;
      console.log(
        `  ${stage.name.padEnd(12)} ${delta}  changed=${String(stage.changed)}${stage.note ? `  ${stage.note}` : ""}`,
      );
    }
    console.log(
      `rtk bytes    ${humanBytes(report.rtk.bytesBefore)} -> ${humanBytes(report.rtk.bytesAfter)} (changed ${report.rtk.changed}, fail-open ${report.rtk.failOpen})`,
    );
    console.log(`tools        ${tools}`);
    console.log(
      `request      ${request.messages.length} messages, stream=${String(request.stream)}`,
    );
    if (ext) {
      await ext.bus.emit("session_end", {
        sessionId: session.id,
        reason: "dry-run",
      });
    }
    if (guard !== undefined) guard.stop();
    return 0;
  }

  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.on("SIGINT", onSigint);
  memory.newTurn(); // print mode is exactly one turn

  // stdout: answer text, coalesced to <=1 write / 16ms.
  const out = createCoalescer((text) => process.stdout.write(text), {
    minIntervalMs: 16,
  });
  // stderr: status line, <=1 update / 100ms, and only on a real terminal.
  const status = createCoalescer(
    (text) => {
      if (process.stderr.isTTY) process.stderr.write(`\r\x1b[2K${text}`);
    },
    { minIntervalMs: 100 },
  );
  let streamed = 0;
  // text printed in an earlier step is separated from the next step's answer
  let pendingSeparator = false;
  const startedAt = Date.now();
  // captured from the loop's own events: the printer never re-reads the ledger
  let lastRow: LedgerRow | null = null;

  const result = await runTurnWithCleanup(
    {
      provider,
      session,
      registry,
      config: cfg,
      cwd: cfg.cwd,
      ledgerPath: ledgerPath(cfg.stateDir),
      systemPrompt,
      signal: controller.signal,
      ...(ext ? { ext: ext.gate } : {}),
      emit: (event) => {
        switch (event.type) {
          case "text_delta":
            if (pendingSeparator) {
              out.push("\n");
              pendingSeparator = false;
            }
            out.push(event.delta.text);
            streamed += event.delta.size;
            break;
          case "tool_call":
            pendingSeparator = streamed > 0;
            break;
          case "reasoning_delta":
            status.push(
              `reasoning ${formatCount(streamed)} chars · ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
            );
            break;
          case "usage":
            lastRow = event.ledger;
            break;
          case "notice":
            // In the transcript, with the token counts attached: a bare "cache
            // miss" is not actionable, "4,082 tokens re-read" is.
            out.push(`\n! ${event.message}\n`);
            break;
          default:
            break;
        }
      },
    },
    prompt,
    async () => {
      // process-wide state: the printer and the SIGINT handler are cleaned up on
      // the way out whatever the turn did
      out.stop();
      status.stop();
      process.off("SIGINT", onSigint);
      if (ext) {
        await ext.bus.emit("session_end", {
          sessionId: session.id,
          reason: "exit",
        });
      }
      await stopAgentCapability(agents);
      await stopSearchCapability(search);
      await stopLspServers(lsp);
      await stopMcpServers(mcp);
      if (guard !== undefined) guard.stop();
      // Before memory.stop(): the review's only writable tool is memory's.
      await noticeReview(() => review.sessionEnd());
      memory.stop();
    },
  );

  if (result === null) {
    console.error(`arness: ${failure}`);
    return 1;
  }
  if (process.stderr.isTTY && result.usage.estimated === false)
    process.stderr.write("\r\x1b[2K");

  if (lastRow) console.error(`arness: ${formatInline(lastRow)}`);
  console.error(`arness: ${formatTurnLine(result.usage)}`);
  console.error(`arness: ${formatTotals(result.totals)}`);
  console.error(`arness: session ${session.path}`);
  if (result.error) {
    console.error(`arness: ${result.error}`);
    return 1;
  }
  if (result.aborted) {
    console.error("arness: aborted (partial turn kept in the log)");
    return 130;
  }
  return 0;
}

/**
 * One turn, with process-wide cleanup guaranteed. A turn that throws prints one
 * line and exits non-zero; it never escapes as a stack trace and never skips
 * the printer teardown.
 */
let failure = "";
async function runTurnWithCleanup(
  deps: Parameters<typeof runTurn>[0],
  prompt: string,
  cleanup: () => void | Promise<void>,
): Promise<TurnResult | null> {
  try {
    return await runTurn(deps, prompt);
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
    return null;
  } finally {
    await cleanup();
  }
}

// Import-safe entrypoint: running `node src/main.ts` starts the CLI, but
// importing this module (tests, TUI host) must not run argv as a side effect.
if (isDirectRun()) process.exitCode = await main(process.argv.slice(2));

function isDirectRun(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    if (realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url)))
      return true;
  } catch {
    // Compiled single-binary (bun build --compile): argv[1] and
    // import.meta.url both point inside $bunfs, which has no on-disk file,
    // so the compare above throws. No source file on disk means we ARE the
    // bundle, not an import — run.
    try {
      realpathSync(fileURLToPath(import.meta.url));
      return false;
    } catch {
      return true;
    }
  }
  return false;
}
