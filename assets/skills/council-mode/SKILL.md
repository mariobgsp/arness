---
name: council-mode
description: Use when the user asks for council mode, asks to convene advisors, debate a decision, cross-examine recommendations, or wants several read-only opinions on one call. Run a bounded supervisor-mediated advisor council.
---

# Council Mode

Council mode is parent-supervised advice for a material decision with real tradeoffs. It is not free-form agent chat, implementation work, a transcript dump, or a transfer of authority.

The parent selects the roster, relays only curated claims, decides validity, and writes the memo. Advisors stay read-only and never see each other's output.

## Roster

Pick 2–3 advisors, never more than four. Each one is a `task` dispatched with role `advisor`, whose tool allowlist is `read`, `grep`, `find`, `ls`, `bash` — read-only by construction, never a writer.

Distinct stances come from the prompt, not from invented tooling: give each advisor a **different framing of the same question** (cost, risk, reversal cost, who is blocked by it) and say in the memo what framing each one ran. Do not dispatch two advisors with the same framing and count the agreement.

If only one advisor's worth of context is available, degrade openly: run the single consultation, label it **degraded mode**, and do not present it as a council.

Arness runs `task` children one at a time in v1, so a "parallel" council is sequential in practice and each advisor cannot see the previous one's answer — which is what makes them independent. Use `crew_spawn` when the advisors should genuinely run while you keep working, collecting each with `crew_result`.

## Passes

Pass 1 is independent reports. Pass 2 is one cross-exam. Run Pass 3 only when the user asked for it and a material dispute can still be settled by evidence. Never run an unbounded loop.

## Protocol

1. Write the council brief: question, scope, non-goals, evidence targets, roster, and pass cap.
2. Tell the user the roster and the pass cap.
3. Pass 1: dispatch one `task` per advisor (role `advisor`), each with the brief plus its own framing. Do not pass any advisor another's output.
4. Report one aggregate Pass 1 receipt: how many answered, how many agree, how many dispute, and whether Pass 2 is needed.
5. Synthesize the claim matrix in the parent: agreements, disputed claims, missing proof, owner decisions, and at most five material relay claims per advisor.
6. For Pass 2, tell the user which claims are relayed and why they matter, then re-dispatch each advisor with its Pass 1 report plus a curated challenge packet. A fresh child is a **fresh-context fallback**, so label it that way rather than calling it true cross-exam.
7. Stop at convergence, pass cap, a failed advisor, or user interruption. The parent writes the final memo.

Bound the work through the roster, the pass cap, and report length — not by clamping a child's token or tool budget.

## Memo

Converged means no disputed claim remains that both affects the recommendation and can plausibly be settled by advisor evidence. Put unresolved disputes in owner decisions. Do not add a round for polish or symmetry.

The memo states:

- question and scope
- recommendation and rationale
- accepted and rejected feedback with reasons
- owner decisions
- evidence, with file:line, and the role name of each advisor
- confidence and what would change the decision
- roster, framings, passes, and any degraded or fresh-context fallback

Identify advisors by the framing you gave them. Escalate to a writer — a `task` with role `builder` — only after the memo, and only when the user asks.
