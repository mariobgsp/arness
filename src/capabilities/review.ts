/**
 * Auto-learn review branch.
 *
 * The harness periodically reviews recent work and extracts DURABLE facts into
 * memory, so the operator does not have to retype standing preferences.
 *
 * It runs on a FORK, never on the working branch — the same reason forks replace
 * compaction here. The review's instruction, its probing and its reasoning are
 * conversation nobody wants in the context that answers the next message.
 * `forkBranch` copies nothing, so the review's prefix IS the working branch's
 * prefix, which is what makes the fork's cache warm by construction rather than
 * by special-casing. The head stays byte-identical because the review reuses the
 * session's frozen system prompt verbatim and carries its instruction as an
 * ordinary user message on the fork branch.
 *
 * Facts only, and candidates are filtered before they can reach the store. An
 * empty, duplicate or over-budget candidate is refused by the memory capability
 * itself (one implementation, not two); a secret-shaped candidate is dropped
 * here — with a note, never stored, and the note never echoes the candidate.
 *
 * Caps are enforced, not documented: facts per review, input tokens considered,
 * output tokens on the wire, and a whole-review ceiling. Over a cap the review
 * stops and says which one.
 *
 * Fail open, always. Every trigger returns an outcome: a provider error, a
 * timeout, a parse failure or any throw leaves the session on its working
 * branch, records the reason as a note on the review branch, and never reaches
 * the turn that triggered it.
 */

import type { ArnessConfig, ReviewConfig } from "../core/config.ts";
import { optimizeOptions, runTurn } from "../core/loop.ts";
import type { Session } from "../core/session.ts";
import { estimateTokens, formatCount } from "../core/tokens.ts";
import type { Provider } from "../providers/types.ts";
import { buildRequest } from "../optimizer/index.ts";
import { ToolRegistry, errText, type Tool } from "../tools/registry.ts";
import { storeChars, type MemoryManager } from "./memory.ts";

/** The review writes through the memory capability and nothing else. */
export const REVIEW_TOOL_PREFIX = "memory_";

export interface ReviewCaps {
  /** Facts one review may write. */
  maxFacts: number;
  /** Input tokens the review is allowed to consider; over it, no request is sent. */
  maxInputTokens: number;
  /** Output tokens for one extraction call, enforced at the wire by the clamp. */
  maxOutputTokens: number;
  /** Whole-review ceiling: input + output of the extraction turn. */
  maxReviewTokens: number;
  /** Provider calls the extraction turn may make. */
  maxCalls: number;
}

export const REVIEW_CAPS: ReviewCaps = {
  maxFacts: 5,
  maxInputTokens: 40_000,
  maxOutputTokens: 1500,
  maxReviewTokens: 60_000,
  maxCalls: 3,
};

/** A session with less than this much on the working branch has nothing worth
 *  reviewing, and a review would cost more than it could possibly learn. */
export const REVIEW_MIN_EVENTS = 6;

/**
 * The extraction instruction. Deterministic by construction — no timestamp, no
 * session id — because it lands in a request whose prefix must stay stable.
 */
export const REVIEW_PROMPT = `Review the work above and record only what will still be true next week.

Use the memory tools and nothing else. Record:
- standing preferences and conventions the operator stated or enforced
- environment facts: paths, commands, versions, machine constraints
- decisions that were made and are meant to hold

Never record:
- transcripts, or what was said and asked in this session
- task state, plans, progress, or anything that expires when the task ends
- summaries of code, files, or diffs
- anything already recorded in the repository (AGENTS.md, README, code comments) or already in the memory list

One or two sentences per fact, self-contained, phrased so it is useful without this conversation. Call memory_list first if you are unsure what is already stored. If nothing durable was learned, reply with the single word NOTHING and store nothing.`;

export type ReviewTrigger = "manual" | "cadence" | "session_end";

export type ReviewStatus =
  | "learned"
  | "empty"
  | "skipped"
  | "capped"
  | "failed";

export interface ReviewCost {
  input: number;
  output: number;
  cachedRead: number;
  total: number;
}

export interface ReviewOutcome {
  status: ReviewStatus;
  /** One line: what was learned, why it was skipped, or which cap stopped it. */
  reason: string;
  /** The fork the review ran on; null when nothing was forked. */
  branchId: string | null;
  /** Titles of the facts this review wrote. */
  facts: string[];
  /** Candidates the memory capability refused, with its reason. */
  rejected: string[];
  /** Candidates this review refused. Labels only, never the candidate text. */
  dropped: string[];
  cost: ReviewCost;
}

