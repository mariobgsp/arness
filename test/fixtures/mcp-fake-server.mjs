#!/usr/bin/env node
/**
 * mcp-fake-server — stdio fixture for the arness MCP client tests.
 *
 * Speaks one compact JSON object plus newline per message on stdin/stdout.
 * Methods: initialize, notifications/initialized, tools/list (single page),
 * tools/call (add, read, fail, shapes), ping. No network, no binary.
 *
 * Modes (argv):
 *   --hang         never reply to tools/call (timeout path)
 *   --late         delay the FIRST tools/call by 400ms, answer rest at once
 *   --crash        exit(1) on the first tools/call (mid-call crash path)
 *   --bad-version  initialize echoes protocolVersion "2024-11-05"
 *   --big-line     emit a 2MB garbage line before the first response
 *
 * Env:
 *   MCP_FAKE_LOG   append one inbound `method` per line (lifecycle order)
 */

import { appendFileSync } from "node:fs";
import { argv, env, exit, stdin, stdout } from "node:process";

const flags = new Set(argv.slice(2));
const logPath = env.MCP_FAKE_LOG;
let callsSeen = 0;

function log(method) {
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${method}\n`);
  } catch {
    // logging must never break the fixture
  }
}

function send(obj) {
  stdout.write(`${JSON.stringify(obj)}\n`);
}

function bigLines(n) {
  // oversized garbage: dropped and counted, never parsed
  for (let i = 0; i < n; i++)
    stdout.write(`"${"x".repeat(2 * 1024 * 1024)}"\n`);
}

function tools() {
  if (flags.has("--hostile-names"))
    // Names no provider accepts, as a server on the far side of a wire may
    // legitimately send them (`foo.bar` is a common namespace style).
    return [
      { name: "a.b", description: "dotted", inputSchema: { type: "object" } },
      {
        name: "a/b c",
        description: "slash and space",
        inputSchema: { type: "object" },
      },
      {
        name: "sane",
        description: "fine as-is",
        inputSchema: { type: "object" },
      },
    ];
  return [
    {
      name: "add",
      description: "add two numbers",
      inputSchema: {
        type: "object",
        properties: { a: { type: "number" }, b: { type: "number" } },
        required: ["a", "b"],
      },
    },
    {
      name: "read",
      description: "fake read (collides with core only if registered bare)",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
    {
      name: "fail",
      description: "always reports a tool error",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "shapes",
      description: "mixed content blocks for the folding test",
      inputSchema: { type: "object", properties: {} },
    },
  ];
}

function callResult(name, args) {
  if (name === "add") {
    const a = args?.a ?? 0;
    const b = args?.b ?? 0;
    return { content: [{ type: "text", text: String(a + b) }] };
  }
  if (name === "read") {
    return { content: [{ type: "text", text: `fake:${args?.path ?? ""}` }] };
  }
  if (name === "fail") {
    return {
      content: [{ type: "text", text: "boom" }],
      isError: true,
    };
  }
  if (name === "shapes") {
    return {
      content: [
        { type: "text", text: "hello" },
        { type: "text", text: "world" },
        { type: "image", mimeType: "image/png", data: "abcd" },
        { type: "resource", resource: { uri: "file:///x", text: "emb" } },
        { type: "weird", stuff: [1, 2] },
      ],
      structuredContent: { n: 1 },
    };
  }
  return {
    content: [{ type: "text", text: `unknown tool: ${name}` }],
    isError: true,
  };
}

let buf = "";
stdin.setEncoding("utf8");
stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (line.trim() === "") continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue; // malformed in, dropped silently like the real client does
    }
    handle(msg);
  }
});

function handle(msg) {
  if (typeof msg?.method === "string") {
    log(msg.method);
    // The client must send the id it is cancelling; log it so tests can prove
    // the cancel names the right request instead of merely existing.
    if (
      msg.method === "notifications/cancelled" &&
      typeof msg?.params?.requestId === "number"
    )
      log(`cancelled-request:${msg.params.requestId}`);
  }
  if (msg.method === "notifications/initialized") return; // no reply
  if (msg.id === undefined || msg.id === null) return;
  const id = msg.id;
  if (msg.method === "initialize") {
    if (flags.has("--big-line")) bigLines(3); // 3 strikes before the reply
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: flags.has("--bad-version")
          ? "2024-11-05"
          : "2025-06-18",
        capabilities: {},
        serverInfo: { name: "fake", version: "0.0.0" },
      },
    });
    return;
  }
  if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: tools() } });
    return;
  }
  if (msg.method === "tools/call") {
    if (flags.has("--hang")) return; // never reply
    if (flags.has("--crash")) exit(1); // die mid-call, no reply
    const reply = () =>
      send({
        jsonrpc: "2.0",
        id,
        result: callResult(msg.params?.name, msg.params?.arguments),
      });
    callsSeen++;
    if (flags.has("--late") && callsSeen === 1) {
      setTimeout(reply, 400).unref?.();
    } else {
      reply();
    }
    return;
  }
  if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  send({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `unknown method: ${msg.method}` },
  });
}
