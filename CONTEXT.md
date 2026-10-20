# arness — context

A local, personal AI coding harness. CLI, self-contained, lean by construction.

Written for agents and for future-me. Vocabulary first, then the boundaries that
stop this from turning into the thing it replaces.

## Why this exists

A harness you own is one you can change. arness is deliberately independent: own
extension contract, own asset formats, own storage, no compatibility shim with
anything else. Two things it does that a conventional harness does not:

1. **Fork instead of compaction.** Context never gets summarized and thrown away;
   you branch from an earlier event and continue, with the old branch intact.
2. **Native prompt-cache and token optimization.** The local `routre` gateway is
   absorbed — arness speaks the provider wire formats itself, with routre as a
   base URL until the native implementation covers it, then routre is retired.

## Vocabulary

- **Event** — immutable record appended to a session log. The only thing ever
  written. Kinds: `user_message`, `assistant_message`, `tool_call`, `tool_result`,
  `usage`, `fork`, `branch_switch`, `note`, `error`.
- **Session** — one append-only JSONL log of Events, plus its branch table.
  The unit of storage on disk.
- **Branch** — a named pointer `{id, headEventId, parentBranchId, forkedAtEventId}`
  into a session log. The live conversation is always some branch.
- **Fork** — creating a new Branch from any prior Event. No message copying, no
  summarization, no loss. **This replaces compaction.**
- **Turn** — one assistant cycle: build request → stream → collect tool calls →
  run them → append results. A turn emits Events; it does not own state.
- **Context view** — the message array materialized for a Branch. Always
  materialized *through* the optimizer, never assembled ad hoc.
- **Optimizer** — two concerns behind one seam: *cache optimizer* (stable prompt
  prefix + provider cache breakpoints) and *token optimizer* (dedup, budget,
  prune). Both must report measurable savings.
- **Provider** — wire adapter (openai-compatible, anthropic). Base URL may point at
  a vendor directly or at routre; nothing else in arness knows the difference.
- **Tool** — model-invocable function with a schema. Owned by core, by a
  capability, or by an extension. One registry, one namespace rule.
- **Capability** — a core-built subsystem that surfaces tools or status: MCP, LSP,
  browser search, agent delegation, token accounting, memory. **Core, not
  extensions.**
- **Extension** — user-authored module registering tools/commands/hooks. Always
  optional; removing every extension must leave a fully working harness.
- **Figure** — a persistent assistant identity you author and return to. A
  **Role** promoted from ephemeral subagent spawn-craft: it gains its own
  sessions, its own durable rules, and its own place in the cockpit. Not a
  subagent (those are spawned per task and discarded); not an extension (those
  add capabilities, not identity).
- **Cockpit** — the GUI surface, reached via `arness gui`. A front-end, not a
  second harness: same core, same store, same loop, one process.
- **Derived index** — a `node:sqlite` read model built *from* the session log.
  Disposable, rebuildable, never authoritative, never hand-edited.
- **Figure switch** — a distinct cache-miss cause: a different figure means a
  different system prefix, so a re-read on switch is expected, not a fault.

## Boundaries (the load-bearing rule)

    core  = loop, session store, context view, providers, tools, TUI, host,
            cockpit (incl. memory and token accounting)
    ext   = optional plugins; never required, never a core dependency

**One host, two front-ends.** The TUI and the cockpit are both core, and both sit
on a single `createSessionHost()` (`src/core/session-host.ts`) that assembles
config, session, capabilities and extensions. There is exactly one implementation
of "start a working session". Neither front-end is required by the other, and each
is verified alone.

This is a different object from the *extension* host (`src/ext/host.ts`,
`ArnessHost`) — that one is per-extension and revocable, this one is
whole-process and not. The distinct names are load-bearing.

Browser search and agent/subagent delegation are **capabilities** — born with the
harness. Extensions exist for your additions, and for third-party integration later.

## Locked decisions

1. **Runtime: node v26.8.1 with native TS type-stripping. No bundler, no build step
   for the CLI, the TUI or the cockpit server.**
   Node is already installed and strips types by default, `node --test` is built in,
   and `tsconfig` covers checking. A compiled single-binary approach would add roughly
   89 MB of runtime for a personal CLI that already has a runtime. Consequences
   accepted: ESM only, real `.ts` extensions on relative imports, and **erasable syntax
   only** (no enum, namespace, parameter properties, decorators), enforced by
   `erasableSyntaxOnly` plus a `tsc --noEmit` check.

   **One exception, and it is bounded: the desktop shell.** `src-tauri/` is a Rust
   crate whose whole job is to run `arness gui --no-open`, read the loopback URL that
   server prints, and point a frameless webview at it. It is not the CLI runtime — the
   CLI and the cockpit server are still node — and it owns no session, no transport and
   no agent logic. The 89 MB above does not apply to it: it adds about 5 MB and buys a
   native window over a front-end that already exists. In development it resolves
   `arness` from `PATH`; a release bundle carries the binary beside the executable.
   Everything else still holds for it: the front-end remains hand-written with no
   framework, no bundler and no build step, and its colour still comes only from the 12
   theme tokens below. `typescript` is the only devDependency of the node side; cargo
   is the shell's.
