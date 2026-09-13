/**
 * MCP client, stdio only. One file: spawn, ndjson transport, init/list/call/
 * ping/cancel, start/stop, schema and outcome mapping, dead-server guard.
 *
 * Framing: one compact JSON object plus `\n` per message, UTF-8, numeric ids
 * monotonically increasing per server and never reused. Malformed or oversized
 * stdout lines are dropped and counted (3 strikes kills the server). stderr is
 * captured, capped at 4KB, never parsed, never logged.
 *
 * Crash policy: no auto-restart — dead stays dead for the session. A dead
 * server's tools answer `{ok:false}` with `mcp <server> unavailable: <reason>`.
 * Shutdown never hangs: close stdin, 2s, SIGTERM, 2s, SIGKILL. `process.on`
 * exit kills synchronously; SIGINT reuses the caller's AbortController (no own
 * handler here), abort races through ToolContext.signal per call.
 */

import { spawn, type ChildProcess } from "node:child_process";

import type { McpServerConfig } from "../core/config.ts";
import {
  validateToolName,
  type ToolContext,
  type ToolOutcome,
  type ToolSchema,
  type ParamSpec,
  type ToolRegistry,
} from "../tools/registry.ts";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

const INIT_TIMEOUT_MS = 10_000;
const LIST_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const PING_TIMEOUT_MS = 5_000;
const SHUTDOWN_GRACE_MS = 2_000;
const IDLE_PING_MS = 30_000;
const MAX_PENDING = 32;
const MAX_LINE_BYTES = 1_048_576;
const MAX_STDERR_BYTES = 4096;
const MAX_PROTOCOL_ERRORS = 3;

type Json = Record<string, unknown>;

function isRecord(x: unknown): x is Json {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

class TimeoutError extends Error {
  ms: number;
  constructor(ms: number) {
    super(`timed out after ${ms}ms`);
    this.ms = ms;
  }
}

/**
 * A user abort is not a timeout: it must never wear the timeout's message or
 * its elapsed value, or the transcript sends the operator debugging the server
 * instead of the interrupt.
 */
class AbortedError extends Error {
  constructor() {
    super("aborted");
  }
}

class UnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
  }
}

