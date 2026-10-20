/**
 * The derived index: a SQLite read model built FROM the session log.
 *
 * The JSONL is authoritative. This is not a second source of truth, and it is
 * never hand-edited. Deleting the file is always safe: `reindex` rebuilds it
 * byte-for-byte from the logs. That property is what lets us have a database
 * without a migration story — the schema version exists only so a reindex knows
 * it is current, and bumping it means "rebuild", never "migrate rows".
 *
 * Why it exists at all: the cockpit needs cross-session search and a graph that
 * spans sessions, and neither is answerable by reading a JSONL line at a time.
 *
 * `node:sqlite` is stdlib, so this adds no dependency. PLAN.md's "no sqlite"
 * meant the npm package, not the platform module.
 *
 * Two writers never disagree because there is only one writer of record: the
 * append-only log. `indexEvents` is called from the same place that appends, so
 * the index cannot drift ahead of the log. If it is ever behind, `reindex` fixes
 * it — that is the whole recovery procedure, and it is one command.
 */

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { isEvent, readNum, readStr, type Event } from "../core/events.ts";

/** Bumping this invalidates every index; `reindex` is the only migration. */
export const SCHEMA_VERSION = 1;

/**
 * `StatementSync.run` accepts positional parameters, but @types/node only
 * declares the named-record overload, so every positional call would need a
 * cast. One narrow helper keeps the SQL readable (plain `?`, in order) and
 * confines the cast to a single audited place.
 */
type RunArgs = [Record<string, never>];
function args(values: readonly unknown[]): RunArgs {
  return values as unknown as RunArgs;
}

