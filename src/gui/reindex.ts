/**
 * `reindex` — rebuild the derived index from the session logs.
 *
 * The index is disposable by construction, so this is the whole recovery story:
 * delete the file, or run this. There is no row-level migration and there never
 * will be, because the JSONL is the only record that matters and this is just a
 * read model over it.
 *
 * Rebuild is a plain replay — `INSERT OR REPLACE` keyed on (sessionId,
 * eventId) — so it cannot half-apply, and reindexing an unchanged log twice
 * produces the same rows both times. That property is asserted in
 * `test/index.test.ts` and is what makes the index trustworthy enough to show
 * a graph from.
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";

import type { ArnessConfig } from "../core/config.ts";
import { readEvents } from "../core/session.ts";
import {
  openIndex,
  SCHEMA_VERSION,
  type DerivedIndex,
  type IndexStats,
  type ReindexSession,
} from "./index-store.ts";

export interface ReindexResult extends IndexStats {
  scanned: number;
  skipped: number;
  schemaVersion: number;
}

async function listLogs(root: string): Promise<string[]> {
  const out: string[] = [];
  let dirs: string[];
  try {
    dirs = await readdir(root, { withFileTypes: true }).then((es) =>
      es.filter((e) => e.isDirectory()).map((e) => e.name),
    );
  } catch {
    return out;
  }
  for (const d of dirs) {
    const dir = join(root, d);
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    for (const f of files) if (f.endsWith(".jsonl")) out.push(join(dir, f));
  }
  return out.sort();
}

/** A session id is the last path segment minus the extension, which is the
 *  `<iso>_<id>.jsonl` shape `sessionFileName` writes. */
function sessionIdFromPath(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const stem = base.replace(/\.jsonl$/, "");
  const underscore = stem.indexOf("_");
  return underscore === -1 ? stem : stem.slice(underscore + 1);
}

export async function reindexSessions(
  cfg: ArnessConfig,
  index?: DerivedIndex,
): Promise<ReindexResult> {
  const db = index ?? openIndex(cfg.stateDir);
  try {
    const logs = await listLogs(join(cfg.stateDir, "sessions"));
    const sessions: ReindexSession[] = [];
    let skipped = 0;
    for (const path of logs) {
      let events;
      try {
        events = await readEvents(path);
      } catch {
        // An unreadable log is skipped, not fatal: one bad file must not stop
        // the recovery procedure that exists precisely for a damaged state.
        skipped += 1;
        continue;
      }
      if (events.length === 0) {
        skipped += 1;
        continue;
      }
      sessions.push({
        id: sessionIdFromPath(path),
        path,
        // The directory slug is the cwd with separators flattened; recovering
        // the exact path is not possible from the log, and nothing needs it.
        cwd: "",
        events,
        figure: figureFromEvents(events),
      });
    }
    const stats = db.reindex(sessions);
    db.setMeta("reindexedAt", new Date().toISOString());
    return { ...stats, scanned: sessions.length, skipped, schemaVersion: SCHEMA_VERSION };
  } finally {
    if (index === undefined) db.close();
  }
}

/** A figure id, if the log records one. Sessions written before figures existed
 *  simply have none, which is why this is a scan and not a filename parse. */
function figureFromEvents(
  events: readonly { kind: string; data: Record<string, unknown> }[],
): string | null {
  for (const e of events) {
    if (e.kind !== "note") continue;
    const d = e.data;
    if (typeof d.figure === "string" && d.figure !== "") return d.figure;
  }
  return null;
}
