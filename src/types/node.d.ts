/**
 * Ambient types for the node stdlib surface arness actually uses.
 *
 * Node ships no type definitions, and this project locks `typescript` as its
 * only devDependency, so the used subset is declared by hand here.
 * ponytail: kept to what the code touches; swap in the published node types if
 * that devDependency lock is ever relaxed. `tsc` fails loudly if a used member
 * is missing, so the shim cannot silently rot.
 */

/* ---------------------------------------------------------------- globals */

declare var process: {
  argv: string[];
  env: Record<string, string | undefined>;
  cwd(): string;
  exit(code?: number): never;
  exitCode: number | undefined;
  version: string;
  platform: string;
  pid: number;
  stdout: NodeWriteStream;
  stderr: NodeWriteStream;
  stdin: NodeReadStream;
  on(event: string, cb: (...args: any[]) => void): void;
  once(event: string, cb: (...args: any[]) => void): void;
  off(event: string, cb: (...args: any[]) => void): void;
  removeListener(event: string, cb: (...args: any[]) => void): void;
};

interface NodeWriteStream {
  write(chunk: string): boolean;
  isTTY?: boolean;
  columns?: number;
}
interface NodeReadStream {
  isTTY?: boolean;
  setRawMode?(mode: boolean): void;
  resume(): void;
  pause(): void;
  on(event: string, cb: (...args: any[]) => void): void;
  off(event: string, cb: (...args: any[]) => void): void;
}

declare var console: {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  debug(...args: unknown[]): void;
};

declare function setTimeout(
  cb: (...args: any[]) => void,
  ms?: number,
  ...args: any[]
): { unref?(): void } & number;
declare function clearTimeout(handle: unknown): void;
declare function setInterval(
  cb: (...args: any[]) => void,
  ms?: number,
  ...args: any[]
): { unref?(): void } & number;
declare function clearInterval(handle: unknown): void;
declare function queueMicrotask(cb: () => void): void;

declare class TextDecoder {
  constructor(
    label?: string,
    options?: { fatal?: boolean; ignoreBOM?: boolean },
  );
  decode(
    input?: Uint8Array | ArrayBuffer,
    options?: { stream?: boolean },
  ): string;
}
declare class TextEncoder {
  encode(input?: string): Uint8Array;
}

declare interface ImportMeta {
  url: string;
  dirname?: string;
  filename?: string;
  resolve(specifier: string): string;
}

declare class URLSearchParams {
  constructor(init?: string | Record<string, string>);
  toString(): string;
}
declare class URL {
  constructor(input: string, base?: string);
  href: string;
  pathname: string;
  search: string;
  searchParams: URLSearchParams;
  toString(): string;
}

declare class AbortSignal {
  aborted: boolean;
  reason?: unknown;
  addEventListener(type: string, cb: () => void): void;
  removeEventListener(type: string, cb: () => void): void;
  static timeout(ms: number): AbortSignal;
  static abort(reason?: unknown): AbortSignal;
  static any(signals: AbortSignal[]): AbortSignal;
}
declare class AbortController {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
}

declare interface ReadableStreamReader<T> {
  read(): Promise<{ done: boolean; value?: T }>;
  cancel(reason?: unknown): Promise<void>;
  releaseLock(): void;
}
declare class ReadableStream<T = Uint8Array> {
  constructor(source?: {
    start?(controller: {
      enqueue(chunk: T): void;
      close(): void;
      error(e?: unknown): void;
    }): void;
    pull?(controller: {
      enqueue(chunk: T): void;
      close(): void;
      error(e?: unknown): void;
    }): void;
    cancel?(reason?: unknown): void;
  });
  getReader(): ReadableStreamReader<T>;
  cancel(reason?: unknown): Promise<void>;
}
declare class Headers {
  constructor(init?: Record<string, string> | [string, string][]);
  get(name: string): string | null;
  set(name: string, value: string): void;
}
declare interface RequestInit {
  method?: string;
  headers?: Record<string, string> | Headers;
  body?: string | Uint8Array | ReadableStream;
  signal?: AbortSignal;
}
declare class Response {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  json(): Promise<any>;
}
declare function fetch(input: string, init?: RequestInit): Promise<Response>;

/* ---------------------------------------------------------------- modules */

declare module "node:fs/promises" {
  export interface Dirent {
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  }
  export interface Stats {
    size: number;
    mode: number;
    mtimeMs: number;
    isDirectory(): boolean;
    isFile(): boolean;
  }
  export function readFile(path: string, encoding?: "utf8"): Promise<string>;
  export function writeFile(
    path: string,
    data: string | Uint8Array,
    options?: { encoding?: string; mode?: number; flag?: string },
  ): Promise<void>;
  export function appendFile(
    path: string,
    data: string,
    options?: { encoding?: string; mode?: number },
  ): Promise<void>;
  export function mkdir(
    path: string,
    options?: { recursive?: boolean; mode?: number },
  ): Promise<string | undefined>;
  export function readdir(path: string): Promise<string[]>;
  export function readdir(
    path: string,
    options: { withFileTypes: true },
  ): Promise<Dirent[]>;
  export function stat(path: string): Promise<Stats>;
  export function rm(
    path: string,
    options?: { recursive?: boolean; force?: boolean },
  ): Promise<void>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function unlink(path: string): Promise<void>;
}