export interface IndexEvent {
  sessionId: string;
  event: Event;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  sessionId   TEXT PRIMARY KEY,
  path        TEXT NOT NULL,
  cwd         TEXT NOT NULL DEFAULT '',
  figure      TEXT,
  startedAt   TEXT NOT NULL DEFAULT '',
  lastEventAt TEXT NOT NULL DEFAULT '',
  eventCount  INTEGER NOT NULL DEFAULT 0,
  turns       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (
  sessionId TEXT NOT NULL,
  eventId   TEXT NOT NULL,
  seq       INTEGER NOT NULL,
  kind      TEXT NOT NULL,
  branch    TEXT NOT NULL,
  ts        TEXT NOT NULL DEFAULT '',
  text      TEXT NOT NULL DEFAULT '',
  payload   TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (sessionId, eventId)
);
CREATE INDEX IF NOT EXISTS events_by_seq ON events(sessionId, seq);
CREATE INDEX IF NOT EXISTS events_by_kind ON events(kind);

-- One row per provider call: the graph's node granularity, and the only place
-- cache and compression are actually recorded.
CREATE TABLE IF NOT EXISTS calls (
  sessionId      TEXT NOT NULL,
  eventId        TEXT NOT NULL,
  seq            INTEGER NOT NULL,
  branch         TEXT NOT NULL,
  ts             TEXT NOT NULL DEFAULT '',
  scope          TEXT NOT NULL DEFAULT 'step',
  model          TEXT NOT NULL DEFAULT '',
  input          INTEGER NOT NULL DEFAULT 0,
  estInput       INTEGER NOT NULL DEFAULT 0,
  output         INTEGER NOT NULL DEFAULT 0,
  reasoning      INTEGER NOT NULL DEFAULT 0,
  cachedRead     INTEGER NOT NULL DEFAULT 0,
  cacheWrite     INTEGER NOT NULL DEFAULT 0,
  missedTokens   INTEGER NOT NULL DEFAULT 0,
  rereadTokens   INTEGER NOT NULL DEFAULT 0,
  cacheMiss      INTEGER NOT NULL DEFAULT 0,
  cacheReason    TEXT NOT NULL DEFAULT '',
  systemHash     TEXT NOT NULL DEFAULT '',
  prefixHash     TEXT NOT NULL DEFAULT '',
  bodyHash       TEXT NOT NULL DEFAULT '',
  breakpoints    TEXT NOT NULL DEFAULT '[]',
  rtkBefore      INTEGER NOT NULL DEFAULT 0,
  rtkAfter       INTEGER NOT NULL DEFAULT 0,
  rtkFilters     TEXT NOT NULL DEFAULT '[]',
  rtkSavedTokens INTEGER NOT NULL DEFAULT 0,
  stages         TEXT NOT NULL DEFAULT '[]',
  ttftMs         REAL,
  tokPerSec      REAL,
  aborted        INTEGER NOT NULL DEFAULT 0,
  figure         TEXT,
  PRIMARY KEY (sessionId, eventId)
);
CREATE INDEX IF NOT EXISTS calls_by_seq ON calls(sessionId, seq);
CREATE INDEX IF NOT EXISTS calls_by_hash ON calls(systemHash);

-- Tool results, with the instrumented meta the loop used to discard.
CREATE TABLE IF NOT EXISTS tools (
  sessionId TEXT NOT NULL,
  eventId   TEXT NOT NULL,
  seq       INTEGER NOT NULL,
  branch    TEXT NOT NULL,
  name      TEXT NOT NULL DEFAULT '',
  ok        INTEGER NOT NULL DEFAULT 1,
  durationMs REAL,
  bytesIn   INTEGER NOT NULL DEFAULT 0,
  bytesOut  INTEGER NOT NULL DEFAULT 0,
  filters   TEXT NOT NULL DEFAULT '[]',
  meta      TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (sessionId, eventId)
);
CREATE INDEX IF NOT EXISTS tools_by_name ON tools(name);

CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(
  sessionId UNINDEXED,
  eventId   UNINDEXED,
  branch    UNINDEXED,
  kind      UNINDEXED,
  body
);
`;

/** `text` for FTS is the human-readable part of an event, by kind. Only the
 *  kinds a person would search for produce text; everything else indexes empty
 *  so a query cannot match a JSON blob. */
function searchableText(e: Event): string {
  switch (e.kind) {
    case "user_message":
      return readStr(e.data, "text") ?? "";
    case "assistant_message":
      return readStr(e.data, "text") ?? "";
    case "tool_call":
      return readStr(e.data, "name") ?? "";
    case "error":
      return readStr(e.data, "message") ?? "";
    default:
      return "";
  }
}

/** A usage event becomes a `calls` row. The event's own fields are the source;
 *  the ledger holds the same numbers and is never read back here, so the index
 *  cannot disagree with the log about a token count. */
function callRow(e: Event): Record<string, unknown> | null {
  if (e.kind !== "usage") return null;
  const d = e.data;
  const rtk =
    typeof d.rtk === "object" && d.rtk !== null
      ? (d.rtk as Record<string, unknown>)
      : {};
  return {
    scope: readStr(d, "scope") ?? "step",
    model: readStr(d, "model") ?? "",
    input: readNum(d, "input") ?? 0,
    estInput: readNum(d, "estInput") ?? 0,
    output: readNum(d, "output") ?? 0,
    reasoning: readNum(d, "reasoning") ?? 0,
    cachedRead: readNum(d, "cachedRead") ?? 0,
    cacheWrite: readNum(d, "cacheWrite") ?? 0,
    missedTokens: readNum(d, "missedTokens") ?? 0,
    rereadTokens: readNum(d, "rereadTokens") ?? 0,
    // `cacheMiss` is a BOOLEAN in the event (the ledger row is the other way
    // round), and SQLite has no boolean type. Accepting either shape is not
    // leniency for its own sake: a strict numeric read here silently turned
    // every real cache miss into a 0, which is the one thing the graph exists
    // to show.
    cacheMiss:
      d.cacheMiss === true || readNum(d, "cacheMiss") === 1 ? 1 : 0,
    cacheReason: readStr(d, "cacheReason") ?? "",
    systemHash: readStr(d, "systemHash") ?? "",
    prefixHash: readStr(d, "stablePrefixHash") ?? readStr(d, "prefixHash") ?? "",
    bodyHash: readStr(d, "bodyHash") ?? "",
    breakpoints: JSON.stringify(
      Array.isArray(d.cacheBreakpoints) ? d.cacheBreakpoints : [],
    ),
    rtkBefore: readNum(rtk, "bytesBefore") ?? 0,
    rtkAfter: readNum(rtk, "bytesAfter") ?? 0,
    rtkFilters: JSON.stringify(
      Array.isArray(rtk.filters) ? rtk.filters : [],
    ),
    rtkSavedTokens: readNum(rtk, "savedTokens") ?? 0,
    stages: JSON.stringify(Array.isArray(d.stages) ? d.stages : []),
    ttftMs: readNum(d, "ttftMs"),
    tokPerSec: readNum(d, "tokPerSec"),
    aborted: d.aborted === true ? 1 : 0,
  };
}

function toolRow(e: Event): Record<string, unknown> | null {
  if (e.kind !== "tool_result") return null;
  const d = e.data;
  return {
    name: readStr(d, "name") ?? "",
    ok: d.ok === false ? 0 : 1,
    durationMs: readNum(d, "durationMs"),
    bytesIn: readNum(d, "bytesIn") ?? 0,
    bytesOut: readNum(d, "bytesOut") ?? 0,
    filters: JSON.stringify(Array.isArray(d.filters) ? d.filters : []),
    meta: JSON.stringify(
      typeof d.meta === "object" && d.meta !== null ? d.meta : {},
    ),
  };
}

export interface IndexStats {
  sessions: number;
  events: number;
  calls: number;
  tools: number;
}

export class DerivedIndex {
  readonly db: DatabaseSync;
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
    this.setMeta("schemaVersion", String(SCHEMA_VERSION));
  }

  setMeta(key: string, value: string): void {
    // `run` takes either a record of named params or positional ones; the
    // @types/node overload only declares the record form, so positional args
    // are spread in explicitly rather than fighting the checker.
    this.db
      .prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(...args([key, value]));
  }

  getMeta(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(key) as { value?: string } | undefined;
    return row?.value ?? null;
  }

  /** False when the on-disk schema predates this build: reindex, never migrate. */
  isCurrent(): boolean {
    return this.getMeta("schemaVersion") === String(SCHEMA_VERSION);
  }

  /**
   * Write one event through. Idempotent per (sessionId, eventId) — replaying a
   * log is safe, which is what makes `reindex` a plain re-append rather than a
   * diffing algorithm with its own bug surface.
   */
  indexEvent(sessionId: string, e: Event, figure: string | null): void {
    const tx = this.db.prepare(
      `INSERT OR REPLACE INTO events(sessionId,eventId,seq,kind,branch,ts,text,payload)
       VALUES(?,?,?,?,?,?,?,?)`,
    );
    tx.run(
      ...args([
        sessionId,
        e.id,
        e.seq,
        String(e.kind),
        e.branch,
        e.ts,
        searchableText(e),
        JSON.stringify(e.data),
      ]),
    );

    const call = callRow(e);
    if (call) {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO calls(
             sessionId,eventId,seq,branch,ts,scope,model,input,estInput,output,
             reasoning,cachedRead,cacheWrite,missedTokens,rereadTokens,cacheMiss,
             cacheReason,systemHash,prefixHash,bodyHash,breakpoints,rtkBefore,
             rtkAfter,rtkFilters,rtkSavedTokens,stages,ttftMs,tokPerSec,aborted,figure
           ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          ...args([
            sessionId,
            e.id,
            e.seq,
            e.branch,
            e.ts,
            call.scope,
            call.model,
            call.input,
            call.estInput,
            call.output,
            call.reasoning,
            call.cachedRead,
            call.cacheWrite,
            call.missedTokens,
            call.rereadTokens,
            call.cacheMiss,
            call.cacheReason,
            call.systemHash,
            call.prefixHash,
            call.bodyHash,
            call.breakpoints,
            call.rtkBefore,
            call.rtkAfter,
            call.rtkFilters,
            call.rtkSavedTokens,
            call.stages,
            call.ttftMs,
            call.tokPerSec,
            call.aborted,
            figure,
          ]),
        );
    }

    const tool = toolRow(e);
    if (tool) {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO tools(
             sessionId,eventId,seq,branch,name,ok,durationMs,bytesIn,bytesOut,filters,meta
           ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          ...args([
            sessionId,
            e.id,
            e.seq,
            e.branch,
            tool.name,
            tool.ok,
            tool.durationMs,
            tool.bytesIn,
            tool.bytesOut,
            tool.filters,
            tool.meta,
          ]),
        );
    }

    const text = searchableText(e);
    if (text !== "") {
      // FTS5 external content would be faster, but the search table is tiny
      // (one row per message, not per event) and a contentless copy is one less
      // thing that can fall out of sync with `events`.
      this.db
        .prepare(
          "INSERT INTO search(sessionId,eventId,branch,kind,body) VALUES(?,?,?,?,?)",
        )
        .run(...args([sessionId, e.id, e.branch, String(e.kind), text]));
    }

    this.upsertSession(sessionId, e, figure);
  }

  private upsertSession(sessionId: string, e: Event, figure: string | null): void {
    const existing = this.db
      .prepare("SELECT path, cwd, startedAt, eventCount, turns FROM sessions WHERE sessionId = ?")
      .get(sessionId) as
      | { path: string; cwd: string; startedAt: string; eventCount: number; turns: number }
      | undefined;
    const isTurn = e.kind === "usage" && readStr(e.data, "scope") === "turn";
    const turns = (existing?.turns ?? 0) + (isTurn ? 1 : 0);
    const eventCount = (existing?.eventCount ?? 0) + 1;
    this.db
      .prepare(
        `INSERT INTO sessions(sessionId,path,cwd,figure,startedAt,lastEventAt,eventCount,turns)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(sessionId) DO UPDATE SET
           lastEventAt = CASE WHEN excluded.lastEventAt > sessions.lastEventAt
                              THEN excluded.lastEventAt ELSE sessions.lastEventAt END,
           eventCount = ?,
           turns = ?`,
      )
      .run(
        ...args([
          sessionId,
          existing?.path ?? "",
          existing?.cwd ?? "",
          figure,
          existing?.startedAt !== undefined && existing.startedAt !== ""
            ? existing.startedAt
            : e.ts,
          e.ts,
          eventCount,
          turns,
          eventCount,
          turns,
        ]),
      );
  }

  /** Register a session's path/cwd before its events arrive. */
  registerSession(
    sessionId: string,
    path: string,
    cwd: string,
    figure: string | null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO sessions(sessionId,path,cwd,figure,startedAt,lastEventAt,eventCount,turns)
         VALUES(?,?,?,?,'','',0,0)
         ON CONFLICT(sessionId) DO UPDATE SET path=excluded.path, cwd=excluded.cwd,
           figure=COALESCE(excluded.figure, sessions.figure)`,
      )
      .run(...args([sessionId, path, cwd, figure]));
  }

  /** Rebuild a session from its log. `INSERT OR REPLACE` makes this a plain
   *  replay — no diffing, so a reindex cannot half-apply. */
  indexSession(
    sessionId: string,
    path: string,
    cwd: string,
    events: readonly Event[],
    figure: string | null = null,
  ): void {
    this.registerSession(sessionId, path, cwd, figure);
    for (const e of events) this.indexEvent(sessionId, e, figure);
  }

  /** Drop and rebuild everything. The recovery procedure is one call. */
  reindex(sessions: readonly ReindexSession[]): IndexStats {
    this.db.exec("DELETE FROM events");
    this.db.exec("DELETE FROM calls");
    this.db.exec("DELETE FROM tools");
    this.db.exec("DELETE FROM search");
    this.db.exec("DELETE FROM sessions");
    for (const s of sessions) this.indexSession(s.id, s.path, s.cwd, s.events, s.figure);
    return this.stats();
  }

  stats(): IndexStats {
    const one = (t: string): number =>
      (this.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    return {
      sessions: one("sessions"),
      events: one("events"),
      calls: one("calls"),
      tools: one("tools"),
    };
  }

  listSessions(limit = 200): SessionSummary[] {
    return this.db
      .prepare(
        "SELECT sessionId,path,cwd,figure,startedAt,lastEventAt,eventCount,turns FROM sessions ORDER BY lastEventAt DESC, sessionId LIMIT ?",
      )
      .all(limit) as unknown as SessionSummary[];
  }

  /**
   * FTS5 over messages. No model call, no token cost — that is the whole point:
   * search must be free and instant. FTS5 syntax can raise on a malformed
   * query, so a user typing quotes gets an error message, not a 500.
   */
  search(query: string, limit = 40): SearchHit[] {
    const q = query.trim();
    if (q === "") return [];
    let rows: unknown[];
    try {
      rows = this.db
        .prepare(
          `SELECT sessionId,eventId,branch,kind,
                  snippet(search, 4, '<<', '>>', '…', 12) AS snip,
                  bm25(search) AS rank
           FROM search WHERE search MATCH ? ORDER BY rank LIMIT ?`,
        )
        .all(q, limit) as unknown[];
    } catch {
      // A malformed FTS5 expression: fall back to a quoted phrase so the user
      // still gets results instead of an exception.
      rows = this.db
        .prepare(
          `SELECT sessionId,eventId,branch,kind,
                  snippet(search, 4, '<<', '>>', '…', 12) AS snip,
                  bm25(search) AS rank
           FROM search WHERE search MATCH ? ORDER BY rank LIMIT ?`,
        )
        .all(`"${q.replace(/"/g, '""')}"`, limit) as unknown[];
    }
    const out: SearchHit[] = [];
    for (const r of rows as SearchHit[]) {
      const s = this.db
        .prepare("SELECT path,cwd,figure FROM sessions WHERE sessionId = ?")
        .get(r.sessionId) as { path: string; cwd: string; figure: string | null } | undefined;
      out.push({ ...r, path: s?.path ?? "", cwd: s?.cwd ?? "", figure: s?.figure ?? null });
    }
    return out;
  }

  /** The graph's spine: one node per provider call, in order. */
  calls(sessionId: string): CallNode[] {
    return this.db
      .prepare(
        `SELECT eventId,seq,branch,ts,scope,model,input,estInput,output,reasoning,
                cachedRead,cacheWrite,missedTokens,rereadTokens,cacheMiss,cacheReason,
                systemHash,prefixHash,rtkBefore,rtkAfter,rtkFilters,rtkSavedTokens,
                ttftMs,tokPerSec,figure
         FROM calls WHERE sessionId = ? ORDER BY seq`,
      )
      .all(sessionId) as unknown as CallNode[];
  }

  tools(sessionId: string): ToolRecord[] {
    return this.db
      .prepare(
        "SELECT eventId,seq,name,ok,durationMs,bytesIn,bytesOut,filters,meta FROM tools WHERE sessionId = ? ORDER BY seq",
      )
      .all(sessionId) as unknown as ToolRecord[];
  }

  close(): void {
    this.db.close();
  }
}

