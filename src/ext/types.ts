/**
 * Extension contract types. The only stable public seam: additive-only within
 * major "1" — new methods, hooks and optional fields only, never renames.
 */

import { dirname, join } from "node:path";

import type { ExtCommandContext, ExtCommandOutcome } from "../core/commands.ts";
import type {
 ToolContext,
 ToolOutcome,
 ToolSchema,
} from "../tools/registry.ts";

export const API_VERSION = "1";

export const SETUP_TIMEOUT_MS = 3000;
export const STREAM_HOOK_TIMEOUT_MS = 500;
export const BEFORE_TOOL_TIMEOUT_MS = 500;
export const AFTER_TOOL_TIMEOUT_MS = 1000;
export const LIFECYCLE_HOOK_TIMEOUT_MS = 1000;
export const TOOL_TIMEOUT_MS = 10_000;

export type HookName =
 | "session_start"
 | "session_end"
 | "turn_start"
 | "turn_end"
 | "before_tool"
 | "after_tool"
 | "stream_delta";

export const HOOK_NAMES: readonly HookName[] = [
 "session_start",
 "session_end",
 "turn_start",
 "turn_end",
 "before_tool",
 "after_tool",
 "stream_delta",
];

export interface HookResult {
 veto?: boolean;
 reason?: string;
}

export type HookHandler = (
 payload: Record<string, unknown>,
) => HookResult | void | Promise<HookResult | void>;

export type CommandContext = ExtCommandContext;

export type CommandOutcome = ExtCommandOutcome;

export type CommandHandler = (
 argv: string[],
 ctx: CommandContext,
) => Promise<CommandOutcome>;

export interface ToolDef {
 name: string;
 description: string;
 parameters: ToolSchema;
 run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutcome>;
}

export interface CommandDef {
 name: string;
 description: string;
 handler: CommandHandler;
}

/** Config values are JSON-shaped; callers narrow what they read. */
export type ConfigValue =
 | string
 | number
 | boolean
 | null
 | undefined
 | ConfigValue[]
 | { [key: string]: ConfigValue };

export interface ConfigReader {
 get(key: string): ConfigValue;
}

export interface ArnessHost {
 apiVersion: "1";
 log(msg: string): void;
 config: ConfigReader;
 cwd: string;
 sessionId: string;
 registerTool(def: ToolDef): void;
 registerCommand(def: CommandDef): void;
 on(name: HookName, fn: HookHandler): void;
}

export type ExtensionSetup = (host: ArnessHost) => Promise<void> | void;

export interface ExtManifest {
 name?: string;
 version?: string;
 minApiVersion?: string;
}

export function bundledExtensionsDir(cwd: string): string {
  // Compiled binary: extensions live beside the executable (the installer
  // copies them there); dev runs keep the repo-local ./extensions/.
  if (import.meta.url.includes("$bunfs"))
    return join(dirname(process.execPath), "extensions");
  return join(cwd, "extensions");
}

export function userExtensionsDir(configDir: string): string {
 return join(configDir, "extensions");
}

export type { ToolContext, ToolOutcome, ToolSchema };
