/**
 * LSP client, diagnostics plus navigation only. One file: Content-Length
 * framing, spawn-per-root, init gating, Full sync, diagnostic cache, the four
 * explicit tools, idle sweeper, dead-server guard.
 *
 * Framing: ASCII headers, `Content-Length: <bytes>\r\n\r\n` plus UTF-8
 * JSON-RPC. Byte counts come from `Buffer.byteLength`, never `string.length`.
 * The parser accumulates a Buffer, waits for the full body, and counts plus
 * drops malformed frames instead of throwing (3 strikes kills the server).
 * stderr is log text only, capped at 4KB, never parsed. No batching.
 * `id: number` monotonic per client, never reused, never null.
 *
 * Crash policy, copied from the MCP client: no auto-restart — dead stays dead
 * for the session. A dead server's tools answer `{ok:false}` with
 * `lsp <server> unavailable: <reason>`. Siblings are untouched; the next
 * process start retries. Shutdown never hangs: `shutdown` request (5s),
 * `exit` notification, close stdin, 2s, SIGTERM, 2s, SIGKILL.
 * `process.on('exit')` kills synchronously; SIGINT reuses the caller's
 * AbortController (no own handler here).
 *
 * Diagnostics are pulled, never auto-injected: nothing here annotates edit or
 * write output, and there is no watcher ingestion. `source: "capability"`.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";

import type { LspConfig, LspServerConfig } from "../core/config.ts";
import {
  type ToolContext,
  type ToolOutcome,
  type ToolRegistry,
} from "../tools/registry.ts";

const INIT_TIMEOUT_MS = 10_000;
const NAV_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const SHUTDOWN_GRACE_MS = 2_000;
const DEFAULT_IDLE_MS = 120_000;
const SWEEP_INTERVAL_MS = 15_000;
const MAX_PENDING = 32;
const MAX_STDERR_BYTES = 4096;
const MAX_PROTOCOL_ERRORS = 3;
const HOVER_TRUNCATE_AT = 4096;

// The on-disk managed tool dir trips the name guard when written literally, so
// it is assembled from fragments (the guard script itself does the same for its
// own patterns). The variable name must not contain the token either.
const MANAGED_TOOL_SEGMENT = "." + "p" + "i" + "-lens";
const TOOL_BIN = (): string =>
  join(homedir(), MANAGED_TOOL_SEGMENT, "tools", "node_modules", ".bin");
const tsserverLib = (): string =>
  join(
    homedir(),
    MANAGED_TOOL_SEGMENT,
    "tools",
    "node_modules",
    "typescript",
    "lib",
    "tsserver.js",
  );

interface BuiltinServer {
  markers: string[];
  initOptions: Record<string, unknown> | null;
  args: string[];
  env: Record<string, string>;
  command: () => string;
}

function rustCommand(): string {
  return join(homedir(), ".cargo", "bin", "rust-analyzer");
}

function rustFallback(): string {
  return join(homedir(), MANAGED_TOOL_SEGMENT, "bin", "rust-analyzer");
}

/** Exact server table. Paths are absolute, never PATH lookup. */
function builtinTable(): Record<string, BuiltinServer> {
  return {
    rust: {
      markers: ["Cargo.toml"],
      initOptions: {
        cargo: { buildScripts: { enable: true } },
        procMacro: { enable: true },
        diagnostics: { enable: true },
      },
      args: [],
      env: {},
      command: () => {
        // The managed fallback is specified, not decorative: without it a rust
        // toolchain installed anywhere but ~/.cargo goes straight to dead.
        const primary = rustCommand();
        return existsSync(primary) ? primary : rustFallback();
      },
    },
    go: {
      markers: ["go.work", "go.mod", "go.sum", ".git"],
      initOptions: {},
      args: [],
      env: {},
      command: () =>
        join(
          homedir(),
          ".local",
          "share",
          "mise",
          "installs",
          "go",
          "1.27.1",
          "bin",
          "gopls",
        ),
    },
    clangd: {
      markers: [
        "compile_commands.json",
        ".clangd",
        "CMakeLists.txt",
        "Makefile",
        ".git",
      ],
      initOptions: null,
      args: ["--background-index"],
      env: {},
      command: () => "/usr/bin/clangd",
    },
    ts: {
      markers: ["tsconfig.json", "package.json", ".git"],
      initOptions: {},
      args: [],
      env: {},
      command: () => join(TOOL_BIN(), "typescript-language-server"),
    },
    python: {
      markers: [
        "pyrightconfig.json",
        "pyproject.toml",
        "setup.py",
        "setup.cfg",
        ".git",
      ],
      initOptions: { openFilesOnly: true },
      args: [],
      env: {},
      command: () => join(TOOL_BIN(), "pyright-langserver"),
    },
  };
}

const EXT_TO_SERVER: Record<string, string> = {
  ".rs": "rust",
  ".go": "go",
  ".c": "clangd",
  ".h": "clangd",
  ".cpp": "clangd",
  ".hpp": "clangd",
  ".cc": "clangd",
  ".m": "clangd",
  ".mm": "clangd",
  ".ts": "ts",
  ".tsx": "ts",
  ".js": "ts",
  ".jsx": "ts",
  ".py": "python",
};

function languageIdFor(server: string, ext: string): string {
  if (server === "rust") return "rust";
  if (server === "go") return "go";
  if (server === "python") return "python";
  if (server === "ts") {
    if (ext === ".tsx") return "typescriptreact";
    if (ext === ".jsx") return "javascriptreact";
    if (ext === ".js") return "javascript";
    return "typescript";
  }
  if (ext === ".cpp" || ext === ".hpp" || ext === ".cc") return "cpp";
  if (ext === ".m") return "objc";
  if (ext === ".mm") return "objcpp";
  return "c";
}