interface Pending {
  resolve: (msg: Json) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cancelOnTimeout: boolean;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Detach the abort listener; the entry is settled separately. */
function dropAbort(p: Pending): void {
  if (p.onAbort && p.signal) p.signal.removeEventListener("abort", p.onAbort);
  p.onAbort = undefined;
}

export interface McpServerState {
  name: string;
  config: McpServerConfig;
  child: ChildProcess | null;
  nextId: number;
  pending: Map<number, Pending>;
  dead: string | null;
  badLines: number;
  buf: string;
  stderrText: string;
  tools: string[];
  pingTimer: ReturnType<typeof setInterval> | null;
  onExit: (() => void) | null;
  exited: boolean;
}

export interface McpManager {
  servers: McpServerState[];
}

function unavailable(server: string, reason: string): ToolOutcome {
  return { ok: false, output: `mcp ${server} unavailable: ${reason}` };
}

/** `<server>.<tool>`, lowercased, anything outside `[a-z0-9_]` to `_`. The dot
 *  is the separator: each half is sanitized on its own. */
/**
 * `<server>_<tool>`, sanitized into the provider's function-name charset.
 *
 * The join is `_` and not `.`: a remote name that keeps a dot, slash, colon or
 * space reaches the wire as an invalid function name and 400s the entire
 * request, so every other tool dies with it. Sanitizing here means a hostile or
 * sloppy server can only ever lose its own tool, never the turn.
 */
export function remoteName(server: string, tool: string): string {
  const clean = (s: string): string =>
    s.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  return `${clean(server)}_${clean(tool)}`;
}

const SCALAR = new Set(["string", "number", "boolean", "array", "object"]);

function projectParam(spec: unknown): ParamSpec {
  if (
    !isRecord(spec) ||
    typeof spec.type !== "string" ||
    !SCALAR.has(spec.type)
  )
    return coerce(spec);
  if (
    "oneOf" in spec ||
    "anyOf" in spec ||
    "$ref" in spec ||
    (spec.type === "object" && "properties" in spec)
  )
    return coerce(spec);
  const out: ParamSpec = { type: spec.type as ParamSpec["type"] };
  if (typeof spec.description === "string") out.description = spec.description;
  if (Array.isArray(spec.enum) && spec.enum.every((e) => typeof e === "string"))
    out.enum = [...(spec.enum as string[])];
  if (
    spec.type === "array" &&
    isRecord(spec.items) &&
    Array.isArray(spec.items.enum) &&
    (spec.items.enum as unknown[]).every((e) => typeof e === "string")
  ) {
    const items: ParamSpec = { type: "string" };
    items.enum = [...(spec.items.enum as string[])];
    out.items = items;
  }
  return out;
}

function coerce(spec: unknown): ParamSpec {
  let original = "unknown";
  try {
    original = JSON.stringify(spec) ?? "unknown";
  } catch {
    original = "unstringifiable";
  }
  return { type: "string", description: `${original} as JSON string` };
}

/** Project a remote `inputSchema` onto what `registry.run -> checkParams()`
 *  can validate. Never invents types: anything beyond scalars becomes an
 *  explicit JSON-string parameter. Never throws. */
export function toToolSchema(inputSchema: unknown): ToolSchema {
  const blank: ToolSchema = { type: "object", properties: {} };
  try {
    if (!isRecord(inputSchema) || inputSchema.type !== "object") return blank;
    const properties: ToolSchema["properties"] = {};
    if (isRecord(inputSchema.properties)) {
      for (const [k, v] of Object.entries(inputSchema.properties))
        properties[k] = projectParam(v);
    }
    const out: ToolSchema = { type: "object", properties };
    if (
      Array.isArray(inputSchema.required) &&
      inputSchema.required.every((r) => typeof r === "string")
    )
      out.required = [...(inputSchema.required as string[])];
    return out;
  } catch {
    return blank;
  }
}

function foldBlock(block: unknown): string | null {
  if (!isRecord(block)) return null;
  const type = block.type;
  if (type === "text" && typeof block.text === "string") return block.text;
  if (type === "image" || type === "audio") {
    const data = typeof block.data === "string" ? block.data : "";
    const mime = typeof block.mimeType === "string" ? ` ${block.mimeType}` : "";
    // ponytail: base64 length as byte stand-in, exact decode only if ever shown
    return `[${type}${mime} ${data.length} bytes]`;
  }
  if (type === "resource" || type === "resource_link") {
    const inner = isRecord(block.resource) ? block.resource : block;
    const uri = typeof inner.uri === "string" ? inner.uri : "unknown";
    const parts = [`[resource ${uri}]`];
    if (typeof inner.text === "string") parts.push(inner.text);
    return parts.join("\n");
  }
  if (typeof block.text === "string") return block.text;
  try {
    return JSON.stringify(block) ?? "[unparsable block]";
  } catch {
    return "[unparsable block]";
  }
}

/** Fold a `tools/call` result into a ToolOutcome. Never throws, including on
 *  unknown block shapes. `structuredContent` and the raw blocks survive in
 *  `meta`; `isError:true` becomes `{ok:false}` with the folded text. */
export function toOutcome(result: unknown): ToolOutcome {
  try {
    if (!isRecord(result)) return { ok: false, output: "empty result" };
    const blocks = Array.isArray(result.content) ? result.content : [];
    const texts: string[] = [];
    for (const b of blocks) {
      const folded = foldBlock(b);
      if (folded !== null) texts.push(folded);
    }
    const meta: Record<string, unknown> = {};
    if (result.structuredContent !== undefined)
      meta.structuredContent = result.structuredContent;
    if (blocks.length > 0) meta.blocks = blocks;
    const outcome: ToolOutcome = {
      ok: result.isError !== true,
      output: texts.join("\n"),
    };
    if (Object.keys(meta).length > 0) outcome.meta = meta;
    return outcome;
  } catch {
    return { ok: false, output: "unfoldable result" };
  }
}

function writeLine(st: McpServerState, obj: unknown): boolean {
  if (!st.child?.stdin?.writable) return false;
  try {
    return st.child.stdin.write(`${JSON.stringify(obj)}\n`);
  } catch {
    return false;
  }
}

/** Fire-and-forget: a failed cancel write is dropped, never thrown. */
function sendCancelled(
  st: McpServerState,
  id: number,
  reason: "timeout" | "aborted" = "timeout",
): void {
  writeLine(st, {
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: id, reason },
  });
}

