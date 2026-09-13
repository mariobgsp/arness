#!/usr/bin/env node
/**
 * lsp-fake-server — stdio fixture for the arness LSP client tests.
 *
 * Speaks Content-Length framed JSON-RPC on stdin/stdout (the LSP framing).
 * Methods: initialize, initialized, didOpen, didChange, definition, hover,
 * publishDiagnostics (server -> client), shutdown, exit. No network, no binary.
 *
 * Modes (argv):
 *   --hang            never reply to any request (timeout path)
 *   --crash           exit(1) on the first definition request (mid-call crash)
 *   --no-definition   initialize omits definitionProvider (provider-gate path)
 *   --stale-diag      on didOpen publish version 10 then version 2 (stale drop)
 *   --bad-header      emit a headerless line plus a bad-JSON frame, then reply
 *
 * Conventions for position-dependent results (0-based on the wire):
 *   definition/hover with line 9999 -> null (no-result path)
 *   definition with line 8888        -> a single LocationLink (link shape)
 *
 * Env:
 *   LSP_FAKE_LOG   append one inbound `method` per line (lifecycle order);
 *                  didOpen/didChange lines carry the document version.
 */

import { appendFileSync } from "node:fs";
import { argv, env, exit, stdin, stdout } from "node:process";

const flags = new Set(argv.slice(2));
const logPath = env.LSP_FAKE_LOG;
const delayMs = Number(env.LSP_FAKE_DELAY_MS ?? 0) || 0;

function log(line) {
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${line}\n`);
  } catch {
    // logging must never break the fixture
  }
}

function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  stdout.write(
    Buffer.concat([
      Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
      body,
    ]),
  );
}

function publish(uri, version, message) {
  send({
    jsonrpc: "2.0",
    method: "textDocument/publishDiagnostics",
    params: {
      uri,
      version,
      diagnostics: [
        {
          range: {
            start: { line: 1, character: 4 },
            end: { line: 1, character: 9 },
          },
          severity: 1,
          message,
          source: "fake",
          code: "E1",
          relatedInformation: [
            {
              location: {
                uri,
                range: {
                  start: { line: 0, character: 0 },
                  end: { line: 0, character: 1 },
                },
              },
              message: "defined here",
            },
          ],
        },
      ],
    },
  });
}

let buf = Buffer.alloc(0);
stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  pump();
});

function pump() {
  for (;;) {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep < 0) return;
    const head = buf.subarray(0, sep).toString("ascii");
    const m = head.match(/content-length:\s*(\d+)/i);
    if (!m) {
      buf = buf.subarray(sep + 4); // headerless garbage: skip, like the client
      continue;
    }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) return; // partial body: wait, not parse
    const body = buf.subarray(sep + 4, sep + 4 + len).toString("utf8");
    buf = buf.subarray(sep + 4 + len);
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      continue; // malformed in: dropped silently like the client does
    }
    handle(msg);
  }
}

function handle(msg) {
  if (typeof msg?.method === "string") {
    if (
      (msg.method === "textDocument/didOpen" ||
        msg.method === "textDocument/didChange") &&
      typeof msg.params?.textDocument?.version === "number"
    )
      log(`${msg.method}:${msg.params.textDocument.version}`);
    else log(msg.method);
  }
  if (msg.method === "initialized" || msg.method === "exit") {
    if (msg.method === "exit") exit(0);
    return; // notifications: no reply
  }
  // Document sync notifications carry no id: they must be handled BEFORE
  // the id check below, which is only for requests.
  if (
    msg.method === "textDocument/didOpen" ||
    msg.method === "textDocument/didChange"
  ) {
    const uri = msg.params?.textDocument?.uri;
    const version = msg.params?.textDocument?.version;
    if (typeof uri === "string") {
      if (flags.has("--stale-diag") && msg.method === "textDocument/didOpen") {
        publish(uri, 10, "new diag");
        publish(uri, 2, "old diag"); // stale: the client must keep "new diag"
      } else if (typeof version === "number") {
        publish(uri, version, `diag at v${version}`);
      }
    }
    return; // notifications: no reply
  }
  if (msg.id === undefined || msg.id === null) return;
  const id = msg.id;
  if (msg.method === "initialize") {
    if (flags.has("--hang")) return; // never reply: init-timeout path
    if (flags.has("--bad-header")) {
      // one headerless frame plus one bad-JSON frame before the real reply;
      // the client must count and drop both, then still parse the reply.
      stdout.write("this frame has no Content-Length header\r\n\r\n");
      const bad = Buffer.from("{not json", "utf8");
      stdout.write(
        Buffer.concat([
          Buffer.from(`Content-Length: ${bad.length}\r\n\r\n`, "ascii"),
          bad,
        ]),
      );
    }
    const capabilities = { textDocumentSync: 1, hoverProvider: true };
    if (!flags.has("--no-definition")) capabilities.definitionProvider = true;
    log(`initialize-params:${JSON.stringify(msg.params ?? {})}`);
    send({
      jsonrpc: "2.0",
      id,
      result: { capabilities, serverInfo: { name: "fake", version: "0.0.0" } },
    });
    return;
  }
  if (msg.method === "textDocument/definition") {
    if (flags.has("--hang")) return;
    if (flags.has("--crash")) exit(1); // die mid-call, no reply
    const line = msg.params?.position?.line;
    const character = msg.params?.position?.character;
    log(`textDocument/definition-wire:${line}:${character}`);
    // Optional delay (LSP_FAKE_DELAY_MS): the reply lands after the caller
    // gave up, proving late responses are ignored by id.
    const reply = (obj) => {
      if (delayMs > 0) setTimeout(() => send(obj), delayMs).unref?.();
      else send(obj);
    };
    if (line === 9999) {
      reply({ jsonrpc: "2.0", id, result: null });
      return;
    }
    const uri = msg.params?.textDocument?.uri ?? "file:///unknown";
    if (line === 8888) {
      reply({
        jsonrpc: "2.0",
        id,
        result: [
          {
            targetUri: uri,
            targetRange: {
              start: { line: 5, character: 6 },
              end: { line: 5, character: 10 },
            },
            targetSelectionRange: {
              start: { line: 5, character: 7 },
              end: { line: 5, character: 9 },
            },
          },
        ],
      });
      return;
    }
    reply({
      jsonrpc: "2.0",
      id,
      result: [
        {
          uri,
          range: {
            start: { line: 5, character: 6 },
            end: { line: 5, character: 10 },
          },
        },
      ],
    });
    return;
  }
  if (msg.method === "textDocument/hover") {
    if (flags.has("--hang")) return;
    if (msg.params?.position?.line === 9999) {
      send({ jsonrpc: "2.0", id, result: null });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        contents: { kind: "markdown", value: "**fake** hover" },
        range: {
          start: { line: 1, character: 4 },
          end: { line: 1, character: 9 },
        },
      },
    });
    return;
  }
  if (msg.method === "shutdown") {
    if (flags.has("--hang")) return;
    send({ jsonrpc: "2.0", id, result: null });
    return;
  }
  send({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `unknown method: ${msg.method}` },
  });
}