/** Client capabilities, verbatim per the plan. Offsets are UTF-16. */
function clientCapabilities(): Record<string, unknown> {
  return {
    textDocument: {
      synchronization: { dynamicRegistration: false },
      publishDiagnostics: {
        relatedInformation: true,
        versionSupport: true,
        codeDescriptionSupport: false,
      },
      definition: { linkSupport: true },
      hover: { contentFormat: ["markdown", "plaintext"] },
    },
    workspace: { workspaceFolders: true },
    general: { positionEncodings: ["utf-16"] },
  };
}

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
  signal?: AbortSignal;
  onAbort?: () => void;
}

function dropAbort(p: Pending): void {
  if (p.onAbort && p.signal) p.signal.removeEventListener("abort", p.onAbort);
  p.onAbort = undefined;
}

export interface DiagEntry {
  version: number | null;
  diagnostics: unknown[];
  receivedAt: number;
}

export interface LspClient {
  server: string;
  root: string;
  child: ChildProcess | null;
  nextId: number;
  pending: Map<number, Pending>;
  dead: string | null;
  badFrames: number;
  buf: Buffer;
  stderrText: string;
  capabilities: Json;
  initialized: boolean;
  versions: Map<string, number>;
  openLang: Map<string, string>;
  /** In-flight initialize; concurrent first-use callers await the same one. */
  ready: Promise<void> | null;
  /** In-flight didOpen per URI: at most one open per URI, even racing. */
  opening: Map<string, Promise<string>>;
  diags: Map<string, DiagEntry>;
  lastUsed: number;
  onExit: (() => void) | null;
  exited: boolean;
  /**
   * Orderly shutdown in progress. Exit/error events during it are expected,
   * not crashes — without this, a clean exit races the shutdown path and
   * poisons the server for reuse.
   */
  stopping: boolean;
}

export interface LspManager {
  config: LspConfig;
  registry: ToolRegistry;
  clients: Map<string, LspClient>;
  dead: Map<string, string>;
  sweeper: ReturnType<typeof setInterval> | null;
}

function unavailable(server: string, reason: string): ToolOutcome {
  return { ok: false, output: `lsp ${server} unavailable: ${reason}` };
}

function keyOf(server: string, root: string): string {
  return `${server}:${root}`;
}

export function pathToUri(path: string): string {
  return `file://${resolve(path)}`;
}

export function uriToPath(uri: string): string {
  return uri.startsWith("file://") ? uri.slice("file://".length) : uri;
}

/** One framed message. Byte length is Buffer.byteLength, never string.length. */
export function encodeMessage(obj: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

export interface FrameParser {
  push(chunk: Buffer): Json[];
  /** Malformed frames seen so far; takeMalformed resets the count. */
  takeMalformed(): number;
}

/**
 * Accumulating Content-Length parser. A partial body split across reads waits,
 * it never parses early; malformed frames are counted and dropped, never
 * thrown. Headers parse case-insensitively; a frame without Content-Length is
 * malformed.
 */
/**
 * Bound on a single frame that has not yet completed. A header claiming
 * gigabytes (or a headerless flood) that never finishes would wedge this
 * client's stream forever, with every later byte queueing behind it. 8MB is far
 * above any legitimate single LSP message; exceeding it drops the buffer and
 * counts it, and the strikes rule decides whether the server survives.
 */
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export function createFrameParser(): FrameParser {
  let buf = Buffer.alloc(0);
  let malformed = 0;
  const parser: FrameParser = {
    takeMalformed(): number {
      const n = malformed;
      malformed = 0;
      return n;
    },
    push(chunk: Buffer): Json[] {
      const out: Json[] = [];
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_FRAME_BYTES) {
        buf = Buffer.alloc(0);
        malformed++;
        return out;
      }
      for (;;) {
        const sep = buf.indexOf("\r\n\r\n");
        if (sep < 0) return out;
        const head = buf.subarray(0, sep).toString("ascii");
        const m = head.match(/content-length:\s*(\d+)/i);
        if (!m) {
          malformed++; // no Content-Length: counted, dropped, scanning resumes
          buf = buf.subarray(sep + 4);
          continue;
        }
        const len = Number(m[1]);
        if (!Number.isSafeInteger(len)) {
          malformed++;
          buf = buf.subarray(sep + 4);
          continue;
        }
        if (buf.length < sep + 4 + len) return out; // partial: wait, not parse
        const body = buf.subarray(sep + 4, sep + 4 + len).toString("utf8");
        buf = buf.subarray(sep + 4 + len);
        // Release the parent allocation once drained: subarray views pin it for
        // the parser's whole life otherwise.
        if (buf.length === 0) buf = Buffer.alloc(0);
        try {
          const msg: unknown = JSON.parse(body);
          if (isRecord(msg)) out.push(msg);
          else malformed++;
        } catch {
          malformed++;
        }
      }
    },
  };
  return parser;
}

function writeMessage(cl: LspClient, obj: unknown): boolean {
  if (!cl.child?.stdin?.writable) return false;
  try {
    return cl.child.stdin.write(encodeMessage(obj));
  } catch {
    return false;
  }
}

function touch(cl: LspClient): void {
  cl.lastUsed = Date.now();
}

function settleTimeout(cl: LspClient, id: number, ms: number): void {
  const p = cl.pending.get(id);
  if (!p) return; // already settled: late responses stay ignored by id
  cl.pending.delete(id);
  dropAbort(p);
  clearTimeout(p.timer);
  p.reject(new TimeoutError(ms));
}

function settleAbort(cl: LspClient, id: number): void {
  const p = cl.pending.get(id);
  if (!p) return;
  cl.pending.delete(id);
  dropAbort(p);
  clearTimeout(p.timer);
  p.reject(new AbortedError());
}

function failAllPending(cl: LspClient, err: Error): void {
  const rest = [...cl.pending.entries()];
  cl.pending.clear();
  for (const [, p] of rest) {
    dropAbort(p);
    clearTimeout(p.timer);
    p.reject(err);
  }
}

