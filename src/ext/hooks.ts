/**
 * Hook bus: per-owner fan-out with per-hook timeouts. Every failure mode is
 * fail-open for the turn and fatal for the owner — a throw or timeout
 * reports the owner to `onOwnerFailed` (the loader disables it) and the turn
 * continues. Only `before_tool` can veto, and only with an explicit veto.
 */

import { errText } from "../tools/registry.ts";

import { raceTimeout } from "./host.ts";
import {
  AFTER_TOOL_TIMEOUT_MS,
  BEFORE_TOOL_TIMEOUT_MS,
  LIFECYCLE_HOOK_TIMEOUT_MS,
  STREAM_HOOK_TIMEOUT_MS,
  type HookHandler,
  type HookName,
  type HookResult,
} from "./types.ts";

export interface BeforeToolVerdict {
  veto: boolean;
  reason?: string;
}

interface Entry {
  owner: string;
  fn: HookHandler;
}

async function settle(
  entry: Entry,
  payload: Record<string, unknown>,
  ms: number,
): Promise<
  | { ok: true; value: HookResult | void }
  | { ok: false; owner: string; why: string }
> {
  let result: { done: true; value: HookResult | void } | { done: false };
  try {
    result = await raceTimeout(
      Promise.resolve().then(() => entry.fn(payload)),
      ms,
    );
  } catch (err) {
    return { ok: false, owner: entry.owner, why: String(errText(err)) };
  }
  if (!result.done) return { ok: false, owner: entry.owner, why: "timeout" };
  return { ok: true, value: result.value };
}

export class HookBus {
  #handlers = new Map<HookName, Entry[]>();
  onOwnerFailed: ((owner: string, where: string) => void) | null = null;
  /** Fired on every veto (vetoes are allowed, so unlike failures they need
   *  their own visibility or veto-all reads as a broken model). */
  onVeto: ((owner: string, tool: string) => void) | null = null;

  add(owner: string, name: HookName, fn: HookHandler): void {
    const list = this.#handlers.get(name) ?? [];
    list.push({ owner, fn });
    this.#handlers.set(name, list);
  }

  removeOwner(owner: string): void {
    for (const [name, list] of this.#handlers) {
      const kept = list.filter((e) => e.owner !== owner);
      if (kept.length === 0) this.#handlers.delete(name);
      else this.#handlers.set(name, kept);
    }
  }

  owners(): string[] {
    const out = new Set<string>();
    for (const list of this.#handlers.values()) {
      for (const e of list) out.add(e.owner);
    }
    return [...out];
  }

  #fail(owner: string, where: string, why: string): void {
    try {
      this.onOwnerFailed?.(owner, `${where} ${why}`);
    } catch {
      // reporting must never break the turn
    }
  }

  /** Observer fan-out (session/turn lifecycle). Awaited, bounded, fail-open. */
  async emit(name: HookName, payload: Record<string, unknown>): Promise<void> {
    const list = this.#handlers.get(name) ?? [];
    const done = await Promise.all(
      list.map((e) => settle(e, payload, LIFECYCLE_HOOK_TIMEOUT_MS)),
    );
    const failed = new Set<string>();
    for (const r of done) {
      if (!r.ok && !failed.has(r.owner)) {
        failed.add(r.owner);
        this.#fail(r.owner, name, r.why);
      }
    }
  }

  /** The sole veto gate. Timeout allows; only an explicit veto blocks. */
  async checkTool(name: string, args: unknown): Promise<BeforeToolVerdict> {
    const list = this.#handlers.get("before_tool") ?? [];
    const payload = { name, args: args as Record<string, unknown> };
    const done = await Promise.all(
      list.map((e) => settle(e, payload, BEFORE_TOOL_TIMEOUT_MS)),
    );
    const failed = new Set<string>();
    for (let i = 0; i < done.length; i++) {
      const r = done[i]!;
      const owner = list[i]?.owner ?? "unknown";
      if (!r.ok) {
        if (!failed.has(owner)) {
          failed.add(owner);
          this.#fail(owner, "before_tool", r.why);
        }
        continue;
      }
      if (r.value && typeof r.value === "object" && r.value.veto === true) {
        this.onVeto?.(owner, name);
        return {
          veto: true,
          ...(typeof r.value.reason === "string"
            ? { reason: r.value.reason }
            : {}),
        };
      }
    }
    return { veto: false };
  }

  /** Observer-only, after the result emit. Bounded, fail-open. */
  async noteTool(name: string, ok: boolean, output: string): Promise<void> {
    const list = this.#handlers.get("after_tool") ?? [];
    const done = await Promise.all(
      list.map((e) => settle(e, { name, ok, output }, AFTER_TOOL_TIMEOUT_MS)),
    );
    const failed = new Set<string>();
    for (const r of done) {
      if (!r.ok && !failed.has(r.owner)) {
        failed.add(r.owner);
        this.#fail(r.owner, "after_tool", r.why);
      }
    }
  }

  /** Observer-only fan-out that never blocks the stream: fire and forget. */
  noteStream(
    kind: "text" | "reasoning" | "tool_call",
    chars: number,
    atMs: number,
  ): void {
    const list = this.#handlers.get("stream_delta") ?? [];
    if (list.length === 0) return;
    const payload = { kind, chars, atMs };
    void Promise.all(
      list.map((e) => settle(e, payload, STREAM_HOOK_TIMEOUT_MS)),
    ).then((done) => {
      const failed = new Set<string>();
      for (const r of done) {
        if (!r.ok && !failed.has(r.owner)) {
          failed.add(r.owner);
          this.#fail(r.owner, "stream_delta", r.why);
        }
      }
    });
  }
}