2. **Own extension API.** No compatibility shim with any other harness. Port existing
   local extensions by hand; inherit no foreign contracts.
3. **Own asset formats** for skills, prompts, roles and memory. Foreign frontmatter
   keys are preserved in a `meta` bag rather than dropped, so nothing is silently lost
   — but arness reads its own directories and never another harness's.
4. **Sessions: append-only event log, fork by pointer.** One JSONL per session; a fork
   is a new branch reference (no copying). This makes instant forks cheap, keeps disk
   flat, and makes prompt-prefix stability natural.
5. **Forking is the context strategy.** Compaction is not the default and not in v0.
   If context gets long, fork from an earlier event and continue; the old branch stays.
6. **routre is absorbed, then retired.** arness speaks provider wire formats directly
   and can point its base URL at routre meanwhile. Once native cache + token
   optimization covers it, routre is switched off.
7. **Optimization is measured, not asserted.** Every optimizer reports tokens
   before/after and cache-hit influence, or it does not ship.
8. **Theme: follow omarchy, with two builtin variants.** arness reads the staged
   omarchy theme for the ~12 tokens it actually uses, and ships an
   `arness.json.tpl` under `~/.config/omarchy/themed/` so omarchy themes it like any
   other application. Reimplementing the full token cascade is out of scope;
   `omarchy-theme-color --all` is the golden reference. Builtin palettes are **dark
   (the default) and light** — two variants, not one:
   - `theme.mode: "auto"` (default) — use omarchy when a staged theme exists. Any token
     omarchy does not supply falls back to the builtin variant **matching omarchy's own
     `mode`**, so a light omarchy theme never degrades into dark constants. With no
     omarchy theme at all, the fallback is builtin **dark**.
   - `"dark"` / `"light"` — force that builtin palette, ignoring omarchy.
   `loadTheme()` reports `{theme, source, variant}`, and `--print-theme` prints all three.
9. **Optimizer scope = cache breakpoints + prefix stability + tool-output compression
   - max_tokens clamp.** In-flight coalescing is **deferred**: the local gateway ran for
   a long time without it and still left prompt caching disabled, so it was never the
   bottleneck. The ledger's repeat-body count is deliberately scoped to one session and
   a short time window, because only *concurrent* identical requests can be coalesced —
   repeats across separate processes are sequential and coalescing them is impossible.
   A first unscoped count looked like 27% wasted input and was measuring exactly those
   sequential repeats, i.e. nothing coalescible. If an in-session, concurrent count ever
   shows >=1% wasted tokens, adding coalescing is about ten lines.
10. **Token accounting is core.** Live tokens/s, time-to-first-token, per-turn
    in/out/cache/reasoning, context-used %, and session totals are built in. Estimate
    from `chars/4` with a `~` marker until provider usage lands, then switch to real
    numbers; count reasoning tokens as output; throttle status updates to ~100 ms.
    Two consequences: the provider stream callback must expose a first-token timestamp
    and per-delta sizes, and **there is exactly one `chars/4` estimator in the
    codebase** — the optimizer and the counter share it or the numbers will disagree.
