/**
 * Host: the object extensions receive. Registration goes through the host
 * only; every registration is attributed to its owner so a throwing setup
 * rolls back cleanly and a failing hook/tool/command disables its owner.
 *
 * Note: `config.get` returns `unknown` on purpose — the plan's surface is
 * `get(key: string): unknown`, and each caller narrows what it reads.
 */

import {
  ToolRegistry,
  errText,
  type ToolContext,
  type ToolOutcome,
} from "../tools/registry.ts";
import type { ExtCommandRecord, ExtCommandTable } from "../core/commands.ts";

import {
  API_VERSION,
  HOOK_NAMES,
  TOOL_TIMEOUT_MS,
  type ArnessHost,
  type CommandDef,
  type ConfigReader,
  type HookHandler,
  type HookName,
  type ToolDef,
} from "./types.ts";

export type CommandRecord = ExtCommandRecord;

export interface HookSink {
  add(owner: string, name: HookName, fn: HookHandler): void;
  removeOwner(owner: string): void;
}

export interface HostDeps {
  owner: string;
  registry: ToolRegistry;
  commands: ExtCommandTable;
  /** Builtin slash names with leading slash, e.g. "/help". */
  builtinCommands: readonly string[];
  hooks: HookSink;
  config: ConfigReader;
  cwd: string;
  sessionId: string;
  log: (msg: string) => void;
  /** Called when this owner's tool/command fails at runtime. */
  disable: (owner: string, reason: string) => void;
}

export interface HostHandle {
  host: ArnessHost;
  /** Unregister everything this owner registered. Idempotent. */
  revoke(): void;
}

export type RaceResult<T> = { done: true; value: T } | { done: false };

/** Bounded wait. A lost race leaves the loser running — same-process trust
 *  model, so the timeout bounds the turn, not the work. */
export function raceTimeout<T>(
  work: Promise<T>,
  ms: number,
): Promise<RaceResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<RaceResult<T>>((resolve) => {
    timer = setTimeout(() => resolve({ done: false }), ms);
  });
  return Promise.race([
    work.then(
      (value): RaceResult<T> => ({ done: true, value }),
      (err: unknown): RaceResult<T> => {
        throw err;
      },
    ),
    timeout,
  ]).finally(() => clearTimeout(timer));
}

export function createHost(deps: HostDeps): HostHandle {
  const tools: string[] = [];
  const commandNames: string[] = [];
  let revoked = false;

  function revoke(): void {
    if (revoked) return;
    revoked = true;
    for (const name of tools) {
      if (deps.registry.get(name)?.source === "extension") {
        deps.registry.unregister(name);
      }
    }
    for (const name of commandNames) {
      if (deps.commands.get(name)?.owner === deps.owner) {
        deps.commands.delete(name);
      }
    }
    deps.hooks.removeOwner(deps.owner);
  }

  function registerTool(def: ToolDef): void {
    if (revoked) throw new Error(`extension ${deps.owner} is disabled`);
    if (!def || typeof def.name !== "string" || typeof def.run !== "function") {
      throw new Error(`extension ${deps.owner}: bad tool definition`);
    }
    const owner = deps.owner;
    const wrapped = async (
      args: Record<string, unknown>,
      ctx: ToolContext,
    ): Promise<ToolOutcome> => {
      let outcome: RaceResult<ToolOutcome>;
      try {
        outcome = await raceTimeout(
          Promise.resolve().then(() => def.run(args, ctx)),
          TOOL_TIMEOUT_MS,
        );
      } catch (err) {
        deps.disable(owner, `tool ${def.name} threw: ${errText(err)}`);
        return { ok: false, output: `${def.name} failed: ${errText(err)}` };
      }
      if (!outcome.done) {
        deps.disable(owner, `tool ${def.name} timed out`);
        // The loser keeps running in the background (spawns, writes, sockets
        // can still land after disable). Name it so a later mystery mutation
        // has a suspect, not a ghost.
        deps.log(
          `[ext:${owner}] tool ${def.name} timed out after ${TOOL_TIMEOUT_MS}ms; disabled, but its run may still complete in the background`,
        );
        return {
          ok: false,
          output: `${def.name} timed out after ${TOOL_TIMEOUT_MS}ms`,
        };
      }
      return outcome.value;
    };
    // Registry validates the name and rejects duplicates (core, capability or
    // sibling): the throw fails this extension's setup, nothing is shadowed.
    deps.registry.register({
      name: def.name,
      description: def.description,
      parameters: def.parameters,
      source: "extension",
      run: wrapped,
    });
    tools.push(def.name);
  }

  function registerCommand(def: CommandDef): void {
    if (revoked) throw new Error(`extension ${deps.owner} is disabled`);
    if (
      !def ||
      typeof def.name !== "string" ||
      typeof def.handler !== "function"
    ) {
      throw new Error(`extension ${deps.owner}: bad command definition`);
    }
    if (!/^[a-z0-9_-]+$/.test(def.name)) {
      throw new Error(
        `extension ${deps.owner}: bad command name "${def.name}" ([a-z0-9_-]+, no leading slash)`,
      );
    }
    if (deps.builtinCommands.includes(`/${def.name}`)) {
      throw new Error(
        `extension ${deps.owner}: command /${def.name} collides with a builtin`,
      );
    }
    if (deps.commands.has(def.name)) {
      throw new Error(
        `extension ${deps.owner}: command /${def.name} collides with a sibling`,
      );
    }
    const owner = deps.owner;
    deps.commands.set(def.name, {
      description: def.description,
      owner,
      handler: async (argv, ctx) => {
        try {
          return await def.handler(argv, ctx);
        } catch (err) {
          deps.disable(owner, `command ${def.name} threw: ${errText(err)}`);
          return { ok: false, text: `/${def.name} failed: ${errText(err)}` };
        }
      },
    });
    commandNames.push(def.name);
  }

  function on(name: HookName, fn: HookHandler): void {
    if (revoked) throw new Error(`extension ${deps.owner} is disabled`);
    if (!HOOK_NAMES.includes(name)) {
      throw new Error(
        `extension ${deps.owner}: unknown hook "${String(name)}"`,
      );
    }
    if (typeof fn !== "function") {
      throw new Error(
        `extension ${deps.owner}: hook "${name}" needs a function`,
      );
    }
    deps.hooks.add(deps.owner, name, fn);
  }

  const host: ArnessHost = {
    apiVersion: "1",
    log: (msg: string) => deps.log(msg),
    config: deps.config,
    cwd: deps.cwd,
    sessionId: deps.sessionId,
    registerTool,
    registerCommand,
    on,
  };
  void API_VERSION;
  return { host, revoke };
}
