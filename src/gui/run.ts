/**
 * `arness gui` — serve the cockpit and open a browser.
 *
 * This is a front-end, not a service. One process, one session, one turn at a
 * time, bound to 127.0.0.1, gone when the process exits. There is no daemon,
 * no supervisor, and nothing to shut down but the terminal.
 */

import { spawn } from "node:child_process";

import { loadConfig, type ArnessConfig } from "../core/config.ts";
import { createSessionHost, composeSystemPrompt } from "../core/session-host.ts";
import { loadTheme } from "../tui/theme.ts";
import { Cockpit } from "./cockpit.ts";
import { startServer } from "./server.ts";
import { loadFigures, loadFigure, defaultFigure, figurePromptBlock, type Figure } from "./figures.ts";
import { reindexSessions } from "./reindex.ts";

export interface GuiOptions {
  cfg: ArnessConfig;
  /** Figure to run as; empty string means the plain harness. */
  figure?: string;
  /** Skip opening a browser. Tests set this. */
  noOpen?: boolean;
  /** The desktop shell started us, so the page is driving a real window:
   *  it renders the title strip and the three window buttons. */
  desktop?: boolean;
  port?: number;
  /** Skip loading extensions. */
  noExt?: boolean;
}

export interface GuiHandle {
  url: string;
  openUrl: string;
  port: number;
  close: () => Promise<void>;
}

/** `git diff` is the source of truth for diffs; this only runs it. Rendering a
 *  diff is a solved problem and reimplementing it would be strictly worse. */
async function runGitDiff(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else if (code === 1) resolve(out); // diff exits 1 when there IS a diff
      else reject(new Error(err.trim() || `git exited ${code}`));
    });
  });
}

export async function startGui(opts: GuiOptions): Promise<GuiHandle> {
  const { cfg } = opts;
  const theme = await loadTheme({ mode: cfg.theme.mode });

  // A stale index is rebuilt rather than trusted: the graph and search are read
  // from it, and a schema from a previous build would present wrong numbers as
  // if they were current.
  try {
    const { openIndex } = await import("./index-store.ts");
    const probe = openIndex(cfg.stateDir);
    const current = probe.isCurrent();
    probe.close();
    if (!current) await reindexSessions(cfg);
  } catch {
    // An index that cannot be opened is not fatal: the host opens its own and
    // write-through repopulates it.
  }

  const wanted = opts.figure ?? "";
  const figure: Figure =
    wanted === "" ? defaultFigure() : ((await loadFigure(cfg, wanted)) ?? defaultFigure());

  const block = figurePromptBlock(figure.name === "" ? null : figure);

  // The figure's durable rules join the ONE system prompt. Composed ONCE, here,
  // and passed into the host: re-composing per turn would shift the cached
  // prefix on every write, which is the regression the optimizer prevents.
  const host = await createSessionHost(cfg, {
    noExt: opts.noExt ?? false,
    figure: figure.name === "" ? null : figure.name,
    ...(block === "" ? {} : { systemPromptSuffix: block }),
  });

  const figures = await loadFigures(cfg);
  const cockpit = new Cockpit(host, {
    figure: figure.name === "" ? null : figure.name,
    figures: figures.map((f) => f.name),
    theme: { source: theme.source, variant: theme.variant },
    diff: runGitDiff,
    onApproval: (id, info) => {
      // Pushed to the browser over the event stream, which renders the prompt
      // and answers via /api/approve. The turn stays blocked until it does.
      cockpit.announceApproval(id, info);
      process.stderr.write(
        `arness: approval needed — ${info.tool} (${info.reason})\n`,
      );
    },
  });

  const server = await startServer({
  cockpit,
  theme,
  ...(opts.port !== undefined ? { port: opts.port } : {}),
  ...(opts.desktop !== undefined ? { desktop: opts.desktop } : {}),
});

  if (opts.noOpen !== true) void openBrowser(server.openUrl);

  return {
    url: server.url,
    openUrl: server.openUrl,
    port: server.port,
    close: async () => {
      await server.close();
      await host.stop("exit");
    },
  };
}

/** Deliberately not a shell string: no quoting to get wrong, and no shell to
 *  interpret a path. */
function openBrowser(url: string): void {
  const cmd =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  try {
    const child = spawn(cmd, [url], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // A headless machine has no browser; the URL is printed either way.
  }
}

/** Exported for the host tests: the composed prompt a figure produces. */
export { composeSystemPrompt };
