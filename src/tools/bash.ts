/**
 * bash — spawn, stream, timeout, abort.
 *
 * This is unrestricted code execution on a single-user local machine, not a
 * sandbox. The `tool_call` hook exists so an extension can veto a call; core
 * promises nothing it cannot enforce. See README.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";

import { type Tool, type ToolContext, type ToolOutcome } from "./registry.ts";

/** System shell: bash where it exists, cmd where it must. The tool keeps its
 *  `bash` name everywhere (registry, prompt, tests) so scripts stay portable. */
const IS_WIN = process.platform === "win32";
const SHELL = IS_WIN ? (process.env.ComSpec ?? "cmd.exe") : "bash";
const shellArgs = (command: string): string[] =>
  IS_WIN ? ["/d", "/s", "/c", command] : ["-lc", command];

export interface BashOptions {
  defaultTimeoutMs?: number;
  maxOutputBytes?: number;
}

export function bashTool(options: BashOptions = {}): Tool {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
  const maxOutputBytes = options.maxOutputBytes ?? 100_000;

  return {
    name: "bash",
    description: IS_WIN
      ? "Run a shell command with cmd; returns stdout and stderr combined."
      : "Run a shell command with bash -lc; returns stdout and stderr combined.",
    source: "core",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "shell command" },
        timeoutMs: {
          type: "number",
          description: `kill after this many ms (default ${defaultTimeoutMs})`,
        },
        cwd: {
          type: "string",
          description: "working directory (default: session cwd)",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
    run(args, ctx): Promise<ToolOutcome> {
      return runBash(String(args.command ?? ""), args, ctx, {
        defaultTimeoutMs,
        maxOutputBytes,
      });
    },
  };
}

async function runBash(
  command: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  cfg: { defaultTimeoutMs: number; maxOutputBytes: number },
): Promise<ToolOutcome> {
  if (command.trim() === "")
    return { ok: false, output: "bash failed: empty command" };
  const timeoutMs =
    typeof args.timeoutMs === "number"
      ? Math.max(1, Math.trunc(args.timeoutMs))
      : cfg.defaultTimeoutMs;
  const cwd =
    typeof args.cwd === "string" && args.cwd !== ""
      ? resolve(ctx.cwd, args.cwd)
      : ctx.cwd;
  const startedAt = Date.now();

  // An already-aborted signal fires no `abort` event, so the listener below would
  // never run and the command would execute anyway. Check before spawning.
  if (ctx.signal?.aborted)
    return {
      ok: false,
      output: "bash aborted before start",
      meta: {
        code: null,
        signal: null,
        ms: 0,
        cwd,
        timedOut: false,
        truncated: false,
        aborted: true,
      },
    };

  // `detached` makes the child a process-group leader. A backgrounded grandchild
  // inherits the stdout/stderr pipes, so `close` never fires while it lives, and
  // killing only the direct pid leaves it running. Signals go to the group.
  // (No-op on Windows, which has no process groups: abort/timeout kill the
  // direct child only, matching what cmd can express.)
  const child = spawn(SHELL, shellArgs(command), {
    cwd,
    env: process.env,
    detached: !IS_WIN,
  });
  let out = "";
  let truncated = false;
  let timedOut = false;
  let spawnError: Error | null = null;

  const append = (chunk: string): void => {
    if (out.length >= cfg.maxOutputBytes) {
      truncated = true;
      return;
    }
    out += chunk;
    if (out.length > cfg.maxOutputBytes) {
      out = out.slice(0, cfg.maxOutputBytes);
      truncated = true;
    }
  };
  const onChunk = (chunk: Uint8Array | string): void => {
    append(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
  };
  child.stdout?.on("data", onChunk);
  child.stderr?.on("data", onChunk);

  /** Negative pid = the whole process group (bash and everything it started).
   *  Plain child kill on Windows, which has no process groups. */
  const killGroup = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    if (!IS_WIN) {
      try {
        process.kill(-child.pid, signal);
      } catch {
        // group already gone
      }
    }
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup("SIGTERM");
  }, timeoutMs);
  const onAbort = (): void => killGroup("SIGKILL");
  ctx.signal?.addEventListener("abort", onAbort);

  const exit = await new Promise<{
    code: number | null;
    signal: string | null;
  }>((resolveExit) => {
    let settled = false;
    const finish = (code: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      resolveExit({ code, signal });
    };
    child.on("error", (err) => {
      spawnError = err;
      finish(null, null);
    });
    // Resolve on `exit`, not `close`: `close` waits for the pipes, which a
    // surviving background grandchild holds open forever.
    child.on("exit", (code, signal) => {
      // The timeout must not outlive the process it targets: `exit` fires after
      // Node's waitpid, so the pid is already reapable from here on.
      clearTimeout(timer);
      const grace = setTimeout(() => {
        detachStdio(child);
        finish(code, signal);
      }, 50);
      child.once("close", (closeCode, closeSignal) => {
        clearTimeout(grace);
        finish(closeCode ?? code, closeSignal ?? signal);
      });
    });
  });

  clearTimeout(timer);
  ctx.signal?.removeEventListener("abort", onAbort);
  // Clean the group up HERE rather than leaving a detached timer to SIGKILL it a
  // second later. This NARROWS the window in which a reaped pid can be reused as
  // another group's leader; it does not remove it, because the direct child's exit
  // may precede the group actually being gone.
  if (timedOut || ctx.signal?.aborted) killGroup("SIGKILL");
  detachStdio(child);

  const durationMs = Date.now() - startedAt;
  const meta = {
    code: exit.code,
    signal: exit.signal,
    ms: durationMs,
    cwd,
    timedOut,
    truncated,
    aborted: ctx.signal?.aborted === true,
  };

  if (spawnError) {
    return {
      ok: false,
      output: `bash failed: ${(spawnError as Error).message}`,
      meta,
    };
  }
  if (ctx.signal?.aborted) {
    return {
      ok: false,
      output: `${out}${out === "" ? "" : "\n"}(aborted)`,
      meta,
    };
  }
  if (timedOut) {
    return {
      ok: false,
      output: `${out}\n(aborted after ${timeoutMs}ms)`,
      meta,
    };
  }
  const body =
    out +
    (truncated
      ? `\n... (output truncated at ${cfg.maxOutputBytes} bytes)`
      : "");
  if (exit.code !== 0) {
    return {
      ok: false,
      output:
        body === "" ? `(exit ${exit.code ?? "signal"} with no output)` : body,
      meta,
    };
  }
  return { ok: true, output: body, meta };
}

/** Drop the pipes: their data listeners and the handles themselves. A grandchild
 *  can hold a pipe open indefinitely, and a held pipe keeps the process alive. */
function detachStdio(child: ChildProcess): void {
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    stream.removeAllListeners("data");
    try {
      stream.destroy();
    } catch {
      // already destroyed
    }
  }
}
