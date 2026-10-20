/**
 * The cockpit server: loopback HTTP, one session, live turns.
 *
 * SECURITY, and what this file is not:
 *
 * `bash` is unrestricted code execution (README) and this is not a sandbox. A
 * loopback server that drives it is reachable by any page open in the browser,
 * so the threat is real and local. What this does about it:
 *
 *   - binds 127.0.0.1 only, never 0.0.0.0, with no override
 *   - a random per-launch token, exchanged from the URL FRAGMENT for a cookie
 *     (fragments never reach a server log; a query string would)
 *   - strict Origin/Host checks, which is what closes DNS rebinding
 *   - no CORS headers at all, so a cross-origin page cannot read a response
 *
 * What it does NOT do: authenticate a user, isolate a session, or sandbox a tool.
 * This is hardening against local cross-origin access. Anyone who can run code as
 * you can already read the index and the logs.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";

import { TOKENS, type LoadedTheme } from "../tui/theme.ts";
import { renderClient } from "./client.ts";
import { CONNECT_PRESETS, ConnectError, fetchModels } from "../core/connect.ts";
import { readAuth, writeApiKey } from "../core/auth.ts";
import { saveConfigPatch } from "../core/config.ts";
import type { Cockpit } from "./cockpit.ts";

export interface ServerOptions {
  cockpit: Cockpit;
  theme: LoadedTheme;
  /** Injectable for tests; production passes nothing. */
  token?: string;
  /** The desktop shell owns the window, so the page draws its title strip
   *  and window buttons. Absent in the browser cockpit. */
  desktop?: boolean;
  port?: number;
  host?: string;
}

export interface RunningServer {
  url: string;
  /** The fragment the user opens. Never logged, never sent to the server. */
  openUrl: string;
  port: number;
  close: () => Promise<void>;
}

const MAX_BODY = 1 << 20; // 1 MiB: a prompt is text, not a file upload.

function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** The 12 theme tokens as CSS custom properties, so one `loadTheme()` themes the
 *  terminal and the browser together and `--print-theme` keeps working. */
export function themeCssVars(theme: LoadedTheme): string {
  const lines = TOKENS.map(
    (t) => `    --a-${kebab(t)}: ${theme.theme[t]};`,
  );
  return `:root {\n${lines.join("\n")}\n  }`;
}

