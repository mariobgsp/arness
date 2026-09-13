/**
 * Todo list capability. Core-born, not an extension: the discipline it enforces
 * (split the work, one thing in flight, verify before completing) is part of how
 * this harness is meant to operate, not an optional add-on.
 *
 * State lives in the append-only session log as a `note` event carrying a
 * snapshot, replayed on start. That buys three things for free: durability
 * without a second store, fork-awareness (eventsOf walks the branch chain), and
 * an audit trail of what was claimed versus done.
 *
 * The list is returned in TOOL RESULTS and never injected into the system
 * prompt. Injecting it would change the cached prefix on every status change and
 * cost more than it saves; tool results are appended conversation, which is
 * cache-safe by construction.
 */

import {
  errText,
  type Tool,
  type ToolContext,
  type ToolOutcome,
  type ToolRegistry,
} from "../tools/registry.ts";
import type { Session } from "../core/session.ts";

export const STATUSES = ["pending", "in_progress", "completed"] as const;
export type TodoStatus = (typeof STATUSES)[number] | "deleted";

export interface TodoItem {
  id: number;
  subject: string;
  description: string;
  status: TodoStatus;
  owner: string | null;
  activeForm: string | null;
  blockedBy: number[];
  /** Free-form bag for callers that need to hang their own fields off a task;
   *  never interpreted here. */
  metadata?: Record<string, unknown>;
}

export interface TodoState {
  items: TodoItem[];
  nextId: number;
}

export interface TodoManager {
  stop(): void;
  /** Current list; a live view for the guard and other readers. */
  snapshot(): TodoState;
}

const NOTE_KIND = "todo";

function emptyState(): TodoState {
  return { items: [], nextId: 1 };
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/** A status the list can hold, or null if it is not one. */
export function parseStatus(v: unknown): TodoStatus | null {
  if (v === "deleted") return "deleted";
  return STATUSES.includes(v as (typeof STATUSES)[number])
    ? (v as TodoStatus)
    : null;
}

function live(state: TodoState): TodoItem[] {
  return state.items.filter((i) => i.status !== "deleted");
}

function blockers(state: TodoState, item: TodoItem): TodoItem[] {
  const byId = new Map(state.items.map((i) => [i.id, i]));
  return item.blockedBy
    .map((id) => byId.get(id))
    .filter((b): b is TodoItem => b !== undefined && b.status !== "completed");
}

const MARK: Record<TodoStatus, string> = {
  pending: "[ ]",
  in_progress: "[~]",
  completed: "[x]",
  deleted: "[-]",
};

/** The list as the model sees it. Deleted rows stay hidden unless asked for. */
export function renderList(
  state: TodoState,
  opts: { includeDeleted?: boolean } = {},
): string {
  const rows = opts.includeDeleted
    ? state.items
    : state.items.filter((i) => i.status !== "deleted");
  if (rows.length === 0) return "todo list is empty";
  const done = rows.filter((i) => i.status === "completed").length;
  const total = rows.filter((i) => i.status !== "deleted").length;
  const lines = rows.map((i) => {
    const bits: string[] = [`${MARK[i.status]} ${i.id}. ${i.subject}`];
    if (i.activeForm !== null && i.status === "in_progress")
      bits.push(`(doing: ${i.activeForm})`);
    if (i.owner !== null) bits.push(`@${i.owner}`);
    const blocked = state.items
      .filter((b) => i.blockedBy.includes(b.id) && b.status !== "completed")
      .map((b) => b.id);
    if (blocked.length > 0) bits.push(`blocked by ${blocked.join(",")}`);
    if (i.description !== "") bits.push(`— ${i.description}`);
    return bits.join(" ");
  });
  // The next actionable item is the single most useful line for a model that
  // has lost the thread; name it rather than making it re-derive the graph.
  const next = live(state).find(
    (i) => i.status === "pending" && blockers(state, i).length === 0,
  );
  return [
    `todo ${done}/${total} completed`,
    ...lines,
    ...(next ? [`next: ${next.id}. ${next.subject}`] : []),
  ].join("\n");
}

export interface MutationResult {
  state: TodoState;
  error?: string;
  note?: string;
}

/** Add an item. Pure: returns the next state or an error, never throws. */
export function addItem(
  state: TodoState,
  args: Record<string, unknown>,
): MutationResult {
  const subject = typeof args.subject === "string" ? args.subject.trim() : "";
  if (subject === "") return { state, error: "subject is required" };
  const byId = new Set(state.items.map((i) => i.id));
  const rawBlocked = Array.isArray(args.blockedBy) ? args.blockedBy : [];
  const blockedBy: number[] = [];
  for (const b of rawBlocked) {
    if (typeof b !== "number" || !Number.isInteger(b) || !byId.has(b))
      return { state, error: `blockedBy ${String(b)} is not an existing id` };
    blockedBy.push(b);
  }
  const item: TodoItem = {
    id: state.nextId,
    subject,
    description: typeof args.description === "string" ? args.description : "",
    status: "pending",
    owner: typeof args.owner === "string" ? args.owner : null,
    activeForm: typeof args.activeForm === "string" ? args.activeForm : null,
    blockedBy,
    ...(isRecord(args.metadata) ? { metadata: { ...args.metadata } } : {}),
  };
  return {
    state: { items: [...state.items, item], nextId: state.nextId + 1 },
    note: `added ${item.id}`,
  };
}

/**
 * Update an item. Enforces the invariants that make the list trustworthy:
 * one thing in flight, nothing starts while blocked, nothing completes while
 * blocked, and ids and statuses are validated rather than coerced.
 */
export function updateItem(
  state: TodoState,
  args: Record<string, unknown>,
): MutationResult {
  const id = args.id;
  if (typeof id !== "number" || !Number.isInteger(id))
    return { state, error: "id must be an integer" };
  const idx = state.items.findIndex((i) => i.id === id);
  if (idx < 0) return { state, error: `no todo with id ${id}` };
  const cur = state.items[idx] as TodoItem;
  const next: TodoItem = { ...cur };
  const notes: string[] = [];

  if (args.status !== undefined) {
    const status = parseStatus(args.status);
    if (status === null)
      return {
        state,
        error: `status must be one of ${[...STATUSES, "deleted"].join(", ")}`,
      };
    if (status === "in_progress") {
      const blocked = blockers(state, cur);
      if (blocked.length > 0)
        return {
          state,
          error: `cannot start ${id}: blocked by ${blocked.map((b) => b.id).join(", ")}`,
        };
    }
    if (status === "completed") {
      const blocked = blockers(state, cur);
      if (blocked.length > 0)
        return {
          state,
          error: `cannot complete ${id}: blocked by ${blocked.map((b) => b.id).join(", ")}`,
        };
    }
    next.status = status;
  }
  if (typeof args.subject === "string") next.subject = args.subject;
  if (typeof args.description === "string") next.description = args.description;
  if (typeof args.owner === "string") next.owner = args.owner;
  if (typeof args.activeForm === "string") next.activeForm = args.activeForm;
  // Additive: a metadata patch extends the bag rather than replacing it.
  if (isRecord(args.metadata))
    next.metadata = { ...(next.metadata ?? {}), ...args.metadata };
  const byId = new Set(state.items.map((i) => i.id));
  for (const key of ["addBlockedBy", "removeBlockedBy"] as const) {
    const list = args[key];
    if (list === undefined) continue;
    if (!Array.isArray(list))
      return { state, error: `${key} must be an array` };
    for (const b of list) {
      if (typeof b !== "number" || !byId.has(b))
        return { state, error: `${key} ${String(b)} is not an existing id` };
      if (b === id) return { state, error: `task ${id} cannot block itself` };
    }
    const set = new Set(next.blockedBy);
    for (const b of list as number[]) {
      if (key === "addBlockedBy") set.add(b);
      else set.delete(b);
    }
    next.blockedBy = [...set].sort((a, b) => a - b);
  }

  const items = [...state.items];
  items[idx] = next;
  // Exactly one in progress: starting something else parks the previous one
  // rather than silently having two "current" tasks.
  if (next.status === "in_progress") {
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i] as TodoItem;
      if (it.id !== id && it.status === "in_progress") {
        items[i] = { ...it, status: "pending" };
        notes.push(`parked ${it.id}`);
      }
    }
  }
  return {
    state: { items, nextId: state.nextId },
    ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
  };
}

