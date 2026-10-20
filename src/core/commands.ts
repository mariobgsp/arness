/**
 * Slash commands. The loop never imports this module: the TUI parses a line,
 * runs the local command itself, and only sends non-slash lines to `runTurn`.
 * Unknown commands are an error, never silence.
 */

import type { Session } from "./session.ts";
import { readLedger, summarize, formatSavings } from "../optimizer/report.ts";
import type { ThemeMode } from "../tui/theme.ts";

export const SLASH_COMMANDS = [
  "/help",
  "/quit",
  "/fork",
  "/branches",
  "/switch",
  "/undo",
  "/savings",
  "/theme",
  "/skill",
  "/memory",
  "/learn",
] as const;

export interface ExtCommandContext {
  cwd: string;
  sessionId: string;
  signal?: AbortSignal;
}

export interface ExtCommandOutcome {
  ok: boolean;
  text: string;
}

export interface ExtCommandRecord {
  description: string;
  handler: (
    argv: string[],
    ctx: ExtCommandContext,
  ) => Promise<ExtCommandOutcome>;
  owner: string;
}

/** Loader-owned table, dispatched after the builtins. */
export type ExtCommandTable = Map<string, ExtCommandRecord>;

export interface ParsedSlash {
  name: string;
  args: string[];
  raw: string;
}

export class CommandError extends Error {}

/** Start-of-line `/` only. Returns null for ordinary input (including an empty
 *  line and a `/` that is not first). */
export function parseSlash(line: string): ParsedSlash | null {
  if (!line.startsWith("/")) return null;
  const parts = line
    .trim()
    .split(/\s+/)
    .filter((p) => p !== "");
  const name = parts[0] ?? "";
  if (name === "" || name === "/")
    throw new CommandError(`unknown command: ${line.trim()}`);
  return { name, args: parts.slice(1), raw: line.trim() };
}

export function helpText(extra?: ExtCommandTable): string {
  const base = [
    "/help — this list",
    "/quit — leave (empty line twice also works via Ctrl+D)",
    "/fork [eventId] — branch from an event (default: branch head); pointer only, no copying",
    "/branches — list branches with their heads",
    "/switch <id> — move the pointer to another branch",
    "/savings — optimizer totals from the ledger",
    "/theme [auto|dark|light] — show or set the theme mode",
    "/skill <name> — print one skill body on demand (bodies never auto-inject)",
    "/memory — stored facts with entry counts and budget used (injected snapshot is frozen per session)",
    "/learn — review the recent work on a fork and store durable facts; reports what it learned and what it cost",
    "/connect [provider] [base-url] — store a provider's API key (masked prompt), list its models, activate one",
  ];
  if (extra) {
    for (const [name, rec] of [...extra.entries()].sort((a, b) =>
      a[0] < b[0] ? -1 : 1,
    )) {
      base.push(`/${name} — ${rec.description} (from ${rec.owner})`);
    }
  }
  return base.join("\n");
}

export interface CommandDeps {
  session: Session;
  ledgerPath?: string;
  themeMode: () => ThemeMode;
  setThemeMode: (mode: ThemeMode) => void;
  /** Skill-body reader, wired to the frozen session snapshot. Bodies are
   *  returned only on explicit `/skill <name>` demand, never injected. */
  readSkill?: (name: string) => Promise<string | null>;
  /** `/memory`: the stored facts plus the budget they use, wired to the
   *  capability's own reporter. */
  memoryReport?: () => string;
  /** `/learn`: run a review of the working branch on a fork, then report what
   *  was learned and what it cost. Wired to the review capability. */
  learnRun?: () => Promise<string>;
  /** `/connect <provider> [base-url]`: ask for the key, read the provider's
   *  live model list, write the key to auth.json and the choice to arness.json.
   *  Undefined in a front-end that cannot ask for a secret (the cockpit calls
   *  the same flow over HTTP instead). */
  connectRun?: (args: string[]) => Promise<string>;
}

/** Run a parsed slash command. Validates everything BEFORE touching the log, so
 *  a failing command leaves the session file byte-identical. Returns the text
 *  to print plus whether the TUI should quit. Extension commands dispatch
 *  after the builtins; unknown stays an error. */
