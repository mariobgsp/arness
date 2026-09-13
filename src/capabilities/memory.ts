/**
 * Memory capability. Core-born, global, facts only.
 *
 * Two stores under `stateDir/memory/`: `MEMORY.md` (environment, conventions,
 * lessons) and `USER.md` (who the user is). Entries are `## title` sections,
 * each optionally carrying a provenance comment (session, branch, event, tool)
 * — that is the thing worth having when recall goes wrong, and it is cheap.
 *
 * The character cap per target IS the consolidation engine: an over-budget
 * write is refused, the current entry list is handed back, and the model is
 * asked for one merged batch. Nothing is silently truncated and nothing is
 * written on refusal.
 *
 * Cache safety is the hard constraint. `snapshot()` is taken once at session
 * start and never re-read: a mid-session write changes the disk, not the
 * assembled system prompt, so the cached prefix cannot shift. New facts appear
 * in context next session. The injected block is also clamped to a token budget
 * so a hand-edited oversized file cannot blow the context window.
 *
 * Never throws: every failure is `{ok:false, output}` with a reason string.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { MemoryConfig, MemoryAdoptConfig } from "../core/config.ts";
import type { Session } from "../core/session.ts";
import { estimateTokens } from "../core/tokens.ts";
import {
  errText,
  type Tool,
  type ToolOutcome,
  type ToolRegistry,
} from "../tools/registry.ts";

export type MemoryTarget = "memory" | "user";

export const MEMORY_TARGETS: readonly MemoryTarget[] = ["memory", "user"];

/** Locked caps (CONTEXT.md): environment/conventions vs. who the user is. */
export const MEMORY_CHAR_CAP = 2200;
export const USER_CHAR_CAP = 1375;

/** Per-turn failure cap: a stubborn model must not be able to loop on refusals. */
export const MEMORY_MAX_FAILURES = 3;

/** Injection ceiling in estimated tokens. Above the two caps' natural maximum,
 *  so only a hand-edited oversized store reaches it — and then entries are
 *  dropped with a visible marker instead of flooding the prompt. */
export const MEMORY_MAX_TOKENS = 900;

export interface MemoryProvenance {
  session: string;
  branch: string;
  event: string | null;
  tool: string;
}

export interface MemoryEntry {
  target: MemoryTarget;
  title: string;
  text: string;
  provenance: MemoryProvenance | null;
}

const STORE_FILE: Record<MemoryTarget, string> = {
  memory: "MEMORY.md",
  user: "USER.md",
};

const PROVENANCE_RE =
  /^<!--\s*arness:\s*session=(\S*)\s+branch=(\S*)\s+event=(\S*)\s+tool=(\S*)\s*-->$/;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function charCap(target: MemoryTarget, cfg: MemoryConfig): number {
  return target === "user" ? cfg.userCap : cfg.memoryCap;
}

/**
 * Parse a store file. Lenient on purpose: a hand-edited or torn file must not
 * throw and must not lose what it does contain. Text before the first `## ` is
 * kept verbatim as one untitled entry, so the file round-trips.
 */
export function parseStore(text: string, target: MemoryTarget): MemoryEntry[] {
  const entries: MemoryEntry[] = [];
  let title: string | null = null;
  let body: string[] = [];

  const flush = (): void => {
    const raw = body.join("\n").trim();
    const provenance: MemoryProvenance | null = (() => {
      const last = body.findLast((l) => l.trim() !== "");
      const m = last === undefined ? null : PROVENANCE_RE.exec(last.trim());
      return m
        ? {
            session: m[1] ?? "",
            branch: m[2] ?? "",
            event: m[3] === "-" ? null : (m[3] ?? ""),
            tool: m[4] ?? "",
          }
        : null;
    })();
    const cleaned = (
      provenance
        ? body.slice(
            0,
            body.findLastIndex((l) => l.trim() !== ""),
          )
        : body
    )
      .join("\n")
      .trim();
    if (title !== null || cleaned !== "") {
      entries.push({
        target,
        title: title ?? "",
        text: cleaned,
        provenance,
      });
    }
    body = [];
  };

  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) {
      flush();
      title = line.slice(3).trim();
      continue;
    }
    body.push(line);
  }
  flush();
  return entries;
}

