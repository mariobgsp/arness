/**
 * Session — one append-only JSONL log, plus the branch table derived from it.
 * The log IS the branch table: `fork` and `branch_switch` are Events, so replay
 * rebuilds every branch. No sidecar file that can drift.
 *
 * A fork copies nothing. A branch's events are its own run plus its parent's
 * chain up to the fork point.
 */

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  createEvent,
  isControlKind,
  isEvent,
  newId,
  readStr,
  type Event,
  type EventKind,
} from "./events.ts";

export interface Branch {
  id: string;
  headEventId: string | null;
  parentBranchId: string | null;
  forkedAtEventId: string | null;
}

export interface SessionState {
  id: string;
  path: string;
  cwd: string;
  events: Event[];
  branches: Map<string, Branch>;
  currentBranchId: string;
}

export interface Session {
  readonly id: string;
  readonly path: string;
  readonly cwd: string;
  readonly events: Event[];
  readonly branches: Map<string, Branch>;
  readonly currentBranchId: string;
  appendEvent(kind: EventKind, data: Record<string, unknown>): Promise<Event>;
  forkBranch(atEventId?: string): Promise<Branch>;
  switchBranch(branchId: string): Promise<void>;
  branch(branchId?: string): Branch;
  eventsOf(branchId?: string): Event[];
  eventById(id: string): Event | undefined;
}

export const ROOT_BRANCH = "main";

export function replay(
  events: Event[],
  meta: { id: string; path: string; cwd: string },
): SessionState {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const branches = new Map<string, Branch>();
  branches.set(ROOT_BRANCH, {
    id: ROOT_BRANCH,
    headEventId: null,
    parentBranchId: null,
    forkedAtEventId: null,
  });
  let current = ROOT_BRANCH;

  for (const e of ordered) {
    if (e.kind === "fork") {
      const branchId = readStr(e.data, "branchId");
      const atEventId = readStr(e.data, "atEventId");
      if (branchId && atEventId) {
        const parentBranchId = readStr(e.data, "parentBranchId") ?? current;
        branches.set(branchId, {
          id: branchId,
          headEventId: atEventId,
          parentBranchId,
          forkedAtEventId: atEventId,
        });
        current = branchId;
      }
      continue;
    }
    if (e.kind === "branch_switch") {
      const target = readStr(e.data, "branchId");
      if (target && branches.has(target)) current = target;
      continue;
    }
    const owned = branches.get(e.branch);
    if (owned) {
      owned.headEventId = e.id;
      current = owned.id;
    } else {
      // Tolerant: an event on an unknown branch (older/newer writer, hand edit)
      // becomes a root branch rather than a crash.
      branches.set(e.branch, {
        id: e.branch,
        headEventId: e.id,
        parentBranchId: null,
        forkedAtEventId: null,
      });
      current = e.branch;
    }
  }
  return {
    id: meta.id,
    path: meta.path,
    cwd: meta.cwd,
    events: ordered,
    branches,
    currentBranchId: current,
  };
}

/** Branch content: this branch's own run plus its parent's chain up to the fork
 *  point. Branch-table controls (`fork`, `branch_switch`) stay in the raw log
 *  (`session.events`) and are not conversation content.
 *
 *  A fork point that is not in the parent's chain cannot be materialized
 *  faithfully. It is a loud error, never a silently wrong prefix. */
function eventsOf(state: SessionState, branchId: string): Event[] {
  const branch = state.branches.get(branchId);
  if (!branch) return [];
  const out: Event[] = [];
  if (branch.forkedAtEventId && branch.parentBranchId) {
    const parentChain = eventsOf(state, branch.parentBranchId);
    const at = parentChain.findIndex((e) => e.id === branch.forkedAtEventId);
    if (at < 0)
      throw new Error(
        `branch ${branch.id}: fork point ${branch.forkedAtEventId} is not on parent branch ${branch.parentBranchId}; its prefix cannot be materialized`,
      );
    out.push(...parentChain.slice(0, at + 1));
  }
  for (const e of state.events)
    if (e.branch === branchId && !isControlKind(e.kind)) out.push(e);
  return out;
}

export function sessionDir(stateDir: string, cwd: string): string {
  const slug = cwd.replace(/^[/\\]+/, "").replace(/[/\\:]+/g, "-") || "root";
  return join(stateDir, "sessions", slug);
}

export function sessionFileName(
  now: Date = new Date(),
  id: string = newId(),
): string {
  return `${now.toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`;
}

export async function readEvents(path: string): Promise<Event[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return [];
    throw err;
  }
  const out: Event[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // a torn final line is skipped, not fatal
    }
    if (!isEvent(parsed)) continue;
    const raw = parsed as { branch?: unknown; ts?: unknown };
    out.push({
      id: parsed.id,
      seq: parsed.seq,
      ts: typeof raw.ts === "string" ? raw.ts : "",
      kind: parsed.kind,
      branch: typeof raw.branch === "string" ? raw.branch : ROOT_BRANCH,
      data: parsed.data,
    });
  }
  return out.sort((a, b) => a.seq - b.seq);
}

export async function readTail(path: string, n: number): Promise<Event[]> {
  const events = await readEvents(path);
  return events.slice(Math.max(0, events.length - n));
}

