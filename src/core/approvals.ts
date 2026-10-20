/**
 * Approval rules: ask first, or allow automatically, per tool and scope.
 *
 * This is CORE, not an extension, and that placement is the load-bearing part.
 * An extension is optional by contract (CONTEXT.md: removing every extension must
 * leave a working harness), so a safety default that lives in one can vanish
 * with a single `rm`. `bash` runs unrestricted code; the thing that decides
 * whether it runs again must not be removable.
 *
 * The rule shape is deliberately small: a tool name, an optional path prefix, and
 * a verdict. Anything richer would be a policy language, and a policy language
 * is where "the sandbox" goes to die.
 *
 * The default is `ask`. A rule that does not exist must never mean "allow".
 */

export type ApprovalDecision = "allow" | "ask" | "deny";

export interface ApprovalRule {
  /** Exact tool name, e.g. `bash`, `write`, `edit`. */
  tool: string;
  /** Optional path scope. Empty means the whole tool, anywhere. */
  path: string;
  decision: ApprovalDecision;
  /** Why this rule exists. Shown in the prompt; never required. */
  note?: string;
}

export interface ApprovalRequest {
  tool: string;
  args: Record<string, unknown>;
}

export interface ApprovalVerdict {
  decision: ApprovalDecision;
  /** The rule that decided it, or null when the default applied. */
  rule: ApprovalRule | null;
  /** Human-readable justification, for the transcript. */
  reason: string;
}

export const DEFAULT_DECISION: ApprovalDecision = "ask";

/** Path-ish argument keys, in the order they are checked. A rule scoped to a
 *  path must match the argument a human would name, and every tool here uses one
 *  of these names. */
const PATH_KEYS = ["path", "file", "file_path", "target"] as const;

export function requestPath(args: Record<string, unknown>): string {
  for (const key of PATH_KEYS) {
    const v = args[key];
    if (typeof v === "string" && v !== "") return v;
  }
  return "";
}

/** A path prefix match that is neither `startsWith`-naive nor a regex.
 *  `/a/bc` must not match `/a/bcd`, and `src/` must match `src/x.ts`. */
export function pathMatches(scope: string, actual: string): boolean {
  if (scope === "") return true;
  if (actual === "") return false;
  const s = scope.replace(/\/+$/, "");
  if (s === "") return true;
  if (actual === s) return true;
  const prefix = s.endsWith("/") ? s : `${s}/`;
  return actual.startsWith(prefix);
}

export interface ApprovalTable {
  rules: ApprovalRule[];
}

export function parseRules(raw: unknown): ApprovalRule[] {
  // Accepts the array form config holds, and tolerates a `{rules:[…]}` wrapper
  // so a config file written either way loads.
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && raw !== null && Array.isArray((raw as { rules?: unknown }).rules)
      ? ((raw as { rules: unknown[] }).rules)
      : [];
  const out: ApprovalRule[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const r = item as Record<string, unknown>;
    const tool = typeof r.tool === "string" ? r.tool.trim() : "";
    if (tool === "") continue;
    const decision = r.decision;
    if (decision !== "allow" && decision !== "ask" && decision !== "deny")
      continue; // an unrecognised verdict is dropped, never defaulted to allow
    const path = typeof r.path === "string" ? r.path.trim() : "";
    const note = typeof r.note === "string" ? r.note : undefined;
    out.push({ tool, path, decision, ...(note !== undefined ? { note } : {}) });
  }
  return out;
}

export function buildApprovalTable(raw: unknown): ApprovalTable {
  return { rules: parseRules(raw) };
}

/**
 * Decide one call. Most specific wins: a rule naming a path beats a rule naming
 * only the tool, and among equals the LAST one listed wins so a later config
 * edit overrides an earlier one instead of being silently ignored.
 *
 * A `deny` at any specificity is final. Deny-first is deliberate: a broad
 * `allow` must never be able to re-open something a narrower rule closed.
 */
export function decide(
  table: ApprovalTable,
  req: ApprovalRequest,
): ApprovalVerdict {
  const actual = requestPath(req.args);
  let best: ApprovalRule | null = null;
  let bestSpecificity = -1;

  for (const rule of table.rules) {
    if (rule.tool !== req.tool) continue;
    const specificity = rule.path === "" ? 0 : 1;
    if (rule.path !== "" && !pathMatches(rule.path, actual)) continue;
    if (specificity >= bestSpecificity) {
      best = rule;
      bestSpecificity = specificity;
    }
  }

  if (best === null)
    return {
      decision: DEFAULT_DECISION,
      rule: null,
      reason: `no rule for ${req.tool}: asking`,
    };

  // A deny anywhere in the matched set is final, even if a broader allow also
  // matched. Collected in a second pass because order must not decide safety.
  const denied = table.rules.find(
    (r) => r.tool === req.tool && r.decision === "deny" &&
      (r.path === "" || pathMatches(r.path, actual)),
  );
  if (denied)
    return {
      decision: "deny",
      rule: denied,
      reason: denied.note ?? `${req.tool} is denied by rule`,
    };

  return {
    decision: best.decision,
    rule: best,
    reason:
      best.note ??
      (best.decision === "allow"
        ? `${req.tool}${best.path === "" ? "" : ` under ${best.path}`} allowed by rule`
        : `${req.tool}${best.path === "" ? "" : ` under ${best.path}`} asks by rule`),
  };
}

/** Human-readable table, for `/approvals` and the cockpit. */
export function renderTable(table: ApprovalTable): string {
  if (table.rules.length === 0)
    return `approvals: no rules; every tool call asks (default ${DEFAULT_DECISION})`;
  const lines = [`approvals: ${table.rules.length} rule(s); unmatched tools ask`];
  for (const r of table.rules) {
    const scope = r.path === "" ? "(any path)" : r.path;
    lines.push(`  ${r.decision.padEnd(5)} ${r.tool} ${scope}${r.note ? ` — ${r.note}` : ""}`);
  }
  return lines.join("\n");
}