/** Render the store file. Untitled entries render without a heading, so a file
 *  someone typed by hand keeps its content through parse -> render. */
export function renderStore(entries: readonly MemoryEntry[]): string {
  const blocks: string[] = [];
  for (const e of entries) {
    const head = e.title === "" ? "" : `## ${e.title}\n`;
    const prov = e.provenance
      ? `\n<!-- arness: session=${e.provenance.session} branch=${e.provenance.branch} event=${e.provenance.event ?? "-"} tool=${e.provenance.tool} -->`
      : "";
    blocks.push(`${head}${e.text}`.trim() + prov);
  }
  return blocks.join("\n\n");
}

export function storeChars(entries: readonly MemoryEntry[]): number {
  return renderStore(entries).length;
}

function findEntry(entries: readonly MemoryEntry[], title: string): number {
  const needle = title.trim().toLowerCase();
  return entries.findIndex((e) => e.title.trim().toLowerCase() === needle);
}

function isDuplicate(
  entries: readonly MemoryEntry[],
  title: string,
  text: string,
): boolean {
  const t = oneLine(text);
  return entries.some(
    (e) =>
      oneLine(e.text) === t &&
      e.title.trim().toLowerCase() === title.trim().toLowerCase(),
  );
}

export interface MemoryMutation {
  entries: MemoryEntry[];
  error?: string;
  note?: string;
}

/** Pure: returns the next entry list or a reason string, never throws. */
export function addEntry(
  entries: readonly MemoryEntry[],
  args: Record<string, unknown>,
  target: MemoryTarget,
  provenance: MemoryProvenance,
): MemoryMutation {
  const text = typeof args.text === "string" ? args.text.trim() : "";
  if (text === "") return { entries: [...entries], error: "text is required" };
  const title =
    typeof args.title === "string" && args.title.trim() !== ""
      ? args.title.trim()
      : oneLine(text).slice(0, 60);
  if (isDuplicate(entries, title, text))
    return {
      entries: [...entries],
      error: `already stored under "${title}" (exact duplicate rejected)`,
    };
  const next = [...entries, { target, title, text, provenance }];
  return { entries: next, note: `added ${target}:${title}` };
}

export function replaceEntry(
  entries: readonly MemoryEntry[],
  args: Record<string, unknown>,
  target: MemoryTarget,
  provenance: MemoryProvenance,
): MemoryMutation {
  const title = typeof args.title === "string" ? args.title.trim() : "";
  if (title === "")
    return { entries: [...entries], error: "title is required" };
  const text = typeof args.text === "string" ? args.text.trim() : "";
  if (text === "") return { entries: [...entries], error: "text is required" };
  const idx = findEntry(entries, title);
  if (idx < 0)
    return { entries: [...entries], error: `no entry titled "${title}"` };
  const next = [...entries];
  next[idx] = { target, title: next[idx]?.title ?? title, text, provenance };
  return { entries: next, note: `replaced ${target}:${title}` };
}

export function removeEntry(
  entries: readonly MemoryEntry[],
  args: Record<string, unknown>,
): MemoryMutation {
  const title = typeof args.title === "string" ? args.title.trim() : "";
  if (title === "")
    return { entries: [...entries], error: "title is required" };
  const idx = findEntry(entries, title);
  if (idx < 0)
    return { entries: [...entries], error: `no entry titled "${title}"` };
  const next = [...entries];
  next.splice(idx, 1);
  return { entries: next, note: `removed "${title}"` };
}

/** One line per entry: title, provenance, and the fact itself. */
export function renderEntries(
  entries: readonly MemoryEntry[],
  label: string,
): string {
  if (entries.length === 0) return `${label}: empty`;
  const lines = [`${label}: ${entries.length}`];
  for (const e of entries) {
    const prov = e.provenance
      ? ` (${e.provenance.tool} ${e.provenance.session}/${e.provenance.branch})`
      : "";
    lines.push(
      `  [${e.title === "" ? "(untitled)" : e.title}] ${oneLine(e.text)}${prov}`,
    );
  }
  return lines.join("\n");
}

