/**
 * browser-auto — eleven thin tools over an untouched Python daemon.
 *
 * Schemas translate verbatim; signal threading, spawn, lockfile and localhost
 * fetch stay as-is. Shutdown maps to session_end with a group kill. The daemon
 * file is stdlib-only and is never modified by this module.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ArnessHost } from "../../src/ext/types.ts";

const PORT_ENV = "ARNESS_BROWSER_PORT";
const DEFAULT_PORT = 19231;

function lockFile(cwd: string): string {
  return join(cwd, ".arness", "browser.lock");
}

function daemonFile(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "daemon.py");
}

async function health(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    return res.ok;
  } catch {
    return false;
  }
}

export default function setup(host: ArnessHost): void {
  const cwd = host.cwd;
  const cfg = host.config.get("browser");
  const cfgPort =
    typeof cfg === "object" &&
    cfg !== null &&
    !Array.isArray(cfg) &&
    typeof (cfg as Record<string, unknown>).port === "number"
      ? Number((cfg as Record<string, unknown>).port)
      : null;
  const port = Number(process.env[PORT_ENV] ?? cfgPort ?? DEFAULT_PORT);
  let child: ChildProcess | null = null;

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async function ensure(): Promise<boolean> {
    if (await health(port)) return true;
    try {
      const lock = JSON.parse(await readFile(lockFile(cwd), "utf8")) as {
        pid?: unknown;
        port?: unknown;
      };
      if (
        typeof lock.pid === "number" &&
        lock.port === port &&
        alive(lock.pid)
      ) {
        return health(port);
      }
    } catch {
      // stale or missing lock: spawn below
    }
    try {
      child = spawn("python3", [daemonFile(), "--port", String(port)], {
        cwd: tmpdir(),
        stdio: "ignore",
        detached: true,
      });
      child.unref();
      if (child.pid !== undefined) {
        await mkdir(join(cwd, ".arness"), { recursive: true });
        await writeFile(
          lockFile(cwd),
          JSON.stringify({ pid: child.pid, port }),
        );
      }
    } catch {
      return false;
    }
    for (let i = 0; i < 20; i += 1) {
      if (await health(port)) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  async function shutdown(): Promise<void> {
    try {
      await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST" });
    } catch {
      // already gone; the kill below finishes it
    }
    if (child?.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // nothing left to kill
        }
      }
    }
    child = null;
    try {
      await rm(lockFile(cwd), { force: true });
    } catch {
      // lock removal is best-effort
    }
  }

  // Awaited, not fire-and-forget: emit() waits for hook results, so returning
  // the promise lets session_end actually finish the POST/kill/lock-rm before
  // the process tears everything down. A detached, unref'd child with an
  // in-flight shutdown was an orphan with a lockfile.
  host.on("session_end", async () => {
    await shutdown();
  });

  async function call(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; output: string }> {
    if (!(await ensure()))
      return { ok: false, output: "browser daemon unavailable" };
    let res: Response;
    try {
      res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: body === null ? "GET" : "POST",
        ...(body === null
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        output: `browser fetch failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return { ok: false, output: `browser bad response from ${path}` };
    }
    if (!res.ok)
      return { ok: false, output: `browser ${path}: ${JSON.stringify(data)}` };
    return { ok: true, output: JSON.stringify(data) };
  }

  const str = (name: string) => ({
    type: "object" as const,
    properties: { [name]: { type: "string" as const } },
    required: [name],
  });

  const tools: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, { type: "string" | "number" }>;
      required?: string[];
    };
    path: string;
    bodyOf: (args: Record<string, unknown>) => unknown;
  }[] = [
    {
      name: "browser_open",
      description: "Open a URL in the daemon.",
      parameters: str("url"),
      path: "/open",
      bodyOf: (a) => ({ url: String(a.url) }),
    },
    {
      name: "browser_snapshot",
      description: "Current url and title.",
      parameters: { type: "object", properties: {} },
      path: "/snapshot",
      bodyOf: () => null,
    },
    {
      name: "browser_click",
      description: "Click a selector.",
      parameters: str("selector"),
      path: "/click",
      bodyOf: (a) => ({ selector: String(a.selector) }),
    },
    {
      name: "browser_type",
      description: "Type text into a selector.",
      parameters: {
        type: "object",
        properties: { selector: { type: "string" }, text: { type: "string" } },
        required: ["selector", "text"],
      },
      path: "/type",
      bodyOf: (a) => ({ selector: String(a.selector), text: String(a.text) }),
    },
    {
      name: "browser_screenshot",
      description: "Capture the current page (offline stub: returns state).",
      parameters: { type: "object", properties: {} },
      path: "/screenshot",
      bodyOf: () => ({}),
    },
    {
      name: "browser_back",
      description: "Go back.",
      parameters: { type: "object", properties: {} },
      path: "/back",
      bodyOf: () => null,
    },
    {
      name: "browser_forward",
      description: "Go forward.",
      parameters: { type: "object", properties: {} },
      path: "/forward",
      bodyOf: () => null,
    },
    {
      name: "browser_reload",
      description: "Reload.",
      parameters: { type: "object", properties: {} },
      path: "/reload",
      bodyOf: () => null,
    },
    {
      name: "browser_eval",
      description: "Evaluate a snippet (echoed by the offline daemon).",
      parameters: str("js"),
      path: "/eval",
      bodyOf: (a) => ({ js: String(a.js) }),
    },
  ];

  for (const t of tools) {
    const { name, description, parameters, path, bodyOf } = t;
    host.registerTool({
      name,
      description,
      parameters,
      run: async (args, ctx) => call(path, bodyOf(args), ctx.signal),
    });
  }

  host.registerTool({
    name: "browser_wait",
    description: "Wait up to 10s locally.",
    parameters: {
      type: "object",
      properties: { ms: { type: "number" } },
      required: ["ms"],
    },
    run: async (args) => {
      const ms = Math.min(10_000, Math.max(0, Number(args.ms ?? 0)));
      await new Promise((r) => setTimeout(r, ms));
      return { ok: true, output: `waited ${ms}ms` };
    },
  });

  host.registerTool({
    name: "browser_close",
    description: "Shut the daemon down and drop the lock.",
    parameters: { type: "object", properties: {} },
    run: async () => {
      await shutdown();
      return { ok: true, output: "browser closed" };
    },
  });
}