export interface ReviewDeps {
  session: Session;
  provider: Provider;
  /** The session's live registry. Its memory tools are the review's only tools. */
  registry: ToolRegistry;
  memory: MemoryManager;
  config: ArnessConfig;
  /** The session's frozen system prompt, reused verbatim: a different head
   *  would invalidate the prefix and make the fork cost full price. */
  systemPrompt: string;
  ledgerPath?: string;
  caps?: Partial<ReviewCaps>;
  signal?: AbortSignal;
}

export interface ReviewManager {
  /** Run a review now. Never throws; the outcome says what happened. */
  run(trigger: ReviewTrigger): Promise<ReviewOutcome>;
  /** After a completed turn: runs a review when the cadence fires, else null. */
  turnDone(ok: boolean): Promise<ReviewOutcome | null>;
  /** At session end: runs one review when configured, else null. */
  sessionEnd(): Promise<ReviewOutcome | null>;
}

interface RunState {
  facts: string[];
  rejected: string[];
  dropped: string[];
  capReason: string | null;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function skipped(reason: string): ReviewOutcome {
  return {
    status: "skipped",
    reason,
    branchId: null,
    facts: [],
    rejected: [],
    dropped: [],
    cost: { input: 0, output: 0, cachedRead: 0, total: 0 },
  };
}

/**
 * Secret shapes. A candidate that matches one is dropped rather than stored,
 * because memory is injected into every future session's prompt and a key in
 * there is leaked to every provider request from then on. Each pattern is
 * deliberately broad: dropping a borderline fact costs one review, storing a
 * credential costs the credential. The LABEL is reported; the match is not.
 */
const SECRET_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: "a bearer token", re: /\bbearer\s+[A-Za-z0-9._~+/=-]{12,}/i },
  {
    label: "a key with a credential prefix",
    re: /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|glpat|xox[aboprs]|AKIA|ASIA|hf|np)[-_][A-Za-z0-9_-]{10,}/,
  },
  {
    label: "a JSON web token",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./,
  },
  {
    label: "an assigned credential",
    re: /(api[_-]?key|secret|password|passwd|passphrase|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|credential)s?\s*(?:[:=]|is)\s*\S{6,}/i,
  },
  { label: "a long hex-shaped key", re: /\b[0-9a-fA-F]{32,}\b/ },
  { label: "a long base64-shaped key", re: /\b[A-Za-z0-9+/]{40,}={0,2}\b/ },
];

/** The first secret shape this text matches, as a label safe to show. */
export function findSecret(text: string): string | null {
  for (const pattern of SECRET_PATTERNS)
    if (pattern.re.test(text)) return pattern.label;
  return null;
}

/**
 * The whitelist registry: this session's memory tools and nothing else. They are
 * the SAME tools, not a second memory store — a copy would write the same file
 * behind the live manager's back and its drift guard would then refuse the next
 * real write.
 *
 * `memory_add` (and any replace carrying text) passes two gates first: the fact
 * cap, which stops the review instead of arguing with the model, and the secret
 * filter, which drops the candidate with a note. Everything else the memory
 * capability already enforces — empty text, exact duplicates, the char budget —
 * and its refusal is what this records as rejected.
 */
function reviewTools(
  host: ToolRegistry,
  caps: ReviewCaps,
  state: RunState,
  stop: () => void,
): ToolRegistry {
  const registry = new ToolRegistry();
  for (const spec of host.specs()) {
    if (!spec.name.startsWith(REVIEW_TOOL_PREFIX)) continue;
    const tool = host.get(spec.name);
    if (tool === undefined) continue;
    const wrapped: Tool = {
      ...tool,
      run: async (args, ctx) => {
        const text = typeof args.text === "string" ? args.text : "";
        const candidate =
          `${typeof args.title === "string" ? args.title : ""} ${text}`.trim();
        if (candidate !== "") {
          if (state.facts.length >= caps.maxFacts) {
            state.capReason = `the fact cap (${caps.maxFacts} facts per review) is reached`;
            stop();
            return {
              ok: false,
              output: `review stopped: ${state.capReason}; nothing more is stored`,
            };
          }
          const secret = findSecret(candidate);
          if (secret !== null) {
            state.dropped.push(secret);
            return {
              ok: false,
              output: `review dropped the candidate: it looks like ${secret}. Credentials are never stored — omit them and resend without the value.`,
            };
          }
        }
        const outcome = await tool.run(args, ctx);
        if (outcome.ok) {
          if (tool.name === "memory_add")
            state.facts.push(
              typeof args.title === "string" && args.title.trim() !== ""
                ? args.title.trim()
                : oneLine(text).slice(0, 60),
            );
        } else {
          state.rejected.push(oneLine(outcome.output).slice(0, 200));
        }
        return outcome;
      },
    };
    registry.register(wrapped);
  }
  return registry;
}

