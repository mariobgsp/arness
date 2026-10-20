/**
 * The graph: one node per provider call, token counts on the edges.
 *
 * A pure function over `CallNode[]` from the index. No layout engine, no force
 * simulation, no zoom-and-pan editor. The data is a spine of provider calls with
 * token flows between them, so a deterministic left-to-right layout is both
 * sufficient and testable: this file has no DOM and no browser, and
 * `test/graph.test.ts` asserts geometry from plain numbers.
 *
 * "Maximized" here means every number the ledger records is either a node
 * attribute or an edge weight. Nothing is aggregated away, because the point is
 * to see WHERE the tokens went, not a summary of that they existed.
 */

import type { CallNode } from "./index-store.ts";

export interface GraphNode {
  id: string;
  seq: number;
  branch: string;
  scope: string;
  model: string;
  /** The provider call's own usage, split three ways. */
  input: number;
  cachedRead: number;
  missed: number;
  output: number;
  reasoning: number;
  /** Cache diagnosis. `reason` distinguishes OUR bug from an expected switch. */
  cacheMiss: boolean;
  reason: string;
  /** True when the system head changed since the previous call. */
  headChanged: boolean;
  rtkBefore: number;
  rtkAfter: number;
  rtkSavedTokens: number;
  filters: string[];
  ttftMs: number | null;
  tokPerSec: number | null;
  figure: string | null;
  /** True when this is the first call after switching figures. */
  figureSwitch: boolean;
}

export interface GraphEdge {
  from: string;
  to: string;
  /** Tokens of context carried from the previous call into this one. */
  carried: number;
  /** Tokens that had to be re-read because the prefix was not served from cache. */
  reread: number;
  /** Expected-cost edges are drawn differently: a figure switch is not a fault. */
  expected: boolean;
}

export interface GraphModel {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Roll-up for the header. All fields are sums over the nodes. */
  totals: {
    calls: number;
    input: number;
    cachedRead: number;
    missed: number;
    reread: number;
    rtkSavedTokens: number;
    cacheMisses: number;
    figureSwitches: number;
  };
}

/** A switch is expected; a head change with no switch is our bug. Those are
 *  the only two reasons, and conflating them trains you to ignore the real one. */
function isExpectedReason(reason: string): boolean {
  return reason === "figure_switch";
}

export function buildGraph(calls: readonly CallNode[]): GraphModel {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  let prevSystemHash: string | null = null;
  let prevCachedRead = 0;
  let prevId: string | null = null;

  for (const c of calls) {
    const missed = Math.max(0, c.input - c.cachedRead);
    const headChanged =
      prevSystemHash !== null && c.systemHash !== "" && c.systemHash !== prevSystemHash;
    const figureSwitch = c.cacheReason === "figure_switch";
    let filters: string[] = [];
    try {
      const parsed: unknown = JSON.parse(c.rtkFilters || "[]");
      if (Array.isArray(parsed)) filters = parsed.map(String);
    } catch {
      filters = [];
    }
    const node: GraphNode = {
      id: c.eventId,
      seq: c.seq,
      branch: c.branch,
      scope: c.scope,
      model: c.model,
      input: c.input,
      cachedRead: c.cachedRead,
      missed,
      output: c.output,
      reasoning: c.reasoning,
      cacheMiss: c.cacheMiss === 1,
      reason: c.cacheReason,
      headChanged,
      rtkBefore: c.rtkBefore,
      rtkAfter: c.rtkAfter,
      rtkSavedTokens: c.rtkSavedTokens,
      filters,
      ttftMs: c.ttftMs,
      tokPerSec: c.tokPerSec,
      figure: c.figure,
      figureSwitch,
    };
    nodes.push(node);

    if (prevId !== null) {
      // What this call re-read: tokens cached on the previous call that were not
      // served from cache now. On a figure switch this is expected and the edge
      // is drawn differently, so the number is never hidden — only labelled.
      const reread = Math.max(0, prevCachedRead - c.cachedRead);
      edges.push({
        from: prevId,
        to: c.eventId,
        carried: c.cachedRead,
        reread,
        expected: isExpectedReason(c.cacheReason) || reread === 0,
      });
    }

    if (c.systemHash !== "") prevSystemHash = c.systemHash;
    prevCachedRead = c.cachedRead;
    prevId = c.eventId;
  }

  const totals = {
    calls: nodes.length,
    input: nodes.reduce((n, x) => n + x.input, 0),
    cachedRead: nodes.reduce((n, x) => n + x.cachedRead, 0),
    missed: nodes.reduce((n, x) => n + x.missed, 0),
    reread: nodes.reduce((n, x) => n + Math.max(0, x.input - x.cachedRead), 0),
    rtkSavedTokens: nodes.reduce((n, x) => n + x.rtkSavedTokens, 0),
    cacheMisses: nodes.filter((x) => x.cacheMiss).length,
    figureSwitches: nodes.filter((x) => x.figureSwitch).length,
  };

  return { nodes, edges, totals };
}

/**
 * Layout: a left-to-right spine. Node width is scaled by the call's input
 * tokens so a big call is visibly big — that is the "flow" reading. Y alternates
 * so parallel branches (a fork) do not overlap.
 *
 * Deterministic by construction: no clock, no randomness, so two runs over the
 * same calls produce the same geometry and a snapshot test means something.
 */
export interface Placed extends GraphNode {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlacedEdge {
  from: string;
  to: string;
  y1: number;
  y2: number;
  weight: number;
  expected: boolean;
}

export interface Layout {
  nodes: Placed[];
  edges: PlacedEdge[];
  width: number;
  height: number;
}

const NODE_H = 34;
const GAP = 18;
const PAD = 16;

export function layoutGraph(model: GraphModel): Layout {
  if (model.nodes.length === 0) {
    return { nodes: [], edges: [], width: PAD * 2, height: PAD * 2 };
  }
  const maxInput = Math.max(1, ...model.nodes.map((n) => Math.max(n.input, n.cachedRead)));
  const laneH = NODE_H + GAP;

  // Lane assignment up front: a branch's first appearance fixes its row, so a
  // fork's second branch drops below the first and the two never overlap.
  const laneOfBranch = new Map<string, number>();
  for (const n of model.nodes) {
    if (!laneOfBranch.has(n.branch)) laneOfBranch.set(n.branch, laneOfBranch.size);
  }

  let x = PAD;
  const byId = new Map<string, Placed>();
  const nodes: Placed[] = model.nodes.map((n) => {
    const weight = Math.max(n.input, n.cachedRead) / maxInput;
    const w = Math.round(40 + weight * 160);
    const lane = laneOfBranch.get(n.branch) ?? 0;
    const placed: Placed = {
      ...n,
      x,
      y: PAD + lane * laneH,
      w,
      h: NODE_H,
    };
    byId.set(n.id, placed);
    x += w + GAP;
    return placed;
  });

  const edges: PlacedEdge[] = model.edges.flatMap((e) => {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) return [];
    return [
      {
        from: e.from,
        to: e.to,
        y1: a.y + NODE_H / 2,
        y2: b.y + NODE_H / 2,
        weight: Math.max(0, e.reread),
        expected: e.expected,
      },
    ];
  });

  return {
    nodes,
    edges,
    width: x - GAP + PAD,
    height: PAD * 2 + laneH * Math.max(1, laneOfBranch.size),
  };
}
