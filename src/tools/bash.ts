/**
 * bash — spawn, stream, timeout, abort.
 *
 * This is unrestricted code execution on a single-user local machine, not a
 * sandbox. The `tool_call` hook exists so an extension can veto a call; core
 * promises nothing it cannot enforce. See README.
 */

import { spawn } from "node:child_process";
import { resolve } from "node:path";

import { type Tool, type ToolContext, type ToolOutcome } from "./registry.ts";

export interface BashOptions {
  defaultTimeoutMs?: number;
  maxOutputBytes?: number;
}

export function bashTool(options: BashOptions = {}): Tool {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
  const maxOutputBytes = options.maxOutputBytes ?? 100_000;

  return {
    name: "bash",
    description:
      "Run a shell command with bash -lc. Returns combined stdout and stderr.",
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

  const child = spawn("bash", ["-lc", command], { cwd, env: process.env });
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

  const kill = (signal: string): void => {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  };
  let escalation: ReturnType<typeof setTimeout> | null = null;
  const timer = setTimeout(() => {
    timedOut = true;
    kill("SIGTERM");
    escalation = setTimeout(() => kill("SIGKILL"), 1000);
  }, timeoutMs);
  const onAbort = (): void => kill("SIGKILL");
  ctx.signal?.addEventListener("abort", onAbort);

  const exit = await new Promise<{
    code: number | null;
    signal: string | null;
  }>((resolveExit) => {
    child.on("error", (err) => {
      spawnError = err;
      resolveExit({ code: null, signal: null });
    });
    child.on("close", (code, signal) => resolveExit({ code, signal }));
  });

  clearTimeout(timer);
  if (escalation) clearTimeout(escalation);
  ctx.signal?.removeEventListener("abort", onAbort);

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