/** The note that makes a review visible to `/branches`, `/savings` and the
 *  next session: it lives on the review branch, never on the working one. */
async function note(
  session: Session,
  trigger: ReviewTrigger,
  outcome: ReviewOutcome,
): Promise<void> {
  try {
    await session.appendEvent("note", {
      kind: "review",
      trigger,
      status: outcome.status,
      reason: outcome.reason,
      facts: outcome.facts,
      dropped: outcome.dropped,
      cost: outcome.cost,
    });
  } catch {
    // observability only: a note that cannot be written must not fail anything
  }
}

export function startReviewCapability(
  cfg: ReviewConfig,
  deps: ReviewDeps,
): ReviewManager {
  const caps: ReviewCaps = { ...REVIEW_CAPS, ...deps.caps };
  const { session, config, memory } = deps;
  /** The head this manager last reviewed; a review on the same head would learn
   *  the same facts twice. */
  let lastReviewed: string | null = null;
  let running = false;
  let turns = 0;

  async function review(trigger: ReviewTrigger): Promise<ReviewOutcome> {
    if (running)
      return skipped(
        "skipped: a review is already running (one at a time per session)",
      );
    running = true;
    try {
      return await extract(trigger);
    } catch (err) {
      // Nothing below is allowed to reach the turn that asked for this.
      return {
        status: "failed",
        reason: `the review threw: ${errText(err)}`,
        branchId: null,
        facts: [],
        rejected: [],
        dropped: [],
        cost: { input: 0, output: 0, cachedRead: 0, total: 0 },
      };
    } finally {
      running = false;
    }
  }

  async function extract(trigger: ReviewTrigger): Promise<ReviewOutcome> {
    const parentId = session.currentBranchId;
    const head = session.branch(parentId).headEventId;
    if (head === null)
      return skipped("skipped: the working branch is empty, nothing to review");
    if (head === lastReviewed)
      return skipped("skipped: nothing new since the last review");

    const events = session.eventsOf(parentId);
    if (events.length < REVIEW_MIN_EVENTS)
      return skipped(
        `skipped: ${events.length} events on this branch, under the ${REVIEW_MIN_EVENTS}-event floor`,
      );

    const used = storeChars(memory.facts("memory"));
    if (used >= config.memory.memoryCap)
      return skipped(
        `skipped: memory is at its budget (${used}/${config.memory.memoryCap} chars) — consolidate before reviewing`,
      );

    // Pre-flight, on the working branch and BEFORE the fork: the fork's prefix
    // is this branch's prefix plus the review prompt, so an over-budget review
    // never touches the log at all.
    const state: RunState = {
      facts: [],
      rejected: [],
      dropped: [],
      capReason: null,
    };
    const controller = new AbortController();
    const onOuterAbort = (): void => controller.abort();
    deps.signal?.addEventListener("abort", onOuterAbort, { once: true });
    const tools = reviewTools(deps.registry, caps, state, () =>
      controller.abort(),
    );
    const requestedMaxTokens =
      config.maxTokens === null
        ? caps.maxOutputTokens
        : Math.min(config.maxTokens, caps.maxOutputTokens);
    // The floor exists so a clamp never lands on nothing; here it also must not
    // lift the review's own cap, so the cap becomes the floor for this call.
    const budget = {
      requestedMaxTokens,
      maxTokensFloor: Math.min(
        config.optimizer.maxTokensFloor,
        requestedMaxTokens,
      ),
    };
    const optimize = optimizeOptions(config, budget);

    try {
      const { report } = buildRequest(session, parentId, {
        ...optimize,
        systemPrompt: deps.systemPrompt,
        tools: tools.specs(),
        stream: true,
      });
      const considered = report.estInput + estimateTokens(REVIEW_PROMPT);
      if (report.refused !== null)
        return {
          ...skipped(
            `stopped: the review prompt cannot fit the window (${report.refused})`,
          ),
          status: "capped" as const,
        };
      if (considered > caps.maxInputTokens)
        return {
          ...skipped(
            `stopped: the review would consider ~${considered} input tokens, over the ${caps.maxInputTokens}-token cap (no request sent)`,
          ),
          status: "capped" as const,
        };

      let branchId: string;
      try {
        branchId = (await session.forkBranch(head)).id;
      } catch (err) {
        return skipped(
          `skipped: could not fork a review branch (${errText(err)})`,
        );
      }

      try {
        const result = await runTurn(
          {
            provider: deps.provider,
            session,
            registry: tools,
            config,
            cwd: config.cwd,
            maxSteps: caps.maxCalls,
            signal: controller.signal,
            ...(deps.ledgerPath === undefined
              ? {}
              : { ledgerPath: deps.ledgerPath }),
            systemPrompt: deps.systemPrompt,
            optimize: budget,
          },
          REVIEW_PROMPT,
        );
        const cost: ReviewCost = {
          input: result.usage.input,
          output: result.usage.output,
          cachedRead: result.usage.cachedRead,
          total: result.usage.input + result.usage.output,
        };
        const outcome = classify(result, state, cost, caps, branchId);
        if (outcome.status !== "failed") lastReviewed = head;
        await note(session, trigger, outcome);
        return outcome;
      } finally {
        // The working branch is where the review started, whatever happened.
        // The switch event lands on the review branch, so the working branch's
        // own event list is untouched.
        try {
          await session.switchBranch(parentId);
        } catch {
          // an unwritable log is a session-wide failure, not this review's
        }
      }
    } finally {
      deps.signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  return {
    run: review,
    async turnDone(ok: boolean): Promise<ReviewOutcome | null> {
      // Off by default: with everyTurns 0 this returns before anything is
      // forked and before a token is spent.
      if (!ok) return null;
      turns += 1;
      if (cfg.everyTurns <= 0 || turns % cfg.everyTurns !== 0) return null;
      return review("cadence");
    },
    async sessionEnd(): Promise<ReviewOutcome | null> {
      if (!cfg.onSessionEnd) return null;
      return review("session_end");
    },
  };
}

/** Turn a completed extraction turn into an outcome. A cap wins over a failure
 *  only when the cap is what stopped the run. */
function classify(
  result: { error: string | null; aborted: boolean; steps: number },
  state: RunState,
  cost: ReviewCost,
  caps: ReviewCaps,
  branchId: string,
): ReviewOutcome {
  const base = {
    branchId,
    facts: state.facts,
    rejected: state.rejected,
    dropped: state.dropped,
    cost,
  };
  if (state.capReason !== null)
    return { ...base, status: "capped", reason: state.capReason };
  if (result.error !== null)
    return {
      ...base,
      status: "failed",
      reason: `the extraction turn failed: ${result.error}`,
    };
  if (result.aborted)
    return { ...base, status: "failed", reason: "the review was aborted" };
  if (cost.output >= caps.maxOutputTokens)
    return {
      ...base,
      status: "capped",
      reason: `the output cap (${caps.maxOutputTokens} tokens) is reached`,
    };
  if (cost.total > caps.maxReviewTokens)
    return {
      ...base,
      status: "capped",
      reason: `the review spent ${cost.total} tokens, over the ${caps.maxReviewTokens}-token ceiling`,
    };
  if (state.facts.length === 0)
    return {
      ...base,
      status: "empty",
      reason:
        state.rejected.length > 0 || state.dropped.length > 0
          ? "nothing durable was stored: every candidate was refused"
          : "nothing durable was found",
    };
  return {
    ...base,
    status: "learned",
    reason: `learned ${state.facts.length} fact${state.facts.length === 1 ? "" : "s"}`,
  };
}

/** `/learn`'s report and the host's one-line summary: what was learned, what it
 *  cost, and every candidate that was refused on the way. */
export function formatReview(o: ReviewOutcome): string {
  const where = o.branchId === null ? "" : ` on ${o.branchId}`;
  const cost = `cost ${formatCount(o.cost.input)} in / ${formatCount(o.cost.output)} out${
    o.cost.cachedRead > 0 ? ` (${formatCount(o.cost.cachedRead)} cached)` : ""
  }`;
  const head =
    o.status === "learned"
      ? `review${where}: ${o.reason} · ${cost}`
      : o.status === "empty"
        ? `review${where}: ${o.reason} · ${cost}`
        : o.status === "capped"
          ? `review${where} stopped: ${o.reason} · ${cost}`
          : o.status === "failed"
            ? `review failed: ${o.reason} (the session is untouched)`
            : `review ${o.reason}`;
  const lines = [head];
  for (const title of o.facts) lines.push(`  + ${title}`);
  if (o.dropped.length > 0)
    lines.push(
      `  dropped ${o.dropped.length} candidate${o.dropped.length === 1 ? "" : "s"}: ${o.dropped.join("; ")} — never stored`,
    );
  for (const reason of o.rejected) lines.push(`  refused: ${reason}`);
  return lines.join("\n");
}