11. **Cache behaviour is diagnosed in token counts, never as a boolean.** Every turn
    records how many prompt tokens missed the cache and how many had to be re-read,
    and whether the system head changed (our fault) or the prefix was evicted (the
    provider's TTL). An in-transcript notice reports the cost — `4,082 tokens re-read`
    is actionable and "cache miss" is not. `notices.cacheMiss` is on by default, and
    the ledger records the miss regardless, so `/savings` can total it. Note the
    ceiling: the newest tokens can never be cached, so 100% is unreachable and a low
    aggregate usually means short sessions, not a broken prefix.
12. **Zero foreign references, mechanically checked.** No code, config, default,
    runtime path, identifier or user-facing string in this repository names another
    harness, its packages, or its publisher. A guard (`scripts/check-names.mjs`)
    fails the repo if one appears; it scans source, config, and docs, and forbids
    one bare token, one scope, and a fixed package list. Decisions here are stated
    on their own reasoning, never on "the other one does X". Design references for
    humans live in `docs/inspiration.md`, which the guard skips by name — the rule
    exists to prevent accidental *inheritance of a foreign contract*, and a
    design note is not inheritance. The guard enforces what it can check; it does
    not extend to prose it was never written to parse.

## Memory and auto-learn (locked)

**Store.** arness owns its memory: `~/.local/state/arness/memory/{MEMORY.md,USER.md}`.
Independent by default — no foreign store is read or written unless configured. A
config hook (`memory.adopt: [{name, path, mode: "read"|"readwrite"}]`) lets you attach
an external store you already keep, which is the *only* way a foreign memory file
enters the picture. Two targets, both written by the model's own tool: `memory`
(environment, conventions, lessons) and `user` (who the user is).

**Write path.** A `memory` tool with `add`/`replace`/`remove`/`list`, section-delimited
entries, char-capped (`memory` 2200, `user` 1375). The cap *is* the consolidation
engine: an over-budget add returns an error listing current entries and demands a
single merged batch, with a per-turn failure cap of 3 so a stubborn model cannot loop.
Exact-duplicate adds are rejected. Provenance (session id, branch id, event id, tool
name) **is** persisted per entry — this is the thing most wanted when recall goes
wrong, and it is cheap to keep. External-write drift guard: if the file changed outside
arness, refuse the blind rewrite, write a `.bak`, and surface it. An unreadable file is
an error, never treated as empty.

**Injection.** A **frozen snapshot** rendered into the system prompt at session start
and never mutated mid-session — mutating it would invalidate the prompt prefix every
turn. New memories land on disk immediately and appear in context next session, or on
explicit reload. These two rules together are what keeps memory from fighting the cache
optimizer.

**Auto-learn.** A counter-gated post-turn **review branch**: fork the session at the
current event, run a bounded extraction pass whose only writable tool is `memory`, and
append its result as events on that branch. Facts and preferences only — no skill
authoring in v0. Default ON, hard-capped: turn counter, max provider calls, an
input-token budget, skipped on trivial prompts, inside subagents, and on interrupted
turns. Because a fork is a pointer and the prefix is stable, the review reads a warm
cache **by construction** rather than by special-casing — that is what makes this cheap
here. Every review writes a ledger row, so `/savings` reports what auto-learn cost and
what it produced.

**Feedback.** Memory gets accounting: each entry tracks injection count and
last-selected turn, and the ledger records whether each review yielded anything.
An entry never selected, and a review that never writes, are both visible — the
signal for tuning cadence or switching it off.

> **Now implemented.** `MemoryEntry` carries `injections` and `lastTurn`, written
> through the memory manager's own drift-guarded writer so a usage bump can never
> overwrite a hand edit. `/memory` reports both, plus the count of stored facts
> that did not fit the inject budget — an entry that never fits never reaches the
> model, and counting it as injected would be a lie. Selection and rendering share
> one `budgetedEntries()` so the two can never disagree.

**Scope.** Global only. No per-project memory in v0.

## Recon findings (answered — do not re-derive)

**No MCP and no LSP exist in the tooling on this machine.** Both are new builds for
arness, not ports. The diagnostics tooling you use today is a standalone package, not
part of any harness core.

**A conventional harness's agent loop is small** — roughly 120 lines of pure logic
(stream, collect tool calls, execute, append, repeat). Nothing about it justifies a
framework.

**Its TUI is a hand-written ANSI renderer** with ~16 ms render coalescing, and it is by
far the largest surface in the codebase. That is where lean pays off most.

**Compaction** triggers when context exceeds roughly `window − 16k` tokens, keeping the
most recent ~20k tokens via an LLM summary. arness replaces this with fork-by-pointer.

**Wire contract (verified live, not inferred).** Fixtures committed at
`test/fixtures/sse-text.txt` and `test/fixtures/sse-toolcall.txt`:

- **`usage` is a hybrid object** — OpenAI and Anthropic shapes in the *same* response:
  `prompt_tokens_details.cached_tokens` **and** `cache_creation_input_tokens`, plus
  `completion_tokens_details.reasoning_tokens`. Read both dialects; tolerate absence.
- **Reasoning arrives in its own field**, not in `content`. An adapter reading only
  `content` silently emits nothing on reasoning-heavy turns.
- **`reasoning_tokens` count against `max_tokens`.** Empirically `max_tokens: 16`
  produced 16 reasoning tokens, 0 content, `finish_reason: "length"`. Hence the clamp
  floor, and reasoning needs its own budget separate from the answer budget.
- **Streamed tool-call arguments arrive as fragments** to be concatenated (`{`, `"`,
  `path`, …); `id` and `name` appear only on the first chunk.
- **The echoed `model` field can change mid-stream** — do not trust the first chunk, and
  do not use it as a cache key. This is fallback routing in action, and it is exactly
  why the `max_tokens` clamp exists.
- Both bare and prefixed model ID forms are accepted by the local gateway.

**Machine.** 14 GB RAM (9.8 free), 16 cores, node v26.8.1, no bun.

**Local assets worth importing:** skills ~456K, extensions ~148K, agent roles ~28K,
memory ~540K. Three of four local extensions import a foreign runtime package and must
be **rewritten** onto arness's API rather than ported. Role frontmatter carries foreign
keys that a naive loader drops — hence the `meta` bag. One extension ships a Python
daemon and is not a pure-TS asset.

## Non-goals

Not v0, and not to be smuggled in early: plugin marketplace, multi-user or remote
sessions, cloud sync, config compatibility with any other harness. No dependency
without a written justification in the plan.

**Amended (see `GUI-PLAN.md`):** a web UI, a database and a service framework are
in scope, narrowly. `arness gui` serves a local browser cockpit — loopback bind
only, one user, one session at a time. Its index is a **derived** read model over
the session log, rebuildable and never authoritative. This is not a service
framework and not a second harness: there is no auth beyond a per-launch token, no
sharing, and no second writer of record.

## Layout (provisional — the planner confirms)

    src/main.ts            entry: parse args, wire core
    src/core/              loop, session, session-host, context, config, tokens
    src/providers/         wire adapters
    src/tools/             registry + built-ins
    src/capabilities/      mcp, lsp, search, agents, memory, prompts
    src/optimizer/         the request seam + RTK + savings ledger
    src/tui/               render + theme (omarchy)
    src/gui/               cockpit: server, derived index, client, figures
    src/ext/               extension contract — the only stable public seam
    assets/                imported skills, prompts, roles, figures, omarchy template
    assets/prompts/        arness-owned prompt text: *.md units, *.demands.md,
                           budgets.md. Audited by `prompt_audit`
    scripts/check-names.mjs  guard: no foreign harness references

## Cockpit (locked)

**Shape.** `arness gui` serves a local browser cockpit over the same core the
TUI uses. One process, one session, one loop, one host (`createHost()`). The TUI
is **not** deprecated; **three front-ends** — TUI, browser cockpit, and the
desktop shell under `src-tauri/` (decision #1) — are permanent, all three are
served by the same cockpit server, and each is verified alone.

**Storage.** The session JSONL remains the only authoritative record. The
`node:sqlite` index is a derived read model — rebuildable by `reindex`,
disposable, never hand-edited. `node:sqlite` is stdlib, so this adds no
dependency; `PLAN.md`'s "no sqlite" meant the npm package, not the platform
module. Index rows are written through from the loop, not polled, so the graph is
current mid-turn.

**Figures.** A figure is a `Role` promoted to a persistent identity: a file in
the config dir with its own sessions and durable rules. Created by naming it and
writing one rules field, then chatting — no wizard. Memory stays global; only
the rules differ. One active turn at a time. Each figure has its own
`systemHash`, so switching costs one re-read, recorded as a **figure switch**
and labelled as expected rather than as a cache fault. Selected with
`--figure <name>`; an unknown name is an error listing what exists, never a
silent fall back to the plain harness.

**Approvals.** Core, not an extension — an extension is removable, and a safety
default cannot be. A rule is `{tool, path?, decision}` where the decision is
`allow` | `ask` | `deny`, and the default for anything unmatched is **`ask`**. A
scoped rule beats an unscoped one, and a `deny` anywhere in the matched set is
final, so a broad `allow` can never re-open a narrow `deny`. A rule with an
unrecognised verdict is dropped, never defaulted to allow. A rule that says
`ask` with nobody to ask **refuses**: print mode and any front-end without a
prompt fail closed, because a prompt that timed out into "allow" is worse than
no prompt at all.

**Session manager.** FTS5 search across all sessions (no model call, no token
cost), a locally computed status recap, a GUI-only `/diff` against `HEAD`, and
`/undo` as fork-and-switch. `/undo` adds no delete path: the log is append-only
and stays that way. Branch semantics remain pointer-based.

**Not ported, deliberately.** No `/compress` or `/focus` — they are LLM
summarization, and decision #5 holds. No `/rollback` or `/snapshot` — those
snapshot the working tree, not the conversation. No figure sharing, no per-figure
memory, no concurrent multi-figure turns, no scheduled routines, no model pricing
table, no cache-TTL tracking.

**Security.** `bash` is unrestricted and this is not a sandbox. The server binds
`127.0.0.1` only, uses a per-launch random token (never in a query string),
enforces a strict `Origin`/`Host` check, and sends no CORS headers. This hardens
against local cross-origin access; it is not a security boundary.