/** The frozen inject block. Deterministic order (memory, then user, file
 *  order), one line per fact, clamped to the token budget with a visible
 *  marker rather than a silent cut. */
export function renderMemoryBlock(entries: readonly MemoryEntry[]): string {
  if (entries.length === 0) return "";
  const header = `## Memory (${entries.length} facts)`;
  const lines = [header];
  let tokens = estimateTokens(header);
  let shown = 0;
  for (const e of entries) {
    const line = `- [${e.target}] ${e.title === "" ? "" : `${e.title}: `}${oneLine(e.text)}`;
    const cost = estimateTokens(line);
    if (tokens + cost > MEMORY_MAX_TOKENS) break;
    lines.push(line);
    tokens += cost;
    shown += 1;
  }
  const rest = entries.length - shown;
  if (rest > 0)
    lines.push(`- (... ${rest} more, over the memory token budget)`);
  return lines.join("\n");
}

export interface MemoryStartOptions {
  session: Session;
  dir: string;
}

export interface MemoryManager {
  stop(): void;
  /** Frozen session-start block for the system prompt. Never re-read. */
  snapshot(): string;
  /** Current stored entries for one target (live, not the frozen block). */
  facts(target: MemoryTarget): readonly MemoryEntry[];
  /** `/memory`: the stored facts, the count, and the budget used. */
  report(): string;
  /** Clear the per-turn refusal counter. Called once per turn by the host, so
   *  the failure cap bounds one turn without wedging the session forever. */
  newTurn(): void;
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

const TARGET_PROP = {
  type: "string",
  enum: [...MEMORY_TARGETS],
  description:
    "memory = environment/conventions/lessons, user = who the user is",
};

export async function startMemoryCapability(
  cfg: MemoryConfig,
  registry: ToolRegistry,
  opts: MemoryStartOptions,
): Promise<MemoryManager> {
  const { session, dir } = opts;
  const files: Record<MemoryTarget, string> = {
    memory: join(dir, STORE_FILE.memory),
    user: join(dir, STORE_FILE.user),
  };
  const state: Record<MemoryTarget, MemoryEntry[]> = { memory: [], user: [] };
  /** Last content we read or wrote per target. null = unreadable (an error,
   *  never treated as an empty store). */
  const baseline: Record<MemoryTarget, string | null> = {
    memory: "",
    user: "",
  };
  let loadError: string | null = null;
  let failures = 0;

  const provenance = (tool: string): MemoryProvenance => ({
    session: session.id,
    branch: session.currentBranchId,
    event: session.branch().headEventId ?? null,
    tool,
  });

  for (const target of MEMORY_TARGETS) {
    try {
      const text = await readFile(files[target], "utf8");
      baseline[target] = text;
      state[target] = parseStore(text, target);
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") {
        baseline[target] = "";
        state[target] = [];
      } else {
        // An unreadable store is an error, not an empty store: silently
        // starting blank would overwrite facts that are still on disk.
        baseline[target] = null;
        loadError = `${files[target]} is unreadable: ${errText(err)}`;
      }
    }
  }

  // memory.adopt: import facts from a store you already keep. Off by default;
  // nothing foreign is read unless configured. Import only — writes always land
  // in arness's own store.
  const adopted: string[] = [];
  for (const entry of cfg.adopt) {
    const imported = await adoptStore(entry, state, cfg);
    if (imported !== null) adopted.push(imported);
  }
  if (adopted.length > 0) {
    for (const target of MEMORY_TARGETS) {
      if (state[target].length === 0) continue;
      await persist(target);
    }
  }