declare module "node:path" {
  export const sep: string;
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
  export function dirname(p: string): string;
  export function basename(p: string, suffix?: string): string;
  export function extname(p: string): string;
  export function relative(from: string, to: string): string;
  export function isAbsolute(p: string): boolean;
  export function normalize(p: string): string;
}

declare module "node:os" {
  export function homedir(): string;
  export function tmpdir(): string;
  export function platform(): string;
}

declare module "node:crypto" {
  export interface Hash {
    update(data: string | Uint8Array): Hash;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: string): Hash;
  export function randomUUID(): string;
  export function randomBytes(size: number): {
    toString(encoding: "hex"): string;
  };
}

declare module "node:util" {
  export interface ParseArgsOptionDescriptor {
    type: "string" | "boolean";
    short?: string;
    multiple?: boolean;
    default?: string | boolean | (string | boolean)[];
  }
  export interface ParseArgsConfig {
    args?: string[];
    options?: Record<string, ParseArgsOptionDescriptor>;
    allowPositionals?: boolean;
    strict?: boolean;
    tokens?: boolean;
  }
  export interface ParseArgsResult {
    values: Record<string, string | boolean | (string | boolean)[] | undefined>;
    positionals: string[];
  }
  export function parseArgs(config?: ParseArgsConfig): ParseArgsResult;
  export function inspect(value: unknown, options?: unknown): string;
  export function format(fmt: string, ...args: unknown[]): string;
}

declare module "node:readline" {
  export interface Interface {
    on(event: "line" | "close", cb: (line?: string) => void): void;
    close(): void;
    question(query: string, cb: (answer: string) => void): void;
    [Symbol.asyncIterator](): AsyncIterableIterator<string>;
  }
  export function createInterface(options: {
    input: unknown;
    output?: unknown;
    terminal?: boolean;
  }): Interface;
}

declare module "node:child_process" {
  export interface ChildProcessStream {
    on(event: "data", cb: (chunk: Uint8Array | string) => void): void;
    on(event: string, cb: (...args: any[]) => void): void;
    setEncoding(encoding: string): void;
  }
  export interface ChildProcess {
    stdout: ChildProcessStream | null;
    stderr: ChildProcessStream | null;
    pid: number | undefined;
    on(event: "error", cb: (err: Error) => void): void;
    on(
      event: "close",
      cb: (code: number | null, signal: string | null) => void,
    ): void;
    on(event: string, cb: (...args: any[]) => void): void;
    kill(signal?: string): boolean;
  }
  export function spawn(
    command: string,
    args?: readonly string[],
    options?: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      stdio?: string;
      shell?: boolean;
    },
  ): ChildProcess;
}

declare module "node:assert/strict" {
  interface Assert {
    (value: unknown, message?: string): asserts value;
    equal(actual: unknown, expected: unknown, message?: string): void;
    notEqual(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    notDeepEqual(actual: unknown, expected: unknown, message?: string): void;
    ok(value: unknown, message?: string): asserts value;
    match(value: string, re: RegExp, message?: string): void;
    doesNotMatch(value: string, re: RegExp, message?: string): void;
    throws(fn: () => unknown, expected?: unknown, message?: string): void;
    rejects(
      fn: () => Promise<unknown>,
      expected?: unknown,
      message?: string,
    ): Promise<void>;
    fail(message?: string): never;
  }
  const assert: Assert;
  export default assert;
}

declare module "node:test" {
  interface TestContext {
    signal: AbortSignal;
    name: string;
    diagnostic(message: string): void;
  }
  interface TestFn {
    (
      name: string,
      fn?: (t: TestContext) => unknown | Promise<unknown>,
    ): Promise<void>;
    (
      name: string,
      options: { timeout?: number; skip?: boolean; concurrency?: number },
      fn?: (t: TestContext) => unknown | Promise<unknown>,
    ): Promise<void>;
    skip(name: string, fn?: (t: TestContext) => unknown): Promise<void>;
    todo(name: string, fn?: (t: TestContext) => unknown): Promise<void>;
  }
  interface MockTracker {
    timers(options?: { apis?: string[]; now?: number | Date }): void;
    reset(): void;
    method<T extends object>(
      obj: T,
      name: keyof T,
      impl?: (...args: any[]) => any,
    ): any;
    fn<T extends (...args: any[]) => any>(
      impl?: T,
    ): T & { mock: { callCount: number; calls: unknown[][] } };
  }
  export const test: TestFn;
  export const describe: (name: string, fn: () => void) => void;
  export const it: TestFn;
  export const before: (fn: () => unknown | Promise<unknown>) => void;
  export const after: (fn: () => unknown | Promise<unknown>) => void;
  export const beforeEach: (fn: () => unknown | Promise<unknown>) => void;
  export const afterEach: (fn: () => unknown | Promise<unknown>) => void;
  export const mock: MockTracker;
  export default test;
}