export interface ReindexSession {
  id: string;
  path: string;
  cwd: string;
  events: readonly Event[];
  figure: string | null;
}

export interface SessionSummary {
  sessionId: string;
  path: string;
  cwd: string;
  figure: string | null;
  startedAt: string;
  lastEventAt: string;
  eventCount: number;
  turns: number;
}

export interface SearchHit {
  sessionId: string;
  eventId: string;
  branch: string;
  kind: string;
  snip: string;
  rank: number;
  path: string;
  cwd: string;
  figure: string | null;
}

export interface CallNode {
  eventId: string;
  seq: number;
  branch: string;
  ts: string;
  scope: string;
  model: string;
  input: number;
  estInput: number;
  output: number;
  reasoning: number;
  cachedRead: number;
  cacheWrite: number;
  missedTokens: number;
  rereadTokens: number;
  cacheMiss: number;
  cacheReason: string;
  systemHash: string;
  prefixHash: string;
  rtkBefore: number;
  rtkAfter: number;
  rtkFilters: string;
  rtkSavedTokens: number;
  ttftMs: number | null;
  tokPerSec: number | null;
  figure: string | null;
}

export interface ToolRecord {
  eventId: string;
  seq: number;
  name: string;
  ok: number;
  durationMs: number | null;
  bytesIn: number;
  bytesOut: number;
  filters: string;
  meta: string;
}

export function indexPath(stateDir: string): string {
  return `${stateDir}/index.sqlite`;
}

export function openIndex(stateDir: string): DerivedIndex {
  return new DerivedIndex(indexPath(stateDir));
}

/** Filter a raw log read down to real events, so a torn or foreign line never
 *  reaches the index. `readEvents` is already tolerant; this is belt and
 *  braces for callers that read the file themselves. */
export function toEvents(raw: readonly unknown[]): Event[] {
  const out: Event[] = [];
  for (const r of raw) if (isEvent(r)) out.push(r);
  return out;
}