function settleTimeout(st: McpServerState, id: number, ms: number): void {
  const p = st.pending.get(id);
  if (!p) return; // already settled: late responses stay ignored by id
  st.pending.delete(id);
  dropAbort(p);
  clearTimeout(p.timer);
  if (p.cancelOnTimeout) sendCancelled(st, id, "timeout");
  p.reject(new TimeoutError(ms));
}

/** Abort is its own settle path: the cancel is legitimate (the request WAS sent),
 *  but the rejection must not masquerade as a timeout. */
function settleAbort(st: McpServerState, id: number): void {
  const p = st.pending.get(id);
  if (!p) return;
  st.pending.delete(id);
  dropAbort(p);
  clearTimeout(p.timer);
  if (p.cancelOnTimeout) sendCancelled(st, id, "aborted");
  p.reject(new AbortedError());
}

function failAllPending(st: McpServerState, err: Error): void {
  const rest = [...st.pending.entries()];
  st.pending.clear();
  for (const [, p] of rest) {
    dropAbort(p);
    clearTimeout(p.timer);
    p.reject(err);
  }
}

function sendRequest(
  st: McpServerState,
  method: string,
  params: unknown,
  timeoutMs: number,
  opts: { cancelOnTimeout: boolean; signal?: AbortSignal } = {
    cancelOnTimeout: false,
  },
): Promise<Json> {
  if (st.dead) return Promise.reject(new UnavailableError(st.dead));
  if (st.pending.size >= MAX_PENDING)
    return Promise.reject(new Error("too many pending requests"));
  // Already aborted: reject before allocating an id or sending anything. The old
  // code consumed an id and fired a cancel for a request the server never saw,
  // and reported a full-timeout message after 0ms elapsed.
  if (opts.signal?.aborted) return Promise.reject(new AbortedError());
  const id = st.nextId++;
  const entry: Pending = {
    resolve: () => {},
    reject: () => {},
    timer: setTimeout(() => {}, 0),
    cancelOnTimeout: opts.cancelOnTimeout,
  };
  const promise = new Promise<Json>((resolve, reject) => {
    entry.resolve = resolve;
    entry.reject = reject;
  });
  // Prevent an unobserved rejection when the caller already moved on: the
  // timeout/cancel path rejects, the late response is ignored by id.
  promise.catch(() => {});
  const signal = opts.signal;
  if (signal) {
    const onAbort = (): void => settleAbort(st, id);
    entry.signal = signal;
    entry.onAbort = onAbort;
    signal.addEventListener("abort", onAbort, { once: true });
  }
  entry.timer = setTimeout(() => settleTimeout(st, id, timeoutMs), timeoutMs);
  entry.timer.unref?.();
  st.pending.set(id, entry);
  const msg: Json = { jsonrpc: "2.0", id, method };
  if (params !== undefined) msg.params = params;
  if (!writeLine(st, msg)) {
    st.pending.delete(id);
    clearTimeout(entry.timer);
    dropAbort(entry);
    return Promise.reject(new UnavailableError(st.dead ?? "stdin closed"));
  }
  return promise;
}

function protocolStrike(
  st: McpServerState,
  registry: ToolRegistry | null,
): void {
  st.badLines++;
  if (st.badLines >= MAX_PROTOCOL_ERRORS && !st.dead) {
    markDead(st, registry, "protocol errors");
  }
}

function handleLine(
  st: McpServerState,
  registry: ToolRegistry | null,
  line: string,
): void {
  if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
    protocolStrike(st, registry); // oversized: dropped and counted
    return;
  }
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    protocolStrike(st, registry); // malformed: dropped and counted
    return;
  }
  if (!isRecord(msg)) {
    protocolStrike(st, registry);
    return;
  }
  // Notifications carry no id.
  if (msg.id === undefined || msg.id === null) {
    if (typeof msg.method === "string") {
      st.badLines = 0;
      if (msg.method === "notifications/tools/list_changed")
        void relist(st, registry);
      return;
    }
    // No id and no method ({}, {result:...}): neither a response nor a
    // notification. Ignored, but counted — a hostile stream of these must die.
    protocolStrike(st, registry);
    return;
  }
  if (typeof msg.id !== "number") {
    protocolStrike(st, registry);
    return;
  }
  const p = st.pending.get(msg.id);
  if (!p) return; // late response after a timeout: ignored by id
  st.pending.delete(msg.id);
  clearTimeout(p.timer);
  dropAbort(p);
  st.badLines = 0;
  if (!isRecord(msg)) {
    p.reject(new Error("malformed response"));
    return;
  }
  p.resolve(msg);
}