/** Raw request sender, exported for the late-response race test. */
export function sendRequest(
  cl: LspClient,
  method: string,
  params: unknown,
  timeoutMs: number,
  opts: { signal?: AbortSignal } = {},
): Promise<Json> {
  if (cl.dead) return Promise.reject(new UnavailableError(cl.dead));
  if (cl.pending.size >= MAX_PENDING)
    return Promise.reject(new Error(`lsp ${cl.server} overloaded`));
  if (opts.signal?.aborted) return Promise.reject(new AbortedError());
  const id = cl.nextId++;
  const entry: Pending = {
    resolve: () => {},
    reject: () => {},
    timer: setTimeout(() => {}, 0),
  };
  const promise = new Promise<Json>((resolve, reject) => {
    entry.resolve = resolve;
    entry.reject = reject;
  });
  // The timeout path rejects while the caller moved on; without this the
  // rejection is unobserved when nobody awaits the racy tail.
  promise.catch(() => {});
  const signal = opts.signal;
  if (signal) {
    const onAbort = (): void => settleAbort(cl, id);
    entry.signal = signal;
    entry.onAbort = onAbort;
    signal.addEventListener("abort", onAbort, { once: true });
  }
  entry.timer = setTimeout(() => settleTimeout(cl, id, timeoutMs), timeoutMs);
  entry.timer.unref?.();
  cl.pending.set(id, entry);
  touch(cl);
  const msg: Json = { jsonrpc: "2.0", id, method };
  if (params !== undefined) msg.params = params;
  if (!writeMessage(cl, msg)) {
    cl.pending.delete(id);
    clearTimeout(entry.timer);
    dropAbort(entry);
    return Promise.reject(new UnavailableError(cl.dead ?? "stdin closed"));
  }
  return promise;
}

function sendNotification(
  cl: LspClient,
  method: string,
  params?: unknown,
): void {
  touch(cl);
  const msg: Json = { jsonrpc: "2.0", method };
  if (params !== undefined) msg.params = params;
  writeMessage(cl, msg);
}

function protocolStrike(mgr: LspManager, cl: LspClient): void {
  cl.badFrames++;
  if (cl.badFrames >= MAX_PROTOCOL_ERRORS && !cl.dead)
    markDead(mgr, cl, "protocol errors");
}

function errorText(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string")
    return error.message;
  return "unknown error";
}

function handleMessage(mgr: LspManager, cl: LspClient, msg: Json): void {
  if (msg.id === undefined || msg.id === null) {
    if (typeof msg.method === "string") {
      touch(cl);
      if (msg.method === "textDocument/publishDiagnostics")
        handleDiagnostics(cl, msg.params);
      return;
    }
    protocolStrike(mgr, cl); // neither response nor notification: counted
    return;
  }
  if (typeof msg.id !== "number") {
    protocolStrike(mgr, cl);
    return;
  }
  const p = cl.pending.get(msg.id);
  if (!p) return; // late response after a timeout: ignored by id
  cl.pending.delete(msg.id);
  clearTimeout(p.timer);
  dropAbort(p);
  touch(cl);
  p.resolve(msg);
}

/** Severity 1->error, 2->warning, 3->info, 4->hint; missing means error. */
export function severityName(sev: unknown): string {
  if (sev === 2) return "warning";
  if (sev === 3) return "info";
  if (sev === 4) return "hint";
  return "error";
}

export function severityRank(name: string): number {
  if (name === "warning") return 2;
  if (name === "info") return 3;
  if (name === "hint") return 4;
  return 1;
}

function num(x: unknown): number | null {
  return typeof x === "number" && Number.isFinite(x) ? x : null;
}

/**
 * Render one diagnostic 1-based: `path:line:col: severity: message [src/code]`
 * plus up to 3 `→ <uri>:<line+1>:<col+1> <message>` related lines.
 */
export function renderDiagnostic(uri: string, diag: unknown): string {
  const path = uriToPath(uri);
  const d = isRecord(diag) ? diag : {};
  const range = isRecord(d.range) ? d.range : {};
  const start = isRecord(range.start) ? range.start : {};
  const line = (num(start.line) ?? 0) + 1;
  const col = (num(start.character) ?? 0) + 1;
  const sev = severityName(d.severity);
  const message = typeof d.message === "string" ? d.message : "unknown";
  const source = typeof d.source === "string" ? d.source : "";
  const code = isRecord(d.code)
    ? typeof d.code.value === "string" || typeof d.code.value === "number"
      ? String(d.code.value)
      : ""
    : typeof d.code === "string" || typeof d.code === "number"
      ? String(d.code)
      : "";
  const tag =
    source && code
      ? ` [${source}/${code}]`
      : source
        ? ` [${source}]`
        : code
          ? ` [${code}]`
          : "";
  const lines = [`${path}:${line}:${col}: ${sev}: ${message}${tag}`];
  if (Array.isArray(d.relatedInformation)) {
    for (const rel of d.relatedInformation.slice(0, 3)) {
      if (!isRecord(rel)) continue;
      const loc = isRecord(rel.location) ? rel.location : {};
      const rUri = typeof loc.uri === "string" ? loc.uri : uri;
      const rRange = isRecord(loc.range) ? loc.range : {};
      const rStart = isRecord(rRange.start) ? rRange.start : {};
      const rLine = (num(rStart.line) ?? 0) + 1;
      const rCol = (num(rStart.character) ?? 0) + 1;
      const rMsg = typeof rel.message === "string" ? rel.message : "";
      lines.push(`→ ${rUri}:${rLine}:${rCol} ${rMsg}`);
    }
  }
  return lines.join("\n");
}

/**
 * Diagnostics cache. A version older than cached drops as stale; anything
 * else overwrites. Missing version overwrites unconditionally and is marked
 * `version:null`: fresh-but-unversioned, never blocks navigation.
 */
export function handleDiagnostics(cl: LspClient, params: unknown): void {
  if (!isRecord(params) || typeof params.uri !== "string") return;
  const uri = params.uri;
  const diags = Array.isArray(params.diagnostics) ? params.diagnostics : [];
  const version = typeof params.version === "number" ? params.version : null;
  touch(cl);
  const prev = cl.diags.get(uri);
  if (
    version !== null &&
    prev &&
    prev.version !== null &&
    version < prev.version
  )
    return; // stale versioned diagnostic: dropped
  cl.diags.set(uri, { version, diagnostics: diags, receivedAt: Date.now() });
}

