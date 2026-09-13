/**
 * Enforcement half of the todo capability: refuse to start work before the list
 * exists, refuse to finish while it is unfinished.
 *
 * Opt-in by construction. When `todo.guard` is false the module registers no
 * tools and installs no hook, so a plain run's tool list and prompt are
 * byte-identical to one without this module. When it is true it adds the
 * `crew_open`/`crew_close` bracket and one `before_tool` hook.
 *
 * FAIL OPEN, always. The hook rides the same veto contract as every extension
 * (bounded, throw/timeout allows the call), and the guard body catches its own
 * errors too, so a bug in here can never brick a turn.
 *
 * Read-only tools are never blocked, and neither are the tools that exist to
 * satisfy the guard (`todo_*`, `crew_*`). Blocking those would deadlock the
 * model against the very list it is being told to create.
 */

import type { TodoItem, TodoManager } from "./todo.ts";
import { renderList } from "./todo.ts";
import type { Tool, ToolOutcome, ToolRegistry } from "../tools/registry.ts";

/** Recon answers, never work: pure Q&A and exploration must keep working. */
const READ_ONLY = new Set(["read", "grep", "find", "ls"]);

function isExempt(name: string): boolean {
  return (
    READ_ONLY.has(name) ||
    name.startsWith("lsp_") ||
    name.startsWith("todo_") ||
    name.startsWith("crew_")
  );
}

/** The slice of the hook bus this module needs. Structural on purpose: core
 *  capabilities never import `src/ext/`. */
export interface TodoGuardHookSink {
  add(
    owner: string,
    name: "turn_start" | "before_tool",
    fn: (payload: Record<string, unknown>) => unknown,
  ): void;
}

export interface TodoGuardHook {
  /** Reset the once-per-turn nudge. */
  turnStart(): void;
  /** The veto, or undefined to allow. Never throws. */
  beforeTool(
    payload: Record<string, unknown>,
  ): { veto: true; reason: string } | undefined;
}

/** The nudge itself. Refuses the FIRST non-exempt tool call of a turn while the
 *  list is empty, then stands down for the rest of the turn: one nudge, never a
 *  wall. Every failure returns allow. */
export function createTodoGuard(
  armed: boolean,
  items: () => readonly TodoItem[],
): TodoGuardHook {
  let nudged = false;
  return {
    turnStart(): void {
      nudged = false;
    },
    beforeTool(payload) {
      try {
        if (!armed || nudged) return undefined;
        const name = typeof payload.name === "string" ? payload.name : "";
        if (name === "" || isExempt(name)) return undefined;
        if (items().some((i) => i.status !== "deleted")) return undefined;
        nudged = true;
        return {
          veto: true,
          reason:
            `todo guard: ${name} is blocked because the task list is empty. ` +
            "Call todo_add to create a task per step first, then retry.",
        };
      } catch {
        return undefined; // fail open: broken state must never block a call
      }
    },
  };
}

export interface TodoCounts {
  pending: number;
  in_progress: number;
  completed: number;
}

export function countTodos(items: readonly TodoItem[]): TodoCounts {
  const live = items.filter((i) => i.status !== "deleted");
  return {
    pending: live.filter((i) => i.status === "pending").length,
    in_progress: live.filter((i) => i.status === "in_progress").length,
    completed: live.filter((i) => i.status === "completed").length,
  };
}

function schema(): {
  type: "object";
  properties: Record<string, unknown>;
  required: string[];
  additionalProperties: false;
} {
  return {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  } as never;
}

export interface TodoGuardManager {
  stop(): void;
}

/**
 * When armed, register the close-out bracket and (if a bus is present) the
 * before_tool guard. When not armed, do nothing at all: no tool, no hook.
 */
export function startTodoGuard(
  armed: boolean,
  todo: TodoManager,
  registry: ToolRegistry,
  sink: TodoGuardHookSink | null,
): TodoGuardManager {
  if (!armed) return { stop(): void {} };

  const tools: Tool[] = [
    {
      name: "crew_open",
      description:
        "Open a work session: report the task list and its pending/in_progress/completed counts.",
      source: "capability",
      parameters: schema() as never,
      run: async (): Promise<ToolOutcome> => {
        const state = todo.snapshot();
        const c = countTodos(state.items);
        return {
          ok: true,
          output:
            `${renderList(state)}\n` +
            `counts: ${c.pending} pending, ${c.in_progress} in_progress, ${c.completed} completed`,
        };
      },
    },
    {
      name: "crew_close",
      description:
        "Close the work session. Refuses while any task is pending or in progress, naming the ids that remain.",
      source: "capability",
      parameters: schema() as never,
      run: async (): Promise<ToolOutcome> => {
        const unfinished = todo
          .snapshot()
          .items.filter(
            (i) => i.status === "pending" || i.status === "in_progress",
          );
        if (unfinished.length > 0) {
          return {
            ok: false,
            output:
              `cannot close: ${unfinished.length} unfinished task(s): ` +
              unfinished.map((i) => `${i.id} (${i.status})`).join(", "),
          };
        }
        return { ok: true, output: "crew closed: every task is completed" };
      },
    },
  ];
  for (const tool of tools) registry.register(tool);

  if (sink !== null) {
    const hook = createTodoGuard(true, () => todo.snapshot().items);
    sink.add("todo-guard", "turn_start", () => hook.turnStart());
    sink.add("todo-guard", "before_tool", (p) => hook.beforeTool(p));
  }

  return {
    stop(): void {
      for (const tool of tools) registry.unregister(tool.name);
    },
  };
}