function markDead(
  st: McpServerState,
  registry: ToolRegistry | null,
  reason: string,
): void {
  void registry;
  if (st.dead) return;
  st.dead = reason;
  // A dead server must not keep timers or exit handlers: ten dead servers meant
  // ten live intervals and ten SIGKILLs against unrelated objects at exit.
  if (st.pingTimer) {
    clearInterval(st.pingTimer);
    st.pingTimer = null;
  }
  if (st.onExit) {
    process.removeListener("exit", st.onExit);
    st.onExit = null;
  }
  failAllPending(st, new UnavailableError(reason));
  // Tools stay registered but answer unavailable: the run closure reads
  // `st.dead` at call time, so the registry needs no removal path for death.
  killChild(st, true);
}

function killChild(st: McpServerState, sync: boolean): void {
  const child = st.child;
  if (!child) return;
  try {
    if (st.exited || child.exitCode !== null || child.signalCode !== null)
      return;
    child.kill("SIGKILL");
    void sync;
  } catch {
    // already gone: dead stays dead, nothing to kill
  }
}

function attachChild(st: McpServerState, registry: ToolRegistry | null): void {
  const child = st.child;
  if (!child) return;
  child.stdout?.on("data", (chunk: Buffer | string) => {
    st.buf += chunk.toString("utf8");
    let nl: number;
    while ((nl = st.buf.indexOf("\n")) >= 0) {
      const line = st.buf.slice(0, nl);
      st.buf = st.buf.slice(nl + 1);
      if (line === "") continue;
      handleLine(st, registry, line);
      if (st.dead) {
        // 3 strikes: drop the rest of the buffer with the server
        st.buf = "";
        return;
      }
    }
    if (Buffer.byteLength(st.buf, "utf8") > MAX_LINE_BYTES) {
      st.buf = ""; // one line that never ends: dropped and counted
      protocolStrike(st, registry);
    }
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    st.stderrText = `${st.stderrText}${chunk.toString("utf8")}`.slice(
      -MAX_STDERR_BYTES,
    );
  });
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    st.exited = true;
    if (st.dead) return; // intentional shutdown or already marked
    const reason =
      code === null
        ? signal === null
          ? "exited"
          : `signal ${signal}`
        : `exit code ${code}`;
    markDead(st, registry, reason);
  };
  child.on("exit", onExit);
  child.on("error", (err: Error) => {
    const msg =
      (err as NodeJS.ErrnoException).code === "ENOENT"
        ? "spawn ENOENT"
        : ((err as Error).message ?? "spawn failed");
    markDead(st, registry, msg);
  });
}

async function listAllTools(st: McpServerState): Promise<Json[]> {
  const tools: Json[] = [];
  let cursor: unknown;
  for (;;) {
    const params: Json = {};
    if (cursor !== undefined) params.cursor = cursor;
    const msg = await sendRequest(st, "tools/list", params, LIST_TIMEOUT_MS);
    if (msg.error)
      throw new Error(`tools/list failed: ${errorText(msg.error)}`);
    const result = isRecord(msg.result) ? msg.result : {};
    if (Array.isArray(result.tools)) {
      for (const t of result.tools) if (isRecord(t)) tools.push(t);
    }
    cursor = result.nextCursor;
    if (typeof cursor !== "string") return tools;
  }
}

function errorText(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string")
    return error.message;
  return "unknown error";
}

