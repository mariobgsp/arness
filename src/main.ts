/**
 * arness entry point: parse argv, wire core, run.
 *
 * Wiring lives here on purpose — `core/` owns behaviour, this file owns the
 * decisions about which implementation goes where.
 */

import { parseArgs } from "node:util";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { loadConfig, resolveLimits, type ArnessConfig } from "./core/config.ts";
import { createCoalescer } from "./core/render.ts";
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
import { createSessionHost } from "./core/session-host.ts";
import { runConnect } from "./core/connect.ts";
import type { Ask } from "./core/connect.ts";
import { formatReview } from "./capabilities/review.ts";
import {
  runTurn,
  optimizeOptions,
  type TurnResult,
} from "./core/loop.ts";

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
 * Re-exported from `core/host.ts` so anything that imported these from `main`
 * keeps working. The assembly moved; the public names did not.
 */
export {
  buildExtSystem,
  buildRegistry,
  composeSystemPrompt,
  memoryDir,
  skillReader,
  type ExtSystem,
} from "./core/session-host.ts";

export const USAGE = `arness — a local AI coding harness

usage: arness [options] [prompt]
       arness gui [--figure <name>] [--port <n>] [--no-open]
       arness reindex

commands:
  gui                   serve the browser cockpit on 127.0.0.1 and open it
  reindex               rebuild the derived index from the session logs

options:
  -p, --print <text>    run one turn and print the answer, then exit
      --tui             interactive inline TUI (default when stdio is a TTY)
      --gui             same as the \`gui\` command
      --figure <name>   run the cockpit as this figure
      --port <n>        cockpit port (default: an ephemeral one)
      --no-open         do not open a browser
      --desktop         the desktop shell owns the window: draw the title
                        strip and the window buttons. Set by src-tauri/.
      --reindex         same as the \`reindex\` command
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
  gui: boolean;
  reindex: boolean;
  figure?: string;
  port?: string;
  noOpen: boolean;
  desktop: boolean;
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

/** `arness gui` as a bare subcommand, so the documented invocation works
 *  without a flag. Only the exact word counts: `gui` inside a prompt is a
 *  prompt, not a command. */
function positionalsIncludes(positionals: string[], word: string): boolean {
  return positionals.length > 0 && positionals[0] === word;
}

export function parseCli(argv: string[]): Cli {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      print: { type: "string", short: "p" },
      tui: { type: "boolean" },
      gui: { type: "boolean" },
      reindex: { type: "boolean" },
      figure: { type: "string" },
      port: { type: "string" },
      "no-open": { type: "boolean" },
      desktop: { type: "boolean" },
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
    gui: v.gui === true || positionalsIncludes(parsed.positionals, "gui"),
    reindex:
      v.reindex === true || positionalsIncludes(parsed.positionals, "reindex"),
    ...(typeof v.figure === "string" ? { figure: v.figure } : {}),
    ...(typeof v.port === "string" ? { port: v.port } : {}),
    noOpen: v["no-open"] === true,
    desktop: v.desktop === true,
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

  // The cockpit and the index rebuild, ahead of any prompt handling: both are
  // whole-process commands, not modes of a turn.
  if (cli.reindex) return runReindex(cfg);
  if (cli.gui) return runGui(cfg, cli);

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

/**
 * `--figure <name>` — the selector `PLAN.md:85` specced and never built.
 *
 * A figure is a Role promoted to a persistent identity, so it is a plain file
 * in the config dir. Resolving it here (rather than inside the host) keeps the
 * host free of figure concepts: it receives a name and a prompt suffix, and
 * knows nothing about where they came from.
 *
 * An unknown name is an ERROR, never a silent fallback to the plain harness: a
 * typo that quietly runs without its rules looks like the figure is broken.
 */
async function resolveFigure(
  cfg: ArnessConfig,
  cli: Cli,
): Promise<string | null> {
  if (cli.figure === undefined || cli.figure === "") return null;
  const { loadFigure, figurePromptBlock } = await import("./gui/figures.ts");
  const found = await loadFigure(cfg, cli.figure);
  if (found === null) {
    const { loadFigures } = await import("./gui/figures.ts");
    const available = (await loadFigures(cfg)).map((f) => f.name);
    console.error(
      available.length === 0
        ? `arness: unknown figure "${cli.figure}" (no figures defined; add one at ${cfg.configDir}/figures/<name>.md)`
        : `arness: unknown figure "${cli.figure}" (defined: ${available.join(", ")})`,
    );
    return null;
  }
  figureSuffix = figurePromptBlock(found);
  return found.name;
}

/** Set by `resolveFigure`; read by the caller that builds the host. Module
 *  state rather than a parameter because only one front-end runs per process. */
let figureSuffix = "";

async function runReindex(cfg: ArnessConfig): Promise<number> {
  const { reindexSessions } = await import("./gui/reindex.ts");
  const result = await reindexSessions(cfg);
  console.log(
    `reindexed ${result.scanned} session(s): ${result.events} events, ${result.calls} provider calls, ${result.tools} tool results`,
  );
  if (result.skipped > 0)
    console.log(`skipped ${result.skipped} empty or unreadable log(s)`);
  console.log(`schema v${result.schemaVersion}`);
  return 0;
}

async function runGui(cfg: ArnessConfig, cli: Cli): Promise<number> {
  const { startGui } = await import("./gui/run.ts");
  let port: number | undefined;
  if (cli.port !== undefined) {
    const parsed = Number(cli.port);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      console.error("arness: --port must be 0-65535");
      return 2;
    }
    port = parsed;
  }
  const handle = await startGui({
    cfg,
    ...(cli.figure !== undefined ? { figure: cli.figure } : {}),
    noOpen: cli.noOpen,
  // The desktop shell owns the window, so the page draws its title strip and
  // window buttons. Nothing else sets this; a browser run must not claim it.
  desktop: cli.desktop,
    ...(port !== undefined ? { port } : {}),
  });
  // The URL carries the per-launch token in its FRAGMENT, which a browser never
  // sends to the server and which therefore cannot land in an access log.
  console.log(`arness cockpit: ${handle.openUrl}`);
  console.log("loopback only · one session · ctrl-c to stop");
  // Hold the process open: the server IS the process.
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      void handle.close().then(resolve);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

/**
 * Ask on the terminal. Typed approval only: a rule that says `ask` means a
 * human decided, and defaulting an unanswered prompt to "yes" would make the
 * rule decorative.
 */
function confirmOnTty(
  approval: { reason: string },
  call: { name: string; args: string },
): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise<boolean>((resolve) => {
    rl.question(
      `arness: approve ${call.name}? (${approval.reason})\n  ${call.args.slice(0, 200)}\n[y/N] `,
      (answer) => {
        rl.close();
        resolve(/^y(es)?$/i.test(answer.trim()));
      },
    );
  });
}

async function runTui(cfg: ArnessConfig, cli: Cli): Promise<number> {
  const { startTui } = await import("./tui/tui.ts");
  const figure = await resolveFigure(cfg, cli);
  // The assembly lives in core/session-host.ts; this function only decides that
  // the TUI is the front-end and maps a host onto TuiDeps.
  const host = await createSessionHost(cfg, {
    noExt: cli.noExt,
    confirm: confirmOnTty,
    ...(figure === null ? {} : { figure, systemPromptSuffix: figureSuffix }),
  });
  const { session, registry, provider, systemPrompt, ext, review } = host;
  // The TUI owns the `ask`: it is the only surface that can hide what is typed
  // without fighting its own raw-mode input loop for stdin.
  const connectFor =
    (ask: Ask) =>
    (args: string[]) =>
      runConnect(args, { configDir: cfg.configDir, current: cfg, ask });
  try {
    return await startTui(
      {
        session,
        provider,
        registry,
        // Extension diagnostics go to the TUI panel, not the chat transcript.
        extLog: host.extLog,
        // Which extensions actually loaded, so the panel can name them.
        ...(host.extSummary ? { extSummary: host.extSummary } : {}),
        config: cfg,
        ledgerPath: ledgerPath(cfg.stateDir),
        systemPrompt,
        contextWindow: host.contextWindow,
        themeMode: cfg.theme.mode,
        readSkill: host.readSkill,
        memoryReport: host.memoryReport,
        memoryTurn: host.memoryTurn,
        learnRun: async () => formatReview(await review.run("manual")),
        connectRun: connectFor,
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
    // The host owns teardown order; `stop` is idempotent and runs the review
    // before memory unregisters the tools the review writes through.
    await host.stop("exit");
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
  const figure = await resolveFigure(cfg, cli);
  // Print mode is one turn and exits, but it needs the same assembly as any
  // other front-end: same registry, same frozen skills and memory, same prompt,
  // same capabilities. `host.stop()` handles the teardown for both branches.
  const host = await createSessionHost(cfg, {
    noExt: cli.noExt,
    ...(figure === null ? {} : { figure, systemPromptSuffix: figureSuffix }),
  });
  const { session, registry, provider, systemPrompt, ext } = host;
  const tools = registry
    .specs()
    .map((t) => t.name)
    .join(", ");

  if (cli.dryRun) {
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
    // "dry-run" also tells the host not to run the review's session-end pass: a
    // dry run is defined as sending no request.
    await host.stop("dry-run");
    return 0;
  }

  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.on("SIGINT", onSigint);
  host.memoryTurn(); // print mode is exactly one turn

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
            // `replace`, not `push`: this line is rewritten in place, and the
            // coalescer appends by design. Pushing every delta concatenated the
            // updates into one growing string behind the carriage return.
            status.replace(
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
      // The host owns capability teardown and the review/memory ordering.
      await host.stop("exit");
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