  async function persist(target: MemoryTarget): Promise<string | null> {
    const rendered = renderStore(state[target]);
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(files[target], rendered, "utf8");
      baseline[target] = rendered;
      return null;
    } catch (err) {
      return `write to ${files[target]} failed: ${errText(err)}`;
    }
  }

  /** Have the bytes on disk changed under us? An external edit is never
   *  blind-rewritten: keep it as `.bak`, reload it as the truth, and refuse
   *  this one write so the human edit is never the thing that gets lost. */
  async function drift(target: MemoryTarget): Promise<string | null> {
    if (baseline[target] === null)
      return `${files[target]} is unreadable: refusing to write over it`;
    let disk: string;
    try {
      disk = await readFile(files[target], "utf8");
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") disk = "";
      else return `${files[target]} is unreadable: ${errText(err)}`;
    }
    if (disk === baseline[target]) return null;
    try {
      await writeFile(`${files[target]}.bak`, disk, "utf8");
    } catch {
      // best effort: the refusal below is the part that protects the edit
    }
    baseline[target] = disk;
    state[target] = parseStore(disk, target);
    return `${files[target]} changed outside arness: refused the blind rewrite, kept it as ${files[target]}.bak and reloaded it — retry the write`;
  }

  const guard = (): string | null => {
    if (loadError !== null) return loadError;
    if (failures >= MEMORY_MAX_FAILURES)
      return `${MEMORY_MAX_FAILURES} memory writes failed in a row this turn — stop and consolidate instead of retrying`;
    return null;
  };

  async function mutate(
    target: MemoryTarget,
    tool: string,
    fn: (
      entries: readonly MemoryEntry[],
      provenance: MemoryProvenance,
    ) => MemoryMutation,
  ): Promise<ToolOutcome> {
    const blocked = guard();
    if (blocked !== null)
      return { ok: false, output: `memory failed: ${blocked}` };
    const drifted = await drift(target);
    if (drifted !== null) {
      failures += 1;
      return { ok: false, output: `memory failed: ${drifted}\n${report()}` };
    }
    const result = fn(state[target], provenance(tool));
    if (result.error !== undefined) {
      failures += 1;
      return {
        ok: false,
        output: `memory failed: ${result.error}\n${renderEntries(result.entries, target)}`,
      };
    }
    const after = storeChars(result.entries);
    if (after > charCap(target, cfg)) {
      failures += 1;
      return {
        ok: false,
        output: `memory failed: ${target} would be ${after} chars, over the ${charCap(target, cfg)} cap — merge the entries below into fewer facts and resend as one batch (nothing was written)\n${renderEntries(result.entries, target)}`,
      };
    }
    state[target] = result.entries;
    const failed = await persist(target);
    if (failed !== null) {
      failures += 1;
      return { ok: false, output: `memory failed: ${failed}` };
    }
    failures = 0;
    return {
      ok: true,
      output: renderEntries(state[target], target),
      ...(result.note === undefined ? {} : { meta: { note: result.note } }),
    };
  }

  function report(): string {
    const lines: string[] = [];
    for (const target of MEMORY_TARGETS) {
      const cap = charCap(target, cfg);
      const chars = storeChars(state[target]);
      lines.push(
        `${target}: ${state[target].length} fact${state[target].length === 1 ? "" : "s"} · ${chars}/${cap} chars · ~${estimateTokens(renderStore(state[target]))} tokens`,
      );
      for (const e of state[target])
        lines.push(
          `  [${e.title === "" ? "(untitled)" : e.title}] ${oneLine(e.text)}`,
        );
    }
    const block = renderMemoryBlock(injected());
    lines.push(
      `injected block: ~${estimateTokens(block)}/${MEMORY_MAX_TOKENS} tokens, frozen at session start`,
    );
    return lines.join("\n");
  }

  /** The session's frozen inject block: built once, here, and never re-read. */
  const frozenBlock = renderMemoryBlock([...state.memory, ...state.user]);

  function injected(): readonly MemoryEntry[] {
    return [...state.memory, ...state.user];
  }

  const tools: Tool[] = [
    {
      name: "memory_add",
      description: `Store one durable fact about the ${MEMORY_TARGETS.join(" or ")}. Recall is not conversation: no task state, no summaries. An over-cap add is refused — then merge and resend once.`,
      source: "capability",
      parameters: schema(
        {
          target: TARGET_PROP,
          title: {
            type: "string",
            description: "short label, unique within the target",
          },
          text: {
            type: "string",
            description: "the fact, one or two sentences",
          },
        },
        ["target", "text"],
      ) as never,
      run: async (args) => {
        const target = parseTarget(args.target);
        if (target === null)
          return {
            ok: false,
            output: `memory failed: target must be ${MEMORY_TARGETS.join("|")}`,
          };
        return mutate(target, "memory_add", (entries, prov) =>
          addEntry(entries, args, target, prov),
        );
      },
    },
    {
      name: "memory_replace",
      description:
        "Replace the text of an existing fact, found by title. Provenance moves to this call.",
      source: "capability",
      parameters: schema(
        {
          target: TARGET_PROP,
          title: {
            type: "string",
            description: "title of the entry to replace",
          },
          text: { type: "string", description: "the new text" },
        },
        ["target", "title", "text"],
      ) as never,
      run: async (args) => {
        const target = parseTarget(args.target);
        if (target === null)
          return {
            ok: false,
            output: `memory failed: target must be ${MEMORY_TARGETS.join("|")}`,
          };
        return mutate(target, "memory_replace", (entries, prov) =>
          replaceEntry(entries, args, target, prov),
        );
      },
    },
    {
      name: "memory_remove",
      description: "Forget one fact, found by title.",
      source: "capability",
      parameters: schema(
        {
          target: TARGET_PROP,
          title: {
            type: "string",
            description: "title of the entry to remove",
          },
        },
        ["target", "title"],
      ) as never,
      run: async (args) => {
        const target = parseTarget(args.target);
        if (target === null)
          return {
            ok: false,
            output: `memory failed: target must be ${MEMORY_TARGETS.join("|")}`,
          };
        return mutate(target, "memory_remove", (entries) =>
          removeEntry(entries, args),
        );
      },
    },
    {
      name: "memory_list",
      description:
        "List stored facts and how much of each budget is used. Changes nothing, so it never counts against the failure cap.",
      source: "capability",
      parameters: schema({ target: TARGET_PROP }, []) as never,
      run: async (args) => {
        const target =
          args.target === undefined ? null : parseTarget(args.target);
        if (target === null && args.target !== undefined)
          return {
            ok: false,
            output: `memory failed: target must be ${MEMORY_TARGETS.join("|")}`,
          };
        if (loadError !== null)
          return { ok: false, output: `memory failed: ${loadError}` };
        return {
          ok: true,
          output:
            target === null ? report() : renderEntries(state[target], target),
        };
      },
    },
  ];

  for (const tool of tools) registry.register(tool);

  return {
    stop(): void {
      for (const tool of tools) registry.unregister(tool.name);
    },
    snapshot(): string {
      return frozenBlock;
    },
    facts(target: MemoryTarget): readonly MemoryEntry[] {
      // Live on-disk state, not the frozen block: /memory and tests want the
      // truth now; only the prompt must stay frozen (see snapshot()).
      return [...state[target]];
    },
    report,
    newTurn(): void {
      failures = 0;
    },
  };
}

function parseTarget(v: unknown): MemoryTarget | null {
  return MEMORY_TARGETS.includes(v as MemoryTarget)
    ? (v as MemoryTarget)
    : null;
}

/** Import a configured foreign store once, at session start. Read-only against
 *  its source: arness writes only to its own store, whatever the mode says. */
async function adoptStore(
  entry: MemoryAdoptConfig,
  state: Record<MemoryTarget, MemoryEntry[]>,
  cfg: MemoryConfig,
): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(entry.path, "utf8");
  } catch (err) {
    // Missing or unreadable: nothing adopted, and that is not a session error.
    return `${entry.name}: not adopted (${errText(err)})`;
  }
  const target: MemoryTarget = entry.name === "user" ? "user" : "memory";
  const incoming = parseStore(text, target);
  let imported = 0;
  for (const e of incoming) {
    if (isDuplicate(state[target], e.title, e.text)) continue;
    const candidate = [
      ...state[target],
      {
        ...e,
        provenance: { session: "", branch: "", event: null, tool: "adopt" },
      },
    ];
    if (storeChars(candidate) > charCap(target, cfg)) break;
    state[target] = candidate;
    imported += 1;
  }
  return `${entry.name}: adopted ${imported} of ${incoming.length}`;
}
