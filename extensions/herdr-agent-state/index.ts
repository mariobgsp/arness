/**
 * herdr-agent-state — session presence over socket IPC.
 *
 * No tools, no commands. Sends JSON-RPC session start/end notices to a local
 * socket listener. Env reads and node:net stay as-is. There is no generic
 * cross-extension bus in v1, so the custom event the old design carried is
 * dropped: session brackets are the lifecycle now.
 */

import { connect } from "node:net";

import type { ArnessHost } from "../../src/ext/types.ts";

const SOCK_ENV = "ARNESS_AGENT_STATE_SOCK";

function notify(
  host: ArnessHost,
  sockPath: string,
  method: string,
  params: Record<string, unknown>,
): void {
  let sock;
  try {
    sock = connect(sockPath);
  } catch (err) {
    host.log(
      `agent-state: connect failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }
  sock.on("error", (err: Error) => {
    host.log(`agent-state: socket error: ${err.message}`);
  });
  sock.setTimeout(1000, () => sock.destroy());
  sock.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`, () =>
    sock.end(),
  );
}

export default function setup(host: ArnessHost): void {
  const fromEnv = process.env[SOCK_ENV] ?? "";
  // Config namespace matches the extension directory name: the owner-scoped
  // reader only serves `<owner>.*`, so this key must live under it.
  const fromConfig = host.config.get("herdr-agent-state.sock");
  const sockPath =
    fromEnv === ""
      ? typeof fromConfig === "string"
        ? fromConfig
        : ""
      : fromEnv;
  host.on("session_start", (p) => {
    if (sockPath === "") return;
    notify(host, sockPath, "session_start", {
      sessionId: String(p.sessionId ?? ""),
      cwd: String(p.cwd ?? ""),
    });
  });
  host.on("session_end", (p) => {
    if (sockPath === "") return;
    notify(host, sockPath, "session_end", {
      sessionId: String(p.sessionId ?? ""),
      reason: String(p.reason ?? ""),
    });
  });
}