export function deleteItem(
  state: TodoState,
  args: Record<string, unknown>,
): MutationResult {
  const id = args.id;
  if (typeof id !== "number" || !Number.isInteger(id))
    return { state, error: "id must be an integer" };
  const idx = state.items.findIndex((i) => i.id === id);
  if (idx < 0) return { state, error: `no todo with id ${id}` };
  const items = [...state.items];
  // Tombstone, not erasure: the log is append-only and so is the list's memory.
  items[idx] = { ...(items[idx] as TodoItem), status: "deleted" };
  return { state: { items, nextId: state.nextId }, note: `deleted ${id}` };
}

export function clearItems(state: TodoState): MutationResult {
  const items = state.items.map((i) => ({ ...i, status: "deleted" as const }));
  return { state: { items, nextId: state.nextId }, note: "cleared" };
}

/** Replay the newest snapshot from the branch's events. */
export function restoreTodo(
  events: readonly { kind: string; data: Record<string, unknown> }[],
): TodoState {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.kind !== "note") continue;
    const data = e.data;
    if (data.kind !== NOTE_KIND) continue;
    const snap = data.snapshot;
    if (!isRecord(snap) || !Array.isArray(snap.items)) continue;
    const items: TodoItem[] = [];
    for (const raw of snap.items) {
      if (!isRecord(raw)) continue;
      const status = parseStatus(raw.status) ?? "pending";
      items.push({
        id: typeof raw.id === "number" ? raw.id : items.length + 1,
        subject: typeof raw.subject === "string" ? raw.subject : "",
        description: typeof raw.description === "string" ? raw.description : "",
        status,
        owner: typeof raw.owner === "string" ? raw.owner : null,
        activeForm: typeof raw.activeForm === "string" ? raw.activeForm : null,
        blockedBy: Array.isArray(raw.blockedBy)
          ? raw.blockedBy.filter((b): b is number => typeof b === "number")
          : [],
        ...(isRecord(raw.metadata) ? { metadata: { ...raw.metadata } } : {}),
      });
    }
    return {
      items,
      nextId: typeof snap.nextId === "number" ? snap.nextId : items.length + 1,
    };
  }
  return emptyState();
}