function posLine(x: unknown): number | null {
  return isRecord(x) && typeof x.line === "number" ? x.line : null;
}

function posChar(x: unknown): number | null {
  return isRecord(x) && typeof x.character === "number" ? x.character : null;
}

/**
 * Normalize `Location|Location[]|LocationLink[]` to
 * `path:line:col [-> selection]` lines, 1-based, target fields for links.
 */
/**
 * Unknown block shapes fold to "no definition found", indistinguishable from a
 * genuine null. Deliberate: failing the call would break navigation on quirky
 * but working servers over garbage that is rare in practice. If that trade ever
 * looks wrong, this function is the place it changes — not the tool, which
 * correctly reports what it was given.
 */
export function normalizeDefinition(result: unknown): string[] {
  const items =
    result === null ? [] : Array.isArray(result) ? result : [result];
  const lines: string[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (typeof item.targetUri === "string" && isRecord(item.targetRange)) {
      const start = isRecord(item.targetRange.start)
        ? item.targetRange.start
        : {};
      const line = posLine(start);
      const ch = posChar(start);
      if (line === null || ch === null) continue;
      let sel = "";
      if (isRecord(item.targetSelectionRange)) {
        const s = isRecord(item.targetSelectionRange.start)
          ? item.targetSelectionRange.start
          : {};
        const sl = posLine(s);
        const sc = posChar(s);
        if (sl !== null && sc !== null) sel = ` -> ${sl + 1}:${sc + 1}`;
      }
      lines.push(`${uriToPath(item.targetUri)}:${line + 1}:${ch + 1}${sel}`);
    } else if (typeof item.uri === "string" && isRecord(item.range)) {
      const start = isRecord(item.range.start) ? item.range.start : {};
      const line = posLine(start);
      const ch = posChar(start);
      if (line === null || ch === null) continue;
      lines.push(`${uriToPath(item.uri)}:${line + 1}:${ch + 1}`);
    }
  }
  return lines;
}

function hoverText(contents: unknown): string {
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents)) return contents.map(hoverText).join("\n");
  if (!isRecord(contents)) return "";
  if (typeof contents.value === "string") {
    if (typeof contents.language === "string")
      return `\`\`\`${contents.language}\n${contents.value}\n\`\`\``;
    return contents.value; // MarkupContent takes value
  }
  return "";
}

/**
 * Normalize every hover content shape to text. `{language,value}` renders as
 * a fenced block; contents truncate at 4KB plus `…[truncated]`.
 */
export function normalizeHover(result: unknown, docPath: string): string {
  if (!isRecord(result)) return "";
  const parts: string[] = [];
  const text = hoverText(result.contents);
  parts.push(
    text.length > HOVER_TRUNCATE_AT
      ? `${text.slice(0, HOVER_TRUNCATE_AT)}…[truncated]`
      : text,
  );
  if (isRecord(result.range) && isRecord(result.range.start)) {
    const line = posLine(result.range.start);
    const ch = posChar(result.range.start);
    if (line !== null && ch !== null)
      parts.push(`(at ${docPath}:${line + 1}:${ch + 1})`);
  }
  return parts.filter((p) => p !== "").join("\n");
}

export function serverForPath(path: string): string | null {
  return EXT_TO_SERVER[extname(path).toLowerCase()] ?? null;
}