export async function runLocal(
  cmd: ParsedSlash,
  deps: CommandDeps,
  extra?: ExtCommandTable,
): Promise<{ output: string; quit: boolean }> {
  switch (cmd.name) {
    case "/help":
      if (cmd.args.length > 0)
        throw new CommandError("/help takes no arguments");
      return { output: helpText(extra), quit: false };
    case "/quit":
      if (cmd.args.length > 0)
        throw new CommandError("/quit takes no arguments");
      return { output: "bye", quit: true };
    case "/branches": {
      if (cmd.args.length > 0)
        throw new CommandError("/branches takes no arguments");
      const lines: string[] = [];
      for (const b of deps.session.listBranches()) {
        const cur = b.id === deps.session.currentBranchId ? "*" : " ";
        lines.push(
          `${cur} ${b.id} head=${b.headEventId ?? "(empty)"}${b.forkedAtEventId ? ` forkedAt=${b.forkedAtEventId}` : ""}`,
        );
      }
      return { output: lines.join("\n"), quit: false };
    }
    case "/fork": {
      if (cmd.args.length > 1) throw new CommandError("usage: /fork [eventId]");
      const at = cmd.args[0] ?? deps.session.branch().headEventId;
      if (!at)
        throw new CommandError("/fork: nothing to fork from (empty branch)");
      // Validate before appending: unknown events must not touch the log.
      if (!deps.session.eventById(at))
        throw new CommandError(`/fork: unknown event ${at}`);
      if (
        !deps.session
          .eventsOf(deps.session.currentBranchId)
          .some((e) => e.id === at)
      )
        throw new CommandError(
          `/fork: event ${at} is not on branch ${deps.session.currentBranchId}`,
        );
      const branch = await deps.session.forkBranch(at);
      return { output: `forked ${branch.id} at ${at}`, quit: false };
    }
    case "/undo": {
      if (cmd.args.length > 0)
        throw new CommandError("/undo takes no arguments");
      // "Undo" here means FORK-AND-SWITCH, never deletion: the log is
      // append-only, and a branch pointer costs nothing and loses nothing. The
      // old turn stays on its own branch, visible in /branches.
      const events = deps.session.eventsOf();
      let lastUser = -1;
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]?.kind === "user_message") {
          lastUser = i;
          break;
        }
      }
      if (lastUser <= 0)
        throw new CommandError("/undo: nothing to undo (no earlier turn)");
      const at = events[lastUser - 1]?.id;
      if (!at) throw new CommandError("/undo: nothing to undo (no earlier turn)");
      const branch = await deps.session.forkBranch(at);
      return {
        output: `undone: forked ${branch.id} at ${at} (the old turn is intact — /branches, /switch)`,
        quit: false,
      };
    }
    case "/switch": {
      if (cmd.args.length !== 1 || !cmd.args[0])
        throw new CommandError("usage: /switch <branchId>");
      const target = cmd.args[0];
      // Validate before appending: unknown branches must not touch the log.
      if (!deps.session.branches.has(target))
        throw new CommandError(`/switch: unknown branch ${target}`);
      await deps.session.switchBranch(target);
      return { output: `on ${target}`, quit: false };
    }
    case "/savings": {
      if (cmd.args.length > 0)
        throw new CommandError("/savings takes no arguments");
      const rows = await readLedger(deps.ledgerPath ?? "");
      return { output: formatSavings(summarize(rows)), quit: false };
    }
    case "/theme": {
      if (cmd.args.length > 1)
        throw new CommandError("usage: /theme [auto|dark|light]");
      const want = cmd.args[0];
      if (want === undefined)
        return { output: `theme ${deps.themeMode()}`, quit: false };
      if (want !== "auto" && want !== "dark" && want !== "light")
        throw new CommandError("usage: /theme [auto|dark|light]");
      deps.setThemeMode(want);
      return { output: `theme ${want}`, quit: false };
    }
    case "/skill": {
      if (cmd.args.length !== 1 || !cmd.args[0])
        throw new CommandError("usage: /skill <name>");
      if (!deps.readSkill) throw new CommandError("/skill: no skills loaded");
      const name = cmd.args[0];
      const body = await deps.readSkill(name);
      if (body === null)
        throw new CommandError(`/skill: unknown skill ${name}`);
      return { output: body, quit: false };
    }
    case "/memory": {
      if (cmd.args.length > 0)
        throw new CommandError("/memory takes no arguments");
      if (!deps.memoryReport)
        throw new CommandError("/memory: no memory store loaded");
      return { output: deps.memoryReport(), quit: false };
    }
    case "/learn": {
      if (cmd.args.length > 0)
        throw new CommandError("/learn takes no arguments");
      if (!deps.learnRun)
        throw new CommandError("/learn: no review capability loaded");
      return { output: await deps.learnRun(), quit: false };
    }
    case "/connect": {
      if (!deps.connectRun)
        throw new CommandError(
          "/connect: this front-end cannot ask for a key; use a terminal, or the cockpit's connect panel",
        );
      return { output: await deps.connectRun(cmd.args), quit: false };
    }
    default: {
      if (extra) {
        const rec = extra.get(cmd.name.replace(/^\//, ""));
        if (rec) {
          const res = await rec.handler(cmd.args, {
            cwd: deps.session.cwd,
            sessionId: deps.session.id,
          });
          return { output: res.text, quit: false };
        }
      }
      throw new CommandError(`unknown command: ${cmd.name} (try /help)`);
    }
  }
}
