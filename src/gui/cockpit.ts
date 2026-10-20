/**
 * The cockpit: a front-end over one live session.
 *
 * Same core, same store, same loop as the TUI — the difference is that this one
 * speaks HTTP and owns the turn queue. It holds exactly one session and runs one
 * turn at a time, matching the loop's own model (one totals accumulator, one
 * AbortSignal per turn). A second concurrent turn is not a scheduling problem
 * here; it is a different architecture, and it is deliberately not attempted.
 */

import { runTurn, type LoopEvent, type TurnResult } from "../core/loop.ts";
import type { SessionHost } from "../core/session-host.ts";
import { formatInline } from "../optimizer/report.ts";
import { formatTurnLine, formatTotals, percent, type SessionTotals } from "../core/tokens.ts";
import { buildGraph, layoutGraph, type GraphModel, type Layout } from "./graph.ts";
import type { Provider } from "../providers/types.ts";
import type { CallNode, SearchHit, SessionSummary } from "./index-store.ts";
import type { Event } from "../core/events.ts";
import type { ApprovalVerdict } from "../core/approvals.ts";
import type { MemoryUsage } from "../capabilities/memory.ts";

/** What the browser shows when a rule says `ask`. */
export interface ApprovalPrompt {
  tool: string;
  args: string;
  reason: string;
  path: string;
}

export type CockpitEvent =
  | "delta"
  | "transcript"
  | "status"
  | "graph"
  | "done"
  | "notice"
  | "error"
  | "approval";

export interface StatusState {
  model: string;
  contextWindow: number;
  totals: SessionTotals;
  /** Live turn count, derived from the loop's own totals. */
  contextPercent: number;
  turnLine: string;
  totalsLine: string;
  optimizerLine: string;
  busy: boolean;
  figure: string | null;
}

export interface StateView {
  sessionId: string;
  path: string;
  cwd: string;
  figure: string | null;
  theme: { source: string; variant: string };
  branches: { id: string; parent: string | null; head: string | null }[];
  status: StatusState;
  models: string[];
}

export class Cockpit {
  #host: SessionHost;
  #figure: string | null;
  #listeners = new Set<(kind: CockpitEvent, payload: unknown) => void>();
  #streamCleanups: (() => void)[] = [];
  #busy = false;
  #totals: SessionTotals;
  #model = "";
  #turnLine = "";
  #totalsLine = "";
  #optimizerLine = "";
  #turnSeq = 0;
  #figures: string[];

  /**
   * What `/connect` needs to know: where the key goes and what is configured
   * now. The key itself is never in here — the browser gets `hasKey`, not the
   * secret, so the panel can show "connected" without ever holding the value.
   */
  connectContext(): {
    configDir: string;
    provider: string;
    baseUrl: string;
    model: string;
  } {
    const cfg = this.#host.cfg;
    return {
      configDir: cfg.configDir,
      provider: cfg.provider,
      baseUrl: cfg.baseUrl,
      model: this.#model === "" ? cfg.model : this.#model,
    };
  }

  #diffRunner: (args: string[], cwd: string) => Promise<string>;
  #onApproval: (id: string, info: ApprovalPrompt) => void;
  #provider: Provider | null;

  constructor(
    host: SessionHost,
    opts: {
      figure?: string | null;
      figures?: string[];
      theme: { source: string; variant: string };
      diff: (args: string[], cwd: string) => Promise<string>;
      onApproval: (id: string, info: ApprovalPrompt) => void;
      /** Swap the provider. The documented `LoopDeps.provider` seam, exposed so
       *  a test can drive a real turn without a network. */
      provider?: Provider;
    },
  ) {
    this.#host = host;
    this.#figure = opts.figure ?? null;
    this.#figures = opts.figures ?? [];
    this.#diffRunner = opts.diff;
    this.#onApproval = opts.onApproval;
    this.#provider = opts.provider ?? null;
    this.#totals = emptyTotalsShape();
    this.#model = host.cfg.model;
  }

  onEvent(fn: (kind: CockpitEvent, payload: unknown) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #emit(kind: CockpitEvent, payload: unknown): void {
    for (const fn of this.#listeners) {
      try {
        fn(kind, payload);
      } catch {
        // a broken subscriber must not break the turn
      }
    }
  }