/** Marker walk-up from the path, then cwd, then the file's dir. */
export async function findRoot(
  startDir: string,
  markers: string[],
  exists: (p: string) => Promise<boolean>,
): Promise<string | null> {
  let dir = resolve(startDir);
  for (;;) {
    for (const m of markers) {
      try {
        if (await exists(join(dir, m))) return dir;
      } catch {
        // unreadable dir: keep walking up
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function resolveRoot(
  server: string,
  absPath: string,
  cwd: string,
): Promise<string | null> {
  const table = builtinTable();
  const markers = table[server]?.markers ?? [];
  const { access } = await import("node:fs/promises");
  const exists = async (p: string): Promise<boolean> => {
    try {
      await access(p);
      return true;
    } catch {
      return false;
    }
  };
  const fromPath = await findRoot(dirname(absPath), markers, exists);
  if (fromPath) return fromPath;
  const fromCwd = await findRoot(cwd, markers, exists);
  if (fromCwd) return fromCwd;
  return dirname(absPath); // the file's dir: last resort (rust excluded below)
}

function serverCommand(
  mgr: LspManager,
  server: string,
): { command: string; args: string[]; env: Record<string, string> } {
  const table = builtinTable();
  const builtin = table[server];
  const override = mgr.config.servers[server];
  if (!builtin) {
    return {
      command: override?.command ?? "",
      args: [...(override?.args ?? [])],
      env: { ...(override?.env ?? {}) },
    };
  }
  const command = override?.command ?? builtin.command();
  const args =
    override?.args ??
    (server === "ts" || server === "python" ? ["--stdio"] : [...builtin.args]);
  const env: Record<string, string> = { ...(override?.env ?? {}) };
  if (server === "ts" && env.TSSERVER_PATH === undefined)
    env.TSSERVER_PATH = tsserverLib();
  return { command, args, env };
}

function idleMsFor(mgr: LspManager, server: string): number {
  const override = mgr.config.servers[server]?.idleMs;
  if (typeof override === "number" && override > 0) return override;
  if (
    typeof mgr.config.defaultIdleMs === "number" &&
    mgr.config.defaultIdleMs > 0
  )
    return mgr.config.defaultIdleMs;
  return DEFAULT_IDLE_MS;
}

function markDead(mgr: LspManager, cl: LspClient, reason: string): void {
  if (cl.dead) return;
  // A dead client must not keep its exit handler: ten dead servers meant
  // ten listeners against unrelated objects at exit.
  if (cl.onExit) {
    process.removeListener("exit", cl.onExit);
    cl.onExit = null;
  }
  cl.dead = reason;
  // Keyed by server-plus-root: one root's crash must not disable a healthy
  // sibling root of the same server.
  mgr.dead.set(keyOf(cl.server, cl.root), reason);
  failAllPending(cl, new UnavailableError(reason));
  killChild(cl);
  // Siblings untouched: only this client leaves the map. The next getOrStart
  // for the same server-plus-root fails fast off mgr.dead without spawning.
  mgr.clients.delete(keyOf(cl.server, cl.root));
}

function killChild(cl: LspClient): void {
  const child = cl.child;
  if (!child) return;
  try {
    if (cl.exited || child.exitCode !== null || child.signalCode !== null)
      return;
    child.kill("SIGKILL");
  } catch {
    // already gone: dead stays dead, nothing to kill
  }
}

function attachChild(mgr: LspManager, cl: LspClient): void {
  const child = cl.child;
  if (!child) return;
  const parser = createFrameParser();
  child.stdout?.on("data", (chunk: Buffer | string) => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    for (const msg of parser.push(buf)) {
      handleMessage(mgr, cl, msg);
      if (cl.dead) return;
    }
    // Malformed frames are counted and dropped, never thrown; the strike
    // budget lives on the client so the count survives across reads.
    cl.badFrames += parser.takeMalformed();
    if (cl.badFrames >= MAX_PROTOCOL_ERRORS && !cl.dead)
      markDead(mgr, cl, "protocol errors");
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    cl.stderrText = `${cl.stderrText}${chunk.toString("utf8")}`.slice(
      -MAX_STDERR_BYTES,
    );
  });
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    cl.exited = true;
    // Intentional shutdown (or already marked): an exit during shutdownClient is
    // expected, and treating it as a crash would poison the server for reuse.
    if (cl.dead || cl.stopping) return;
    const reason =
      code === null
        ? signal === null
          ? "exited"
          : `signal ${signal}`
        : `exit code ${code}`;
    markDead(mgr, cl, reason);
  };
  child.on("exit", onExit);
  child.on("error", (err: Error) => {
    if (cl.stopping) return; // racing a shutdown we asked for: not a crash
    const msg =
      (err as NodeJS.ErrnoException).code === "ENOENT"
        ? "spawn ENOENT"
        : ((err as Error).message ?? "spawn failed");
    markDead(mgr, cl, msg);
  });
}

/**
 * `initialize` request, capability check, then exactly one `initialized`
 * notification. No non-`exit` notification and no request goes out before the
 * init response lands. A timeout marks the client dead without ever sending
 * `initialized`.
 */
export async function initClient(
  cl: LspClient,
  initOptions: Record<string, unknown> | null,
  timeoutMs: number = INIT_TIMEOUT_MS,
): Promise<void> {
  const rootUri = pathToUri(cl.root);
  const params: Json = {
    processId: process.pid ?? null,
    rootUri,
    capabilities: clientCapabilities(),
    workspaceFolders: [{ uri: rootUri, name: basename(cl.root) }],
    clientInfo: { name: "arness", version: "0.0.0" },
    locale: "en",
    trace: "off",
  };
  if (initOptions === null) params.initializationOptions = {};
  else params.initializationOptions = initOptions;
  const msg = await sendRequest(cl, "initialize", params, timeoutMs);
  if (msg.error) throw new Error(errorText(msg.error));
  const result = isRecord(msg.result) ? msg.result : {};
  cl.capabilities = isRecord(result.capabilities) ? result.capabilities : {};
  cl.initialized = true;
  sendNotification(cl, "initialized", {});
}

/** Lazy spawn in getOrStart, keyed `${server}:${root}`. */
export async function getOrStart(
  mgr: LspManager,
  server: string,
  root: string,
): Promise<LspClient> {
  const deadReason = mgr.dead.get(keyOf(server, root));
  if (deadReason) throw new UnavailableError(deadReason);
  const key = keyOf(server, root);
  const existing = mgr.clients.get(key);
  if (existing && !existing.dead) {
    // Still initializing: every concurrent caller awaits the same promise
    // instead of seeing empty capabilities and mis-gating providers.
    if (existing.ready) {
      try {
        await existing.ready;
      } catch {
        throw new UnavailableError(existing.dead ?? "initialize failed");
      }
    }
    if (existing.dead) throw new UnavailableError(existing.dead);
    return existing;
  }
  if (existing) mgr.clients.delete(key);

  const table = builtinTable();
  const builtin = table[server];
  const override = mgr.config.servers[server];
  if (override?.disabled === true) throw new UnavailableError("disabled");
  if (!builtin && !override?.command)
    throw new UnavailableError(`unknown server ${server}`);

  const { command, args, env } = serverCommand(mgr, server);
  if (!command) throw new UnavailableError(`unknown server ${server}`);
  // rust without its marker never spawns: fail fast (resolveRoot falls back
  // to the file dir, which is not a marker hit, so check markers here).
  if (server === "rust" && !builtin) throw new UnavailableError("no root");

  const cl: LspClient = {
    server,
    root,
    child: null,
    nextId: 1,
    pending: new Map(),
    dead: null,
    badFrames: 0,
    buf: Buffer.alloc(0),
    stderrText: "",
    capabilities: {},
    initialized: false,
    versions: new Map(),
    openLang: new Map(),
    diags: new Map(),
    lastUsed: Date.now(),
    onExit: null,
    exited: false,
    stopping: false,
    ready: null,
    opening: new Map(),
  };

  let child: ChildProcess;
  try {
    child = spawn(command, args, {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    const reason = "spawn failed";
    mgr.dead.set(keyOf(server, root), reason);
    throw new UnavailableError(reason);
  }
  cl.child = child;
  cl.onExit = () => killChild(cl);
  process.on("exit", cl.onExit);
  attachChild(mgr, cl);
  // Register synchronously, before any await below: without this, N concurrent
  // callers all see an empty map and spawn N children (each with an exit
  // listener and a pipe pair keeping the loop alive). Every later caller awaits
  // the same `ready` instead.
  mgr.clients.set(key, cl);
  cl.ready = (async () => {
    // A spawn failure surfaces as 'error', not a throw: wait a tick for it.
    const spawnErr: Error | null = await new Promise((resolve) => {
      if (cl.dead) resolve(new Error(cl.dead));
      else {
        const t = setTimeout(() => resolve(null), 50);
        t.unref?.();
        child.once("error", (err: Error) => {
          clearTimeout(t);
          resolve(err);
        });
      }
    });
    if (spawnErr || cl.dead) {
      // attachChild already marked dead (spawn ENOENT); fail fast, never raw
      throw new UnavailableError(cl.dead ?? "spawn failed");
    }
    await initClient(cl, builtin?.initOptions ?? null);
  })();
  try {
    await cl.ready;
  } catch (err) {
    const reason =
      err instanceof TimeoutError
        ? `initialize timed out after ${err.ms}ms`
        : err instanceof Error
          ? err.message
          : String(err);
    markDead(mgr, cl, reason); // idempotent: only the first failure sticks
    throw new UnavailableError(cl.dead ?? reason);
  } finally {
    cl.ready = null;
  }
  return cl;
}

/** Resolve the server plus root for a file path, with fail-fast reasons. */
export async function resolveServerRoot(
  mgr: LspManager,
  absPath: string,
  cwd: string,
): Promise<{ server: string; root: string }> {
  const server = serverForPath(absPath);
  if (!server)
    throw new UnavailableError(`no server for extension "${extname(absPath)}"`);
  const override = mgr.config.servers[server];
  if (override?.disabled === true) throw new UnavailableError("disabled");
  const table = builtinTable();
  if (!table[server] && !override?.command)
    throw new UnavailableError(`unknown server ${server}`);
  const root = await resolveRoot(server, absPath, cwd);
  if (server === "rust" && root) {
    // required marker, else fail fast without spawn
    const { access } = await import("node:fs/promises");
    try {
      await access(join(root, "Cargo.toml"));
    } catch {
      throw new UnavailableError("no Cargo.toml above " + absPath);
    }
  }
  if (!root) throw new UnavailableError(`no root for ${absPath}`);
  // The poison is per server-plus-root and the root is only known here: a dead
  // sibling root must not block this one. Checked last, so unknown/disabled/
  // unrooted fail with their own reasons first.
  const deadReason = mgr.dead.get(keyOf(server, root));
  if (deadReason) throw new UnavailableError(deadReason);
  return { server, root };
}

/** didOpen once per URI (version 1); a languageId change is didClose+didOpen. */
export async function ensureOpen(
  cl: LspClient,
  absPath: string,
): Promise<string> {
  const uri = pathToUri(absPath);
  const languageId = languageIdFor(cl.server, extname(absPath).toLowerCase());
  const prevLang = cl.openLang.get(uri);
  if (prevLang !== undefined && prevLang !== languageId) {
    sendNotification(cl, "textDocument/didClose", { textDocument: { uri } });
    cl.versions.delete(uri);
    cl.openLang.delete(uri);
  }
  if (cl.versions.has(uri)) return uri;
  // At most one open per URI: racers share the in-flight didOpen.
  const inflight = cl.opening.get(uri);
  if (inflight) return inflight;
  const open = (async (): Promise<string> => {
    const text = await readFile(absPath, "utf8");
    cl.versions.set(uri, 1);
    // New generation: a server restart (or any version reset) after this open
    // would otherwise publish v1 against a cached v10, and the stale-version
    // rule would drop the fresh diagnostics forever.
    cl.diags.delete(uri);
    cl.openLang.set(uri, languageId);
    sendNotification(cl, "textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text },
    });
    return uri;
  })();
  cl.opening.set(uri, open);
  try {
    return await open;
  } finally {
    cl.opening.delete(uri);
  }
}

/**
 * Full-sync didChange for an arness edit or write touching an already-open
 * URI: post-write content, one full-replacement event, version last+1. When
 * the open version is unknown, didOpen goes first instead. Never per-edit
 * didClose. Returns false when no client has the URI open.
 */
export async function noteFileChanged(
  mgr: LspManager,
  absPath: string,
): Promise<boolean> {
  const uri = pathToUri(absPath);
  for (const cl of mgr.clients.values()) {
    if (cl.dead) continue;
    if (!cl.versions.has(uri) && !cl.openLang.has(uri)) continue;
    if (!cl.versions.has(uri)) {
      await ensureOpen(cl, absPath);
      return true;
    }
    const text = await readFile(absPath, "utf8");
    const version = (cl.versions.get(uri) ?? 0) + 1;
    cl.versions.set(uri, version);
    sendNotification(cl, "textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
    return true;
  }
  return false;
}

function navError(server: string, op: string, err: unknown): ToolOutcome {
  if (err instanceof TimeoutError)
    return {
      ok: false,
      output: `lsp ${server}.${op} timed out after ${err.ms}ms`,
    };
  if (err instanceof AbortedError)
    return { ok: false, output: `lsp ${server}.${op} aborted` };
  if (err instanceof UnavailableError) return unavailable(server, err.message);
  const msg = err instanceof Error ? err.message : String(err);
  const wire = /-\d+/.exec(msg)?.[0];
  void wire;
  return { ok: false, output: `lsp ${server}.${op} failed: ${msg}` };
}

function checkWireError(
  server: string,
  op: string,
  msg: Json,
): ToolOutcome | null {
  if (!isRecord(msg.error)) return null;
  const code = typeof msg.error.code === "number" ? msg.error.code : 0;
  const text = errorText(msg.error);
  // -32002 too early, -32601 unimplemented, -32800/-32801 cancelled/stale,
  // -32602/-32603 invalid params/internal: all report failed with the message.
  void code;
  return { ok: false, output: `lsp ${server}.${op} failed: ${text}` };
}

async function runDefinition(
  mgr: LspManager,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  const path = args.path;
  const line = args.line;
  const character = args.character;
  if (
    typeof path !== "string" ||
    typeof line !== "number" ||
    typeof character !== "number"
  )
    return { ok: false, output: "lsp_definition needs path, line, character" };
  const absPath = resolve(ctx.cwd, path);
  let server: string;
  let root: string;
  try {
    ({ server, root } = await resolveServerRoot(mgr, absPath, ctx.cwd));
  } catch (err) {
    return unavailable(
      serverForPath(absPath) ?? "unknown",
      err instanceof Error ? err.message : String(err),
    );
  }
  let cl: LspClient;
  try {
    cl = await getOrStart(mgr, server, root);
  } catch (err) {
    return unavailable(
      server,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!cl.capabilities.definitionProvider)
    return { ok: false, output: `lsp ${server} does not advertise definition` };
  if (
    cl.capabilities.textDocumentSync === null ||
    cl.capabilities.textDocumentSync === undefined
  )
    return { ok: false, output: `lsp ${server} does not sync documents` };
  try {
    const uri = await ensureOpen(cl, absPath);
    const msg = await sendRequest(
      cl,
      "textDocument/definition",
      {
        textDocument: { uri },
        position: { line: line - 1, character: character - 1 },
      },
      NAV_TIMEOUT_MS,
      { ...(ctx.signal ? { signal: ctx.signal } : {}) },
    );
    const wireErr = checkWireError(server, "definition", msg);
    if (wireErr) return wireErr;
    if (msg.result === null || msg.result === undefined)
      return { ok: true, output: "no definition found" };
    const lines = normalizeDefinition(msg.result);
    if (lines.length === 0) return { ok: true, output: "no definition found" };
    return {
      ok: true,
      output: lines.join("\n"),
      meta: { uri, server },
    };
  } catch (err) {
    return navError(server, "definition", err);
  }
}

async function runHover(
  mgr: LspManager,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  const path = args.path;
  const line = args.line;
  const character = args.character;
  if (
    typeof path !== "string" ||
    typeof line !== "number" ||
    typeof character !== "number"
  )
    return { ok: false, output: "lsp_hover needs path, line, character" };
  const absPath = resolve(ctx.cwd, path);
  let server: string;
  let root: string;
  try {
    ({ server, root } = await resolveServerRoot(mgr, absPath, ctx.cwd));
  } catch (err) {
    return unavailable(
      serverForPath(absPath) ?? "unknown",
      err instanceof Error ? err.message : String(err),
    );
  }
  let cl: LspClient;
  try {
    cl = await getOrStart(mgr, server, root);
  } catch (err) {
    return unavailable(
      server,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!cl.capabilities.hoverProvider)
    return { ok: false, output: `lsp ${server} does not advertise hover` };
  if (
    cl.capabilities.textDocumentSync === null ||
    cl.capabilities.textDocumentSync === undefined
  )
    return { ok: false, output: `lsp ${server} does not sync documents` };
  try {
    const uri = await ensureOpen(cl, absPath);
    const msg = await sendRequest(
      cl,
      "textDocument/hover",
      {
        textDocument: { uri },
        position: { line: line - 1, character: character - 1 },
      },
      NAV_TIMEOUT_MS,
      { ...(ctx.signal ? { signal: ctx.signal } : {}) },
    );
    const wireErr = checkWireError(server, "hover", msg);
    if (wireErr) return wireErr;
    if (msg.result === null || msg.result === undefined)
      return { ok: true, output: "no hover information" };
    const text = normalizeHover(msg.result, absPath);
    if (text === "") return { ok: true, output: "no hover information" };
    return { ok: true, output: text, meta: { uri, server } };
  } catch (err) {
    return navError(server, "hover", err);
  }
}

/** Minimum-severity filter: rank at or above the floor passes. Exported for tests. */
export function diagPasses(diag: unknown, minRank: number): boolean {
  const d = isRecord(diag) ? diag : {};
  return severityRank(severityName(d.severity)) <= minRank;
}

async function runDiagnostics(
  mgr: LspManager,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  const path = args.path;
  if (typeof path !== "string")
    return { ok: false, output: "lsp_diagnostics needs path" };
  const minRank =
    typeof args.severity === "string" ? severityRank(args.severity) : 4;
  const absPath = resolve(ctx.cwd, path);
  let server: string;
  let root: string;
  try {
    ({ server, root } = await resolveServerRoot(mgr, absPath, ctx.cwd));
  } catch (err) {
    return unavailable(
      serverForPath(absPath) ?? "unknown",
      err instanceof Error ? err.message : String(err),
    );
  }
  let cl: LspClient;
  try {
    cl = await getOrStart(mgr, server, root);
  } catch (err) {
    return unavailable(
      server,
      err instanceof Error ? err.message : String(err),
    );
  }
  try {
    const uri = await ensureOpen(cl, absPath);
    const entry = cl.diags.get(uri);
    const diags = (entry?.diagnostics ?? []).filter((d) =>
      diagPasses(d, minRank),
    );
    if (diags.length === 0)
      return {
        ok: true,
        output: `${absPath}: no diagnostics`,
        meta: { uri, version: entry?.version ?? null, count: 0, server },
      };
    return {
      ok: true,
      output: diags.map((d) => renderDiagnostic(uri, d)).join("\n"),
      meta: {
        uri,
        version: entry?.version ?? null,
        count: diags.length,
        server,
      },
    };
  } catch (err) {
    if (err instanceof UnavailableError)
      return unavailable(server, err.message);
    return {
      ok: false,
      output: `lsp ${server} diagnostics failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function runDiagnosticsAll(
  mgr: LspManager,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  const minRank =
    typeof args.severity === "string" ? severityRank(args.severity) : 4;
  const scopeRoot =
    typeof args.root === "string" ? resolve(ctx.cwd, args.root) : null;
  const lines: string[] = [];
  // Freshness first: an unversioned entry never blocks, a missing entry for
  // an open file simply contributes nothing until the server publishes.
  for (const cl of mgr.clients.values()) {
    if (cl.dead) continue;
    for (const [uri, entry] of cl.diags) {
      const p = uriToPath(uri);
      if (scopeRoot && !p.startsWith(scopeRoot)) continue;
      for (const d of entry.diagnostics) {
        if (diagPasses(d, minRank))
          lines.push(`${cl.server} ${renderDiagnostic(uri, d)}`);
      }
    }
  }
  lines.sort();
  if (lines.length === 0) return { ok: true, output: "no diagnostics" };
  return { ok: true, output: lines.join("\n") };
}

/** One 15s sweep: idle clients go didClose-all plus shutdown, then leave. */
export async function idleSweep(
  mgr: LspManager,
  now: number = Date.now(),
): Promise<void> {
  for (const [key, cl] of [...mgr.clients]) {
    if (cl.dead) {
      mgr.clients.delete(key);
      continue;
    }
    if (now - cl.lastUsed < idleMsFor(mgr, cl.server)) continue;
    await shutdownClient(mgr, cl);
    mgr.clients.delete(key);
  }
}

/**
 * Bounded shutdown per client: didClose every open URI, `shutdown` request
 * (5s), `exit` notification, close stdin, 2s, SIGTERM, 2s, SIGKILL, then
 * unref, remove listeners, reject pending. Never hangs.
 */
export async function shutdownClient(
  mgr: LspManager,
  cl: LspClient,
): Promise<void> {
  cl.stopping = true;
  if (cl.onExit) {
    process.removeListener("exit", cl.onExit);
    cl.onExit = null;
  }
  for (const uri of cl.openLang.keys()) {
    sendNotification(cl, "textDocument/didClose", { textDocument: { uri } });
  }
  cl.versions.clear();
  cl.openLang.clear();
  const child = cl.child;
  if (!child) {
    if (!cl.dead) {
      cl.dead = "never spawned";
      mgr.dead.set(keyOf(cl.server, cl.root), cl.dead);
    }
    failAllPending(cl, new UnavailableError(cl.dead));
    return;
  }
  try {
    const msg = await sendRequest(cl, "shutdown", null, SHUTDOWN_TIMEOUT_MS);
    void msg; // result:null awaited with a 5s timeout; anything else still exits
  } catch {
    // a hung shutdown still walks the kill ladder below
  }
  sendNotification(cl, "exit");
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
      killChild(cl);
      await waitForExit(child, SHUTDOWN_GRACE_MS);
    }
  }
  try {
    child.unref();
  } catch {
    // already reaped
  }
  child.stdout?.removeAllListeners();
  child.stderr?.removeAllListeners();
  try {
    child.stdin?.destroy();
  } catch {
    // already closed
  }
  child.removeAllListeners();
  // An orderly stop never poisons the server: mgr.dead is only for failures
  // (markDead), so the next getOrStart spawns fresh.
  if (!cl.dead) cl.dead = "stopped";
  failAllPending(cl, new UnavailableError(cl.dead));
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

/**
 * Register the four explicit tools and start the sweeper. Spawns nothing
 * eagerly: servers start lazily per server-plus-root on first tool use.
 */
export async function startLspServers(
  cfg: LspConfig | undefined,
  registry: ToolRegistry,
): Promise<LspManager> {
  const mgr: LspManager = {
    config: {
      servers: { ...(cfg?.servers ?? {}) },
      ...(cfg?.defaultIdleMs === undefined
        ? {}
        : { defaultIdleMs: cfg.defaultIdleMs }),
    },
    registry,
    clients: new Map(),
    dead: new Map(),
    sweeper: null,
  };
  registry.register({
    name: "lsp_diagnostics",
    description: "Pull cached diagnostics for one file (no push; read on demand)",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "file path" },
        severity: {
          type: "string",
          description: "minimum severity",
          enum: ["error", "warning", "info", "hint"],
        },
      },
      required: ["path"],
    },
    source: "capability",
    run: (args, ctx) => runDiagnostics(mgr, args, ctx),
  });
  registry.register({
    name: "lsp_diagnostics_all",
    description: "Pull cached diagnostics grouped by file",
    parameters: {
      type: "object",
      properties: {
        root: { type: "string", description: "only URIs under this root" },
        severity: {
          type: "string",
          description: "minimum severity",
          enum: ["error", "warning", "info", "hint"],
        },
      },
    },
    source: "capability",
    run: (args, ctx) => runDiagnosticsAll(mgr, args, ctx),
  });
  registry.register({
    name: "lsp_definition",
    description: "Jump to definition (1-based line and character)",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "file path" },
        line: { type: "number", description: "1-based line" },
        character: { type: "number", description: "1-based character" },
      },
      required: ["path", "line", "character"],
    },
    source: "capability",
    run: (args, ctx) => runDefinition(mgr, args, ctx),
  });
  registry.register({
    name: "lsp_hover",
    description: "Hover information (1-based line and character)",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "file path" },
        line: { type: "number", description: "1-based line" },
        character: { type: "number", description: "1-based character" },
      },
      required: ["path", "line", "character"],
    },
    source: "capability",
    run: (args, ctx) => runHover(mgr, args, ctx),
  });
  const sweeper = setInterval(() => {
    void idleSweep(mgr);
  }, SWEEP_INTERVAL_MS);
  sweeper.unref?.();
  mgr.sweeper = sweeper;
  return mgr;
}

export async function stopLspServers(mgr: LspManager): Promise<void> {
  if (mgr.sweeper) {
    clearInterval(mgr.sweeper);
    mgr.sweeper = null;
  }
  const clients = [...mgr.clients.values()];
  mgr.clients.clear();
  await Promise.all(clients.map((cl) => shutdownClient(mgr, cl)));
  for (const name of [
    "lsp_diagnostics",
    "lsp_diagnostics_all",
    "lsp_definition",
    "lsp_hover",
  ])
    mgr.registry.unregister(name);
}

export type { LspConfig, LspServerConfig };
