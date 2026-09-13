/**
 * Loader: directory scan, manifest, ESM import, setup race. One module per
 * extension, isolated try/catch per stage. Any failure skips (load) or
 * disables (runtime) the owner and never breaks a turn.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { ArnessConfig } from "../core/config.ts";
import { ToolRegistry, errText } from "../tools/registry.ts";

import { HookBus } from "./hooks.ts";
import { createHost, raceTimeout } from "./host.ts";
import type { ExtCommandTable } from "../core/commands.ts";
import {
  API_VERSION,
  SETUP_TIMEOUT_MS,
  type ArnessHost,
  type ConfigReader,
  type ConfigValue,
  type ExtManifest,
  type ExtensionSetup,
} from "./types.ts";

export interface LoaderOptions {
  bundledDir: string;
  userDir: string;
  registry: ToolRegistry;
  commands: ExtCommandTable;
  builtinCommands: readonly string[];
  bus: HookBus;
  config: ArnessConfig;
  sessionId: string;
  log: (msg: string) => void;
}

export interface ExtRecord {
  name: string;
  version: string;
  dir: string;
}

export interface LoadSummary {
  loaded: string[];
  skipped: { name: string; reason: string }[];
}

/**
 * Owner-scoped config reader. Extensions see only their own namespace plus a
 * short list of display-safe globals — never keys, tokens, or siblings'
 * sections. A broad reader here once exposed live apiKeys to any extension
 * that asked, exfiltratable through tool output or sockets, and --print-config
 * redaction does not cover that path.
 */
const SAFE_CONFIG_KEYS = new Set(["model", "theme.mode"]);

function configReader(config: ArnessConfig, owner: string): ConfigReader {
  // SAFETY: ArnessConfig is a plain JSON-shaped object; the reader only
  // traverses own properties along a dotted path and returns the leaf found.
  const root = config as unknown as Record<string, ConfigValue>;
  const prefix = `${owner}.`;
  return {
    get(key: string): ConfigValue {
      if (
        key !== owner &&
        !key.startsWith(prefix) &&
        !SAFE_CONFIG_KEYS.has(key)
      )
        return undefined;
      const parts = key.split(".");
      let cur: ConfigValue = root;
      for (const p of parts) {
        if (typeof cur !== "object" || cur === null || Array.isArray(cur))
          return undefined;
        cur = cur[p];
      }
      return cur;
    },
  };
}

function readManifest(text: string, dir: string): ExtManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`bad extension.json in ${dir}: not JSON`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(
      `bad extension.json in ${dir}: top level must be an object`,
    );
  }
  return raw as ExtManifest;
}

/** Numeric-major compare: "2" > "1", "10" > "2". Non-numeric means skip. */
function apiTooNew(minApiVersion: string | undefined): boolean {
  if (minApiVersion === undefined) return false;
  const want = Number(minApiVersion.split(".")[0]);
  const have = Number(API_VERSION);
  if (!Number.isFinite(want)) return true;
  return want > have;
}

export class ExtensionLoader {
  #opts: LoaderOptions;
  #records = new Map<string, ExtRecord>();
  #revokes = new Map<string, () => void>();
  #done = false;

  constructor(opts: LoaderOptions) {
    this.#opts = opts;
    opts.bus.onOwnerFailed = (owner, where) => this.disable(owner, where);
    // A veto is allowed, so unlike a failure it must be visible every time:
    // silent veto-all would read as a broken model instead of a guard.
    opts.bus.onVeto = (owner, tool) =>
      this.#opts.log(`[ext] veto: ${owner} blocked ${tool}`);
  }

