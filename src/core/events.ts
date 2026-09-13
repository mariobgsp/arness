/**
 * Events — the only thing ever written. Immutable, append-only, replayable.
 * This module knows nothing of messages, providers, tools, optimizer or tui.
 */

import { randomBytes } from "node:crypto";

export type KnownEventKind =
  | "user_message"
  | "assistant_message"
  | "tool_call"
  | "tool_result"
  | "usage"
  | "fork"
  | "branch_switch"
  | "note"
  | "error";

/** Readers tolerate kinds this build has never heard of (schema lock-in guard),
 *  so an Event carries `KnownEventKind | (string & {})` rather than a closed union. */
export type EventKind = KnownEventKind | (string & {});

export interface Event {
  id: string;
  /** 1-based position in the log; the branch table replays in this order. */
  seq: number;
  /** ISO-8601. The log's clock, never the optimizer's. */
  ts: string;
  kind: EventKind;
  /** Branch this event was appended on. Controls events record their source. */
  branch: string;
  data: Record<string, unknown>;
}

export function newId(): string {
  return randomBytes(6).toString("hex");
}

export interface CreateEventInput {
  kind: EventKind;
  data: Record<string, unknown>;
  seq: number;
  branch: string;
  id?: string;
  ts?: string;
}

export function createEvent(input: CreateEventInput): Event {
  return {
    id: input.id ?? newId(),
    seq: input.seq,
    ts: input.ts ?? new Date().toISOString(),
    kind: input.kind,
    branch: input.branch,
    data: input.data,
  };
}

/** Branch-table controls: recorded in the log, owned by no branch's content. */
export function isControlKind(kind: string): boolean {
  return kind === "fork" || kind === "branch_switch";
}

export function isEvent(x: unknown): x is Event {
  if (typeof x !== "object" || x === null) return false;
  const e = x as {
    id?: unknown;
    seq?: unknown;
    kind?: unknown;
    data?: unknown;
  };
  return (
    typeof e.id === "string" &&
    typeof e.seq === "number" &&
    typeof e.kind === "string" &&
    typeof e.data === "object" &&
    e.data !== null
  );
}

export function readStr(
  data: Record<string, unknown>,
  key: string,
): string | null {
  const v = data[key];
  return typeof v === "string" ? v : null;
}

export function readNum(
  data: Record<string, unknown>,
  key: string,
): number | null {
  const v = data[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