export interface OpenSessionOptions {
  /** Directory for the log; ignored when `path` is given. */
  dir?: string;
  path?: string;
  cwd?: string;
  id?: string;
  now?: Date;
}

class SessionStore implements Session {
  readonly id: string;
  readonly path: string;
  readonly cwd: string;
  #state: SessionState;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(state: SessionState) {
    this.#state = state;
    this.id = state.id;
    this.path = state.path;
    this.cwd = state.cwd;
  }

  get events(): Event[] {
    return this.#state.events;
  }
  get branches(): Map<string, Branch> {
    return this.#state.branches;
  }
  get currentBranchId(): string {
    return this.#state.currentBranchId;
  }

  branch(branchId = this.#state.currentBranchId): Branch {
    const b = this.#state.branches.get(branchId);
    if (!b) throw new Error(`unknown branch: ${branchId}`);
    return b;
  }

  eventById(id: string): Event | undefined {
    return this.#state.events.find((e) => e.id === id);
  }

  eventsOf(branchId = this.#state.currentBranchId): Event[] {
    return eventsOf(this.#state, branchId);
  }

  async appendEvent(
    kind: EventKind,
    data: Record<string, unknown>,
  ): Promise<Event> {
    const state = this.#state;
    const last = state.events[state.events.length - 1];
    const event = createEvent({
      kind,
      data,
      seq: (last?.seq ?? 0) + 1,
      branch: state.currentBranchId,
    });
    // One complete line, trailing newline included. Combined with the torn-tail
    // repair at open, a resolved append is always a readable line.
    const line = `${JSON.stringify(event)}\n`;
    this.#queue = this.#queue.then(
      () => appendFile(this.path, line, { mode: 0o600 }),
      // A rejected queue must not poison the log for the rest of the process:
      // the next append still runs (an ENOSPC/EACCES is reported to its caller).
      () => appendFile(this.path, line, { mode: 0o600 }),
    );
    await this.#queue;
    state.events.push(event);
    if (kind === "fork") {
      const branchId = readStr(data, "branchId");
      const atEventId = readStr(data, "atEventId");
      if (branchId && atEventId) {
        state.branches.set(branchId, {
          id: branchId,
          headEventId: atEventId,
          parentBranchId: readStr(data, "parentBranchId") ?? event.branch,
          forkedAtEventId: atEventId,
        });
        state.currentBranchId = branchId;
      }
    } else if (kind === "branch_switch") {
      const target = readStr(data, "branchId");
      if (target && state.branches.has(target)) state.currentBranchId = target;
    } else {
      const owned = state.branches.get(event.branch);
      if (owned) owned.headEventId = event.id;
    }
    return event;
  }

  async forkBranch(atEventId?: string): Promise<Branch> {
    const parent = this.branch();
    const at = atEventId ?? parent.headEventId;
    if (!at) throw new Error("forkBranch: nothing to fork from (empty branch)");
    if (!this.eventById(at)) throw new Error(`forkBranch: unknown event ${at}`);
    // The prefix of a fork is its parent's chain up to the fork point. An event
    // from another branch is not in that chain, so forking there would produce a
    // branch whose prefix cannot be materialized at all.
    if (!this.eventsOf(parent.id).some((e) => e.id === at))
      throw new Error(
        `forkBranch: event ${at} is not on branch ${parent.id}; a fork point must be an ancestor of the branch`,
      );
    const branchId = `b${newId()}`;
    await this.appendEvent("fork", {
      branchId,
      parentBranchId: parent.id,
      atEventId: at,
    });
    return this.branch(branchId);
  }

  async switchBranch(branchId: string): Promise<void> {
    this.branch(branchId);
    await this.appendEvent("branch_switch", { branchId });
  }
}

export async function openSession(opts: OpenSessionOptions): Promise<Session> {
  const cwd = opts.cwd ?? process.cwd();
  let path = opts.path;
  if (!path) {
    if (!opts.dir) throw new Error("openSession needs dir or path");
    await mkdir(opts.dir, { recursive: true });
    path = join(
      opts.dir,
      sessionFileName(opts.now ?? new Date(), opts.id ?? newId()),
    );
  }
  const id = opts.id ?? path.match(/_([0-9a-f]+)\.jsonl$/)?.[1] ?? newId();
  await repairTornTail(path);
  const state = replay(await readEvents(path), { id, path, cwd });
  return new SessionStore(state);
}

/**
 * A crash mid-append leaves a partial line with no trailing newline. It does not
 * parse, so the next append would fuse onto it: one invalid line, two events
 * silently lost, and an acknowledged write that can never be read back.
 *
 * Move the torn bytes to a `.bak` sidecar and truncate back to the last newline,
 * before any append. Salvage lives in the sidecar; the log stays pure JSONL.
 */
async function repairTornTail(path: string): Promise<void> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return; // absent or unreadable: `readEvents` reports it
  }
  if (text === "" || text.endsWith("\n")) return;
  const cut = text.lastIndexOf("\n") + 1;
  await writeFile(`${path}.bak`, text.slice(cut), { mode: 0o600 });
  await writeFile(path, text.slice(0, cut), { mode: 0o600 });
}