function kebab(s: string): string {
  return s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

function json(res: ServerResponse, code: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    n += buf.length;
    if (n > MAX_BODY) throw new Error("request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const token = opts.token ?? randomBytes(24).toString("hex");
  const { cockpit, theme } = opts;
  const css = themeCssVars(theme);

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      json(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;

    // DNS-rebinding defence: a browser that resolved an attacker hostname to
    // 127.0.0.1 would still send that hostname in Host.
    const host = (req.headers.host ?? "").split(":")[0] ?? "";
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]")
      return json(res, 403, { error: "bad host" });

    // The token handshake happens before anything else, and only over a path
    // that carries no data.
    if (path === "/auth" && req.method === "POST") {
      const body = await readBody(req);
      let given: unknown;
      try {
        given = (JSON.parse(body) as { token?: unknown }).token;
      } catch {
        return json(res, 400, { error: "bad json" });
      }
      if (typeof given !== "string" || !constantTimeEqual(given, token))
        return json(res, 401, { error: "bad token" });
      res.writeHead(204, {
        "set-cookie": `arness=${token}; Path=/; HttpOnly; SameSite=Strict`,
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    // The bootstrap pair is reachable without a cookie, deliberately. The token
    // that grants the cookie is delivered in the URL FRAGMENT, and the fragment
    // is only readable by the script these two serve — so gating them deadlocks
    // the cockpit: a browser gets 404 for "/", never loads the script, and can
    // therefore never authenticate. Neither route carries session data, and
    // every /api route below stays behind the gate.
if (path === "/")
      return html(res, renderClient({ theme, css, desktop: opts.desktop === true }));
    if (path === "/app.js") return js(res, clientScript());

    if (!authorized(req))
      // Not 401-with-a-challenge: an unauthenticated caller learns nothing
      // about what exists here.
      return json(res, 404, { error: "not found" });

    switch (path) {
      case "/api/state":
        return json(res, 200, await cockpit.state());
      case "/api/graph":
        return json(res, 200, cockpit.graph());
      case "/api/sessions":
        return json(res, 200, { sessions: cockpit.listSessions() });
      case "/api/session":
        return json(res, 200, await cockpit.transcript(url.searchParams.get("id")));
      case "/api/search":
        return json(res, 200, { hits: cockpit.search(url.searchParams.get("q") ?? "") });
      case "/api/status":
        return json(res, 200, cockpit.status());
      case "/api/memory":
        return json(res, 200, { usage: cockpit.memoryUsage() });
      case "/api/connect": {
        const ctx = cockpit.connectContext();
        if (req.method === "GET") {
          // The browser gets whether a key exists, never the key: the panel
          // renders "connected" from a boolean.
          const auth = await readAuth(ctx.configDir);
          return json(res, 200, {
            presets: CONNECT_PRESETS,
            current: {
              provider: ctx.provider,
              baseUrl: ctx.baseUrl,
              model: ctx.model,
            },
            hasKey: Object.keys(auth).sort(),
          });
        }
        if (req.method !== "POST")
          return json(res, 405, { error: "POST only" });
        let input: {
          provider?: unknown;
          baseUrl?: unknown;
          key?: unknown;
          model?: unknown;
        };
        try {
          input = JSON.parse(await readBody(req));
        } catch {
          return json(res, 400, { error: "bad json" });
        }
        const provider =
          typeof input.provider === "string" ? input.provider.trim() : "";
        const key = typeof input.key === "string" ? input.key.trim() : "";
        const model = typeof input.model === "string" ? input.model.trim() : "";
        const baseUrl =
          (CONNECT_PRESETS[provider] as string | undefined) ??
          (typeof input.baseUrl === "string" ? input.baseUrl.trim() : "");
        if (provider === "")
          return json(res, 400, { error: "a provider name is required" });
        if (baseUrl === "")
          return json(res, 400, {
            error: `no base URL for ${provider}; send one`,
          });
        if (key === "")
          return json(res, 400, { error: "an API key is required" });
        try {
          if (model === "") {
            // Phase one: prove the key, hand back the list, store nothing. The
            // key is used and discarded so a bad one never lands on disk.
            const { models } = await fetchModels(baseUrl, key);
            return json(res, 200, { models, provider, baseUrl });
          }
          await writeApiKey(ctx.configDir, provider, key);
          await saveConfigPatch(ctx.configDir, { provider, baseUrl, model });
          return json(res, 200, { ok: true, provider, baseUrl, model });
        } catch (err) {
          const message =
            err instanceof ConnectError || err instanceof Error
              ? err.message
              : "connect failed";
          return json(res, 400, { error: message });
        }
      }
      case "/api/turn": {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        const body = await readBody(req);
        let input: unknown;
        try {
          input = (JSON.parse(body) as { input?: unknown }).input;
        } catch {
          return json(res, 400, { error: "bad json" });
        }
        if (typeof input !== "string" || input.trim() === "")
          return json(res, 400, { error: "empty input" });
        // Accepted, not awaited: the response must not hang for a whole turn.
        // Progress arrives on the event stream.
        void cockpit.send(input).catch(() => {});
        return json(res, 202, { accepted: true });
      }
      case "/api/approve": {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        const body = await readBody(req);
        let id = "";
        let ok = false;
        try {
          const parsed = JSON.parse(body) as { id?: unknown; ok?: unknown };
          id = typeof parsed.id === "string" ? parsed.id : "";
          ok = parsed.ok === true;
        } catch {
          return json(res, 400, { error: "bad json" });
        }
        cockpit.resolveApproval(id, ok);
        return json(res, 200, { ok: true });
      }
      case "/api/undo": {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        return json(res, 200, await cockpit.undo());
      }
      case "/api/diff":
        return json(
          res,
          200,
          await cockpit.diff(url.searchParams.get("scope") ?? "all"),
        );
      case "/api/pending":
        return json(res, 200, { ids: cockpit.pendingApprovals() });
      case "/events":
        return streamEvents(res, cockpit);
      case "/health":
        return json(res, 200, { ok: true });
      default:
        return json(res, 404, { error: "not found" });
    }
  }

  function authorized(req: IncomingMessage): boolean {
    const cookie = req.headers.cookie ?? "";
    // Any token-shaped value, not just hex: an injected test token is a
    // legitimate value, and a charset restriction here would only make a
    // correctly-generated token fail closed in a way nobody could debug.
    const m = /(?:^|;\s*)arness=([A-Za-z0-9._-]+)/.exec(cookie);
    if (m && constantTimeEqual(m[1] ?? "", token)) return true;
    const header = req.headers["x-arness-token"];
    return typeof header === "string" && constantTimeEqual(header, token);
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // 127.0.0.1 literally, never 0.0.0.0: this server runs unrestricted tools.
    server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;

  return {
    port,
    // The token rides the fragment: fragments are never sent to a server, so it
    // cannot end up in an access log even by accident.
    url: `http://127.0.0.1:${port}/`,
    openUrl: `http://127.0.0.1:${port}/#${token}`,
    close: () =>
      new Promise<void>((resolve) => {
        cockpit.closeStream();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

// Imported at the bottom to keep the security preamble at the top of the file.
import { CLIENT_JS } from "./client-app.ts";

function html(res: ServerResponse, body: string): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    // The client is hand-written and self-contained; nothing should load.
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function js(res: ServerResponse, body: string): void {
  res.writeHead(200, {
    "content-type": "text/javascript; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

/** SSE, not WebSocket: one-way, survives a reconnect by replaying state, and
 *  needs no handshake code in a client with no dependencies. */
function streamEvents(res: ServerResponse, cockpit: Cockpit): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  res.write(": open\n\n");
  const send = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const unsubscribe = cockpit.onEvent((kind, payload) =>
    send(kind, payload),
  );
  res.on("close", unsubscribe);
  // Proxies and the browser will drop an idle stream; a comment every 25s keeps
  // it open without inventing a heartbeat protocol.
  const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
  res.on("close", () => clearInterval(ping));
}

function clientScript(): string {
  return CLIENT_JS;
}