function schema(
  properties: Record<string, unknown>,
  required: string[],
): {
  type: "object";
  properties: Record<string, unknown>;
  required: string[];
  additionalProperties: false;
} {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  } as never;
}

export function startTodoCapability(
  session: Session,
  registry: ToolRegistry,
): TodoManager {
  let state = restoreTodo(session.eventsOf());

  const persist = async (): Promise<void> => {
    await session.appendEvent("note", { kind: NOTE_KIND, snapshot: state });
  };

  const withMutation = async (result: MutationResult): Promise<ToolOutcome> => {
    if (result.error !== undefined)
      return { ok: false, output: `todo failed: ${result.error}` };
    state = result.state;
    try {
      await persist();
    } catch (err) {
      // The list still works in memory; say the log did not take it rather than
      // pretending it is durable.
      return {
        ok: true,
        output: `${renderList(state)}\n(warning: not persisted: ${errText(err)})`,
      };
    }
    return {
      ok: true,
      output: renderList(state),
      ...(result.note === undefined ? {} : { meta: { note: result.note } }),
    };
  };

  const tools: Tool[] = [
    {
      name: "todo_list",
      description:
        "List the task list with statuses, blockers, and the next actionable item.",
      source: "capability",
      parameters: schema(
        {
          includeDeleted: {
            type: "boolean",
            description: "also show deleted (tombstoned) items",
          },
        },
        [],
      ) as never,
      run: async (args, _ctx: ToolContext): Promise<ToolOutcome> => ({
        ok: true,
        output: renderList(state, {
          includeDeleted: args.includeDeleted === true,
        }),
      }),
    },
    {
      name: "todo_add",
      description:
        "Add a task. Use for any request with three or more steps: one task per verifiable step.",
      source: "capability",
      parameters: schema(
        {
          subject: { type: "string", description: "short imperative subject" },
          description: { type: "string", description: "long-form detail" },
          owner: { type: "string", description: "agent or person assigned" },
          activeForm: {
            type: "string",
            description: "present-continuous label shown while in progress",
          },
          blockedBy: {
            type: "array",
            items: { type: "number" },
            description: "ids that must complete first",
          },
          metadata: {
            type: "object",
            description: "free-form bag of caller-defined fields",
          },
        },
        ["subject"],
      ) as never,
      run: async (args) => withMutation(addItem(state, args)),
    },
    {
      name: "todo_update",
      description:
        "Update a task: status (pending|in_progress|completed|deleted), subject, owner, or blockers. Enforces one task in progress and refuses to start or complete a blocked task.",
      source: "capability",
      parameters: schema(
        {
          id: { type: "number", description: "task id" },
          status: {
            type: "string",
            enum: ["pending", "in_progress", "completed", "deleted"],
          },
          subject: { type: "string" },
          description: { type: "string" },
          owner: { type: "string" },
          activeForm: { type: "string" },
          addBlockedBy: { type: "array", items: { type: "number" } },
          removeBlockedBy: { type: "array", items: { type: "number" } },
          metadata: {
            type: "object",
            description: "merge into the task's metadata bag",
          },
        },
        ["id"],
      ) as never,
      run: async (args) => withMutation(updateItem(state, args)),
    },
    {
      name: "todo_delete",
      description:
        "Tombstone a task. It stays in the log, hidden from the list.",
      source: "capability",
      parameters: schema({ id: { type: "number", description: "task id" } }, [
        "id",
      ]) as never,
      run: async (args) => withMutation(deleteItem(state, args)),
    },
    {
      name: "todo_get",
      description: "Show one task by id, including its metadata bag.",
      source: "capability",
      parameters: schema({ id: { type: "number", description: "task id" } }, [
        "id",
      ]) as never,
      run: async (args: Record<string, unknown>): Promise<ToolOutcome> => {
        const id = args.id;
        const item =
          typeof id === "number"
            ? state.items.find((i) => i.id === id)
            : undefined;
        if (item === undefined)
          return {
            ok: false,
            output: `todo failed: no todo with id ${String(id)}`,
          };
        return { ok: true, output: JSON.stringify(item, null, 2) };
      },
    },
    {
      name: "todo_clear",
      description: "Tombstone every task in the list.",
      source: "capability",
      parameters: schema({}, []) as never,
      run: async () => withMutation(clearItems(state)),
    },
  ];

  for (const tool of tools) registry.register(tool);

  return {
    stop(): void {
      for (const tool of tools) registry.unregister(tool.name);
    },
    snapshot(): TodoState {
      return state;
    },
  };
}