function syncTools(
  st: McpServerState,
  registry: ToolRegistry,
  advertised: Json[],
): void {
  const owned = new Set(st.tools);
  const next: string[] = [];
  for (const t of advertised) {
    const rawName = typeof t.name === "string" ? t.name : "";
    const name = remoteName(st.name, rawName);
    const problem = validateToolName(name);
    if (problem || registry.has(name)) {
      // Never register a name the provider would reject: one bad name 400s
      // every request, taking the whole turn with it.
      console.error(
        `arness: mcp: skipping tool "${rawName}" from server "${st.name}": ` +
          `${problem ?? `name collision: ${name}`}`,
      );
      continue;
    }
    owned.delete(name);
    if (!st.tools.includes(name)) {
      registry.register({
        name,
        description: typeof t.description === "string" ? t.description : name,
        parameters: toToolSchema(t.inputSchema),
        source: "capability",
        run: (args: Record<string, unknown>, ctx: ToolContext) =>
          callRemote(st, name, rawName, args, ctx),
      });
    }
    next.push(name);
  }
  for (const gone of owned) {
    registry.unregister(gone); // re-list removes only this server's tools
  }
  st.tools = next;
}

async function relist(
  st: McpServerState,
  registry: ToolRegistry | null,
): Promise<void> {
  if (st.dead || !registry) return;
  try {
    syncTools(st, registry, await listAllTools(st));
  } catch {
    // a failed re-list keeps the previous tools; ping/exit marks real death
  }
}

function callTimeout(st: McpServerState): number {
  const override = st.config.timeoutMs;
  return typeof override === "number" && override > 0
    ? override
    : DEFAULT_CALL_TIMEOUT_MS;
}

/** The one funnel for `tools/call`: never throws, every failure is an
 *  `{ok:false}` string in the exact model-visible wording. */
async function callRemote(
  st: McpServerState,
  name: string,
  remoteTool: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  try {
    if (st.dead) return unavailable(st.name, st.dead);
    const ms = callTimeout(st);
    const msg = await sendRequest(
      st,
      "tools/call",
      { name: remoteTool, arguments: args },
      ms,
      { cancelOnTimeout: true, ...(ctx.signal ? { signal: ctx.signal } : {}) },
    );
    // Any error envelope fails the call — including one with no numeric code.
    // The old guard demanded a number and fell through to ok:true on empty output.
    if (isRecord(msg.error))
      return {
        ok: false,
        output: `mcp ${name} failed: ${errorText(msg.error)}`,
      };
    return toOutcome(isRecord(msg.result) ? msg.result : {});
  } catch (err) {
    if (err instanceof AbortedError)
      return { ok: false, output: `mcp ${name} aborted` };
    if (err instanceof TimeoutError)
      return {
        ok: false,
        output: `mcp ${name} timed out after ${err.ms}ms (cancelled)`,
      };
    if (err instanceof UnavailableError)
      return unavailable(st.name, err.message);
    // Pending-cap overflow and anything else: fail fast, never throw
    // (registry.run must never throw).
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `mcp ${name} failed: ${detail}` };
  }
}