  async state(): Promise<StateView> {
    return {
      sessionId: this.#host.session.id,
      path: this.#host.session.path,
      cwd: this.#host.cfg.cwd,
      figure: this.#figure,
      theme: this.#host.cfg.theme.mode === "auto" ? { source: "auto", variant: "auto" } : { source: "forced", variant: this.#host.cfg.theme.mode },
      branches: this.#host.session.listBranches().map((b) => ({
        id: b.id,
        parent: b.parentBranchId,
        head: b.headEventId,
      })),
      status: this.status(),
      models: this.#figures,
    };
  }

  status(): StatusState {
    return {
      model: this.#model,
      contextWindow: this.#host.contextWindow,
      totals: this.#totals,
      contextPercent: percent(this.#totals.input, this.#host.contextWindow),
      turnLine: this.#turnLine,
      totalsLine: this.#totalsLine,
      optimizerLine: this.#optimizerLine,
      busy: this.#busy,
      figure: this.#figure,
    };
  }

  graph(): { model: GraphModel; layout: Layout } {
    const calls = this.#host.index?.calls(this.#host.session.id) ?? [];
    const model = buildGraph(calls as CallNode[]);
    return { model, layout: layoutGraph(model) };
  }

  listSessions(): SessionSummary[] {
    return this.#host.index?.listSessions() ?? [];
  }

  search(q: string): SearchHit[] {
    return this.#host.index?.search(q) ?? [];
  }

  memoryUsage(): readonly MemoryUsage[] {
    return this.#host.memory.usage();
  }

  /**
   * Ask the operator, and WAIT. An approval prompt that timed out and allowed
   * would be worse than no prompt at all, so there is no timeout: a pending
   * approval blocks the turn until the human answers or aborts it.
   */
  async confirm(
    approval: ApprovalVerdict,
    call: { id: string; name: string; args: string },
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      this.#approvals.set(call.id, resolve);
      this.#onApproval(call.id, {
        tool: call.name,
        args: call.args,
        reason: approval.reason,
        path: approval.rule?.path ?? "",
      });
    });
  }

  #approvals = new Map<string, (ok: boolean) => void>();

  /** The full transcript for a session, rebuilt from its log — the index is a
   *  read model for search and the graph, not the transcript's source. */
  async transcript(sessionId: string | null): Promise<{
    events: { id: string; seq: number; kind: string; branch: string; text: string; ok?: boolean }[];
  }> {
    const id = sessionId ?? this.#host.session.id;
    const events =
      id === this.#host.session.id
        ? this.#host.session.events
        : await this.#readOtherSession(id);
    return { events: events.map((e) => this.#transcriptRow(e)) };
  }

  async #readOtherSession(id: string): Promise<Event[]> {
    const known = this.#host.index?.listSessions(2000).find((s) => s.sessionId === id);
    if (!known || known.path === "") return [];
    const { readEvents } = await import("../core/session.ts");
    try {
      return await readEvents(known.path);
    } catch {
      return [];
    }
  }

  #transcriptRow(e: Event): {
    id: string;
    seq: number;
    kind: string;
    branch: string;
    text: string;
    ok?: boolean;
  } {
    const d = e.data;
    const text =
      typeof d.text === "string"
        ? d.text
        : typeof d.output === "string"
          ? d.output
          : typeof d.name === "string"
            ? d.name
            : "";
    return {
      id: e.id,
      seq: e.seq,
      kind: String(e.kind),
      branch: e.branch,
      text,
      ...(e.kind === "tool_result" ? { ok: d.ok !== false } : {}),
    };
  }

  /** Accept a prompt and run one turn. Returns as soon as the turn is done; the
   *  server does not await this (it 202s and streams progress). */
  async send(input: string): Promise<TurnResult | null> {
    if (this.#busy) {
      this.#emit("notice", { message: "a turn is already running" });
      return null;
    }
    this.#busy = true;
    this.#turnSeq += 1;
    const controller = new AbortController();
    this.#abort = controller;
    this.#host.memoryTurn();
    this.#emit("status", this.status());

    const deps = this.#host.loopDeps();
    try {
      const result = await runTurn(
        {
          ...deps,
          ...(this.#provider !== null ? { provider: this.#provider } : {}),
          totals: this.#totals,
          signal: controller.signal,
          emit: (e: LoopEvent) => this.#onLoopEvent(e),
          confirm: (approval, call) => this.confirm(approval, call),
        },
        input,
      );
      this.#totals = result.totals;
      this.#turnLine = formatTurnLine(result.usage);
      this.#totalsLine = formatTotals(result.totals);
      this.#model = result.usage.model;
      this.#emit("done", {
        aborted: result.aborted,
        error: result.error,
        turn: this.#turnSeq,
      });
      this.#emit("status", this.status());
      this.#emit("graph", this.graph());
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#emit("error", { message });
      return null;
    } finally {
      this.#busy = false;
      this.#abort = undefined;
      // An aborted turn must not leave an approval promise dangling: it would
      // keep the turn alive forever with nobody able to answer it.
      this.cancelApprovals();
    }
  }

  #abort: AbortController | undefined;

  abort(): void {
    this.#abort?.abort();
  }

  /** Fork-and-switch: the honest "undo". The log is append-only, so nothing is
   *  removed — a new branch points at the event before the last user turn. */
  async undo(): Promise<{ ok: boolean; message: string }> {
    if (this.#busy) return { ok: false, message: "a turn is running" };
    const events = this.#host.session.eventsOf();
    // The last user_message starts the last exchange; fork just before it.
    let lastUser = -1;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]?.kind === "user_message") {
        lastUser = i;
        break;
      }
    }
    if (lastUser <= 0) return { ok: false, message: "nothing to undo" };
    const at = events[lastUser - 1]?.id;
    if (!at) return { ok: false, message: "nothing to undo" };
    try {
      await this.#host.session.forkBranch(at);
      this.#emit("transcript", await this.transcript(null));
      this.#emit("status", this.status());
      return { ok: true, message: "forked to before the last turn" };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Side-by-side against HEAD. Git is the source of truth for diffs; we do
   *  not reimplement one, we render what it says. */
  async diff(scope: string): Promise<{ ok: boolean; text: string }> {
    const args =
      scope === "staged"
        ? ["diff", "--staged"]
        : scope === "session"
          ? ["diff", "HEAD"]
          : ["diff"];
    try {
      const text = await this.#diffRunner(args, this.#host.cfg.cwd);
      return { ok: true, text };
    } catch (err) {
      return { ok: false, text: err instanceof Error ? err.message : String(err) };
    }
  }

  closeStream(): void {
    for (const fn of this.#streamCleanups) fn();
    this.#streamCleanups = [];
  }

  /** Answer a pending approval. An id that is not pending is a no-op rather than
   *  an error: a double-click on an approve button must not fail the turn. */
  resolveApproval(id: string, ok: boolean): void {
    const fn = this.#approvals.get(id);
    if (!fn) return;
    this.#approvals.delete(id);
    fn(ok);
  }

  /** Approvals still waiting. An abort resolves them all as refused, so a
   *  cancelled turn never leaves a promise dangling forever. */
  pendingApprovals(): string[] {
    return [...this.#approvals.keys()];
  }

  /** Push a pending approval to every connected browser. */
  announceApproval(id: string, info: ApprovalPrompt): void {
    this.#emit("approval", { id, ...info });
  }

  cancelApprovals(): void {
    for (const [id, fn] of [...this.#approvals]) {
      this.#approvals.delete(id);
      fn(false);
    }
  }

  #onLoopEvent(e: LoopEvent): void {
    switch (e.type) {
      case "text_delta":
        this.#emit("delta", { text: e.delta.text });
        break;
      case "reasoning_delta":
        // Status only, never the transcript — same rule as the TUI.
        this.#emit("status", {
          ...this.status(),
          reasoningChars: e.delta.size,
        });
        break;
      case "tool_call":
        this.#emit("transcript", { append: { kind: "tool_call", name: e.call.name } });
        break;
      case "tool_result":
        this.#emit("transcript", {
          append: { kind: "tool_result", name: e.name, ok: e.ok },
        });
        break;
      case "usage":
        if (e.ledger) this.#optimizerLine = formatInline(e.ledger);
        this.#totals = e.totals;
        this.#emit("status", this.status());
        this.#emit("graph", this.graph());
        break;
      case "notice":
        this.#emit("notice", { message: e.message });
        break;
      case "error":
        this.#emit("error", { message: e.message });
        break;
      default:
        break;
    }
  }
}

function emptyTotalsShape(): SessionTotals {
  return { turns: 0, input: 0, output: 0, reasoning: 0, cachedRead: 0, cacheWrite: 0 };
}