  list(): ExtRecord[] {
    return [...this.#records.values()];
  }

  get commands(): ExtCommandTable {
    return this.#opts.commands;
  }

  disable(owner: string, reason: string): void {
    if (!this.#records.has(owner)) return;
    this.#records.delete(owner);
    try {
      this.#revokes.get(owner)?.();
    } catch {
      // revoke is idempotent and best-effort; the turn matters, not the error
    }
    this.#revokes.delete(owner);
    this.#opts.log(`[ext] disabled ${owner}: ${reason}`);
  }

  async load(): Promise<LoadSummary> {
    const summary: LoadSummary = { loaded: [], skipped: [] };
    if (this.#done) return summary;
    this.#done = true;
    for (const dir of await this.#scan()) {
      const name = dir.name;
      if (this.#records.has(name)) {
        this.#warn(`skipped ${name}: duplicate extension name (first wins)`);
        summary.skipped.push({ name, reason: "duplicate" });
        continue;
      }
      const res = await this.#loadOne(dir.dir, name);
      if (typeof res === "string") {
        summary.skipped.push({ name, reason: res });
      } else {
        this.#records.set(name, res);
        summary.loaded.push(name);
      }
    }
    return summary;
  }

  async #scan(): Promise<{ dir: string; name: string }[]> {
    const out: { dir: string; name: string }[] = [];
    for (const root of [this.#opts.bundledDir, this.#opts.userDir]) {
      let entries;
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch {
        continue; // unreadable dir skips it
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const hasModule = await readFile(
          join(root, e.name, "index.ts"),
          "utf8",
        ).then(
          () => true,
          () => false,
        );
        if (hasModule) out.push({ dir: join(root, e.name), name: e.name });
      }
    }
    return out;
  }

  /** Returns the record, or the skip reason. Never throws. */
  async #loadOne(dir: string, dirName: string): Promise<ExtRecord | string> {
    let manifest: ExtManifest = {};
    try {
      manifest = readManifest(
        await readFile(join(dir, "extension.json"), "utf8"),
        dir,
      );
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") {
        this.#warn(`skipped ${dirName}: ${errText(err)}`);
        return "bad-manifest";
      }
    }
    const name = manifest.name ?? dirName;
    if (this.#records.has(name)) {
      this.#warn(`skipped ${name}: duplicate extension name (first wins)`);
      return "duplicate";
    }
    if (apiTooNew(manifest.minApiVersion)) {
      this.#warn(
        `skipped ${name}: needs api ${manifest.minApiVersion}, host is ${API_VERSION}`,
      );
      return "version";
    }
    let mod: Record<string, unknown>;
    try {
      mod = (await import(pathToFileURL(join(dir, "index.ts")).href)) as Record<
        string,
        unknown
      >;
    } catch (err) {
      this.#warn(`skipped ${name}: import failed: ${errText(err)}`);
      return "import";
    }
    const setup = mod.default as ExtensionSetup | undefined;
    if (typeof setup !== "function") {
      this.#warn(`skipped ${name}: no default setup export`);
      return "no-setup";
    }
    const host = this.#hostFor(name);
    const raced = await raceTimeout(
      Promise.resolve().then(() => setup(host.host)),
      SETUP_TIMEOUT_MS,
    ).catch((err: unknown) => ({
      done: false as const,
      setupError: errText(err),
    }));
    if (!raced.done) {
      host.revoke();
      const why =
        "setupError" in raced
          ? raced.setupError
          : `setup timed out after ${SETUP_TIMEOUT_MS}ms`;
      this.#warn(`skipped ${name}: ${why}`);
      return "setup";
    }
    this.#revokes.set(name, host.revoke);
    return { name, version: manifest.version ?? "0.0.0", dir };
  }

  #hostFor(name: string): { host: ArnessHost; revoke: () => void } {
    const o = this.#opts;
    return createHost({
      owner: name,
      registry: o.registry,
      commands: o.commands,
      builtinCommands: o.builtinCommands,
      hooks: o.bus,
      config: configReader(o.config, name),
      cwd: o.config.cwd,
      sessionId: o.sessionId,
      log: (msg) => o.log(`[ext:${name}] ${msg}`),
      disable: (owner, reason) => this.disable(owner, reason),
    });
  }

  #warn(msg: string): void {
    this.#opts.log(`[ext] ${msg}`);
  }
}

export function createRegistry(): ToolRegistry {
  return new ToolRegistry();
}