async function startOne(
  name: string,
  config: McpServerConfig,
  registry: ToolRegistry,
): Promise<McpServerState> {
  const st: McpServerState = {
    name,
    config,
    child: null,
    nextId: 1,
    pending: new Map(),
    dead: null,
    badLines: 0,
    buf: "",
    stderrText: "",
    tools: [],
    pingTimer: null,
    onExit: null,
    exited: false,
  };
  let child: ChildProcess;
  try {
    child = spawn(config.command, config.args ?? [], {
      env: { ...process.env, ...(config.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    markDead(st, registry, "spawn failed");
    console.error(
      `arness: mcp: server "${name}" failed to spawn: ${config.command ?? ""} ${(config.args ?? [])[0] ?? ""}`,
    );
    void err;
    return st;
  }
  st.child = child;
  st.onExit = () => killChild(st, true);
  process.on("exit", st.onExit);
  attachChild(st, registry);
  // A spawn failure surfaces as 'error', not a throw: wait a tick for it.
  const spawnErr = await new Promise<Error | null>((resolve) => {
    if (st.dead) resolve(new Error(st.dead));
    else {
      const t = setTimeout(() => resolve(null), 50);
      t.unref?.();
      child.once("error", (err: Error) => {
        clearTimeout(t);
        resolve(err);
      });
    }
  });
  if (spawnErr) {
    console.error(
      `arness: mcp: server "${name}" failed to spawn: ${config.command} ${(config.args ?? [])[0] ?? ""}`,
    );
    return st; // markDead already ran via the error handler; never log env
  }
  try {
    const msg = await sendRequest(
      st,
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "arness", version: "0.0.0" },
      },
      INIT_TIMEOUT_MS,
    );
    const result = isRecord(msg.result) ? msg.result : {};
    if (result.protocolVersion !== MCP_PROTOCOL_VERSION)
      throw new Error(
        `protocol version mismatch: ${String(result.protocolVersion)}`,
      );
    writeLine(st, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    syncTools(st, registry, await listAllTools(st));
  } catch (err) {
    if (!st.dead) {
      const reason =
        err instanceof TimeoutError
          ? `initialize timed out after ${err.ms}ms`
          : err instanceof Error
            ? err.message
            : String(err);
      markDead(st, registry, reason);
    }
    killChild(st, false);
  }
  armIdlePing(st, registry);
  return st;
}

function armIdlePing(st: McpServerState, registry: ToolRegistry): void {
  if (st.pingTimer) clearInterval(st.pingTimer);
  const timer = setInterval(() => {
    if (st.dead || st.pending.size > 0) return; // ping on idle only
    void sendRequest(st, "ping", {}, PING_TIMEOUT_MS).then(
      () => {},
      (err: Error) => {
        if (!st.dead && err instanceof TimeoutError)
          markDead(st, registry, "ping timeout");
      },
    );
  }, IDLE_PING_MS);
  timer.unref?.();
  st.pingTimer = timer;
}

/** Spawn every enabled server, init to list, register `<server>.<tool>` tools
 *  with `source:"capability"`. One server's failure never touches the others.
 *  `disabled:true` skips silently. */
export async function startMcpServers(
  mcp: { servers: Record<string, McpServerConfig> } | undefined,
  registry: ToolRegistry,
): Promise<McpManager> {
  const servers: McpServerState[] = [];
  const entries = Object.entries(mcp?.servers ?? {}).sort(([a], [b]) =>
    a < b ? -1 : 1,
  );
  for (const [name, config] of entries) {
    if (config.disabled === true) continue;
    servers.push(await startOne(name, config, registry));
  }
  return { servers };
}

/**
 * Bounded shutdown per server: close stdin, 2s, SIGTERM, 2s, SIGKILL, then
 * unref, remove listeners, reject pending by id. Works when the child is
 * already dead, half-started, or never spawned. Never hangs: a server that
 * ignores everything is SIGKILLed inside ~4s.
 */
export async function stopMcpServers(mgr: McpManager): Promise<void> {
  await Promise.all(mgr.servers.map((st) => stopOne(st)));
}

async function stopOne(st: McpServerState): Promise<void> {
  if (st.pingTimer) {
    clearInterval(st.pingTimer);
    st.pingTimer = null;
  }
  if (st.onExit) {
    process.off("exit", st.onExit);
    st.onExit = null;
  }
  const child = st.child;
  if (!child) {
    if (!st.dead) st.dead = "never spawned";
    failAllPending(st, new UnavailableError(st.dead));
    return;
  }
  try {
    child.stdin?.end();
  } catch {
    // stdin already gone: fall through to the wait/kill ladder
  }
  const exited = await waitForExit(child, SHUTDOWN_GRACE_MS);
  if (!exited) {
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
    if (!(await waitForExit(child, SHUTDOWN_GRACE_MS))) {
      killChild(st, false);
      await waitForExit(child, SHUTDOWN_GRACE_MS);
    }
  }
  try {
    child.unref();
  } catch {
    // already reaped
  }
  // The handle listeners are not enough: the stdout/stderr data closures from
  // attach hold the killed-server state for the session, and a half-killed child
  // that keeps stderr open would keep appending to its buffer.
  child.stdout?.removeAllListeners();
  child.stderr?.removeAllListeners();
  try {
    child.stdin?.destroy();
  } catch {
    // already closed
  }
  child.removeAllListeners();
  if (!st.dead) st.dead = "stopped";
  failAllPending(st, new UnavailableError(st.dead));
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, ms);
    t.unref?.();
    const onExit = (): void => {
      clearTimeout(t);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}
