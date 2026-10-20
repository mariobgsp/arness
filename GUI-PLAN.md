# arness — GUI plan (browser cockpit)

`arness gui` serves a local cockpit and opens a browser. One process, one
session, one loop — the GUI is a front-end over the same host the TUI uses, not
a second harness and not a service.

It is deliberately **not** a web product: loopback only, single user, no
accounts, no sharing, no cloud. See "Reversals" below for the three written
rules this plan changes and why.

Renderer: hand-written ES modules, **no framework and no bundler**. There is no
build step, so there is nothing to bundle; `tsc --noEmit` covers the client the
same way it covers the server. The theme's 12 tokens arrive in the client as CSS
custom properties (`--a-*`), read from the same `loadTheme()` the TUI uses.

## Vocabulary (new)

- **Figure** — a persistent assistant identity you author and return to. A
  `Role` promoted from ephemeral subagent spawn-craft: it gains its own
  sessions, its own durable rules, and its own place in the cockpit. The name is
  ours because "bot" is claimed by several unrelated products and "agent" is
  already taken in this codebase by the `task` tool's children.
- **Cockpit** — the GUI surface: transcript, status, graph, session manager.
- **Derived index** — a `node:sqlite` database built *from* the session JSONL.
  Disposable and rebuildable. Never authoritative, never hand-edited.
- **Figure switch** — a distinct cache-miss cause: a different figure means a
  different system prefix, so a re-read on switch is expected, not a fault.

## Boundaries

`core = loop, session store, context view, providers, tools, TUI, GUI host,
capabilities`. The GUI is core. The TUI is core. Both are front-ends.

The load-bearing new boundary is the **session host**: one module that assembles
config, session, todo, skills, memory, prompt, review, mcp/lsp/search/agents and
extensions, returning deps for either front-end. Today that assembly lives only
inside `main.ts` and is not exported, so a GUI would have to duplicate it and
then keep it in lockstep forever. `src/core/session-host.ts` is the fix, and it
is slice 1.

It is called `session-host`, not `host`, because `src/ext/host.ts` already
exists and exports a *different* `createHost` — the `ArnessHost` object a
third-party extension receives. Per-extension and revocable, versus
whole-process and not. Two hosts, two files, and the names now say which.

May import: the whole `src/core/` surface, `report.ts` (`formatInline`,
`formatSavings` — render, never recompute), `tokens.ts` (formatting + the ONE
estimator — never duplicate), `session.ts`, `theme.ts`, config reads.

Must NOT know: `providers/*` internals, `optimizer/index.ts` stages, `rtk.ts`,
`context.ts`, `ext/*` internals, the session write path. Removing `src/ext/`
must still typecheck and run (`arness gui --no-ext`).

## Storage: the JSONL stays authoritative

`node:sqlite` is stdlib on node 26 (verified: `DatabaseSync`, FTS5, trigram,
JSON1). Zero dependencies — `PLAN.md`'s "no sqlite" meant the npm package, not
the platform module.

The index is a **derived read model**. `node --run reindex` rebuilds it from
scratch; deleting the file is always safe. Two writers can never disagree
because there is only one writer of record: the append-only log. This preserves
decision #4 (the log IS the branch table) and #5 (forking is the context
strategy) with no new invariants.

Write-through, not polling: the loop appends index rows in the same turn it
appends events, so the graph is current while the turn is still running. Sessions
started from the terminal index on open and on exit, via `readTail`.

**What gets indexed:** one row per Event (`sessionId, branchId, seq, kind, ts,
text, payload json`), one row per provider call (the `LedgerRow` fields the graph
draws), and an FTS5 table over user and assistant text. A `schemaVersion` row
makes reindex-on-upgrade a no-argument decision rather than a judgement call.

## The graph

**A node is a provider call.** That is the ledger's native granularity, and the
only one at which cache and compression are actually recorded. Edges carry token
counts: input splits into `cachedRead` and `missedTokens`/`rereadTokens`, output
splits into answer and `reasoning`, tool output flows in and RTK-compressed
bytes flow out. Prefix instability is visible as a changed `systemHash` node.

One active turn at a time, so the graph is a left-to-right spine of calls with
branch colour. No force layout, no zoom-and-pan graph editor, no DAG solver.
Hand-written SVG, drawn from a plain data array — testable with no browser.

## Four instruments (ship with the graph, not after it)

The graph is empty without them, and three of the four also fix claims your docs
already make and do not honour:

1. **RTK filters per tool result.** Today `RtkResult.filters` is computed and
   then dropped — it never reaches disk. Persist it, so "why was this output
   shortened" has an answer.
2. **Tool `meta` and duration.** The loop reads `outcome.ok` and `outcome.output`
   and discards `meta` entirely. Carry it onto the `tool_result` event.
3. **Memory injection counts.** `CONTEXT.md` claims each entry tracks injection
   count and last-selected turn. `MemoryEntry` has no such fields. Either add
   them or delete the claim; adding them is 2 fields and makes recall auditable.
4. **Bytes → tokens for compression.** Compression is measured in bytes and
   never converted, so the graph would read "saved 4000 bytes" where the cost
   line reads tokens. Convert with the ONE existing estimator.

Deliberately not instrumented: a currency price table (no per-token pricing data
today) and cache TTL/age (needs provider data — your provider does not even
record `cacheWrite`).

## Figures

A figure is a `Role` that got promoted. It is a file in your config dir:

    ~/.config/arness/figures/<name>.md     frontmatter: name, description, tools, model
                                           body: durable rules

`parseRoleFile` already tolerantly preserves unknown keys in `meta`, so adding
fields is a non-breaking extension and no new frontmatter dialect is needed.
Resolution order matches roles: `assets/figures/` → config dir → `<cwd>/.arness/figures/`.

Creation UX: **type a name, write one rules field, start chatting.** No wizard,
no config panel gate. Everything else lives in an optional drawer.

- **Sessions:** each figure has its own session file with the figure id in
  session metadata. One conversation = one append-only log; forks stay inside a
  conversation.
- **Prefix:** each figure's rules live in its system prompt, so each figure has
  its own `systemHash`. Switching costs one re-read. That is expected, so the
  ledger records a **figure switch** reason and the graph labels it as such
  rather than as a cache fault. Per-figure prefixes are the cost of honest
  identity; a shared head would force identity into the body and weaken it.
- **Memory:** global, shared across figures, per decision in `CONTEXT.md`. Only
  the durable rules differ. Per-figure memory is explicitly out (below).
- **Turns:** one active turn at a time, process-wide. The loop holds one session,
  one totals accumulator and one signal per turn; concurrency means a redesign.
- **Exclusivity:** per session, not per machine. A terminal session in one
  project and a cockpit session in another coexist happily.

## Session manager

Four capabilities, all built on data already written:

- **Search** — FTS5 across all sessions, ranked by recency then relevance, each
  hit showing session, figure, branch, turn and a text preview. No model call, no
  token cost, instant. Trigram tokenizer is available if substring search proves
  more useful than word search.
- **Status recap** — model, provider, figure, session id, cwd, timestamps, token
  totals, plus a locally computed recap: turn count, tool result count, top
  tools, files touched, latest prompt and reply.
- **Diff** — side-by-side against `HEAD`, staged/all/session scope. Shipped in
  the GUI only; `TUI-PLAN.md` keeps its `/diff viewer` out-list for the terminal.
- **Undo** — `/undo` is **fork-and-switch**: fork a new branch at the event
  before the last turn and switch to it. The log is append-only and must stay
  that way; `session.ts` has no delete path and this plan adds none. The old
  branch stays and the graph shows where you went. The TUI gets the same verb
  over machinery that already exists.

`/compress` and `/focus` are **not** ported. They are LLM summarization, and
decision #5 is explicit: forking is the context strategy, compaction is not in
scope. The GUI meets the same need with drag-to-fork on the branch timeline,
which loses nothing. `/rollback` and `/snapshot` are not ported either: they
snapshot the working tree, not the conversation, and that is a different
subsystem with a much larger blast radius.

Branch semantics stay pointer-based. The reference behaviour (an independent
copy) is a downgrade of what you already have.

## Security

`bash` is unrestricted code execution and this is not a sandbox (`README.md`).
A loopback server that drives it is reachable by any page open in the browser.

- Bind `127.0.0.1` only. Never `0.0.0.0`, no override.
- A random per-launch token in the URL fragment, exchanged for a cookie on
  first load. Secrets never in the query string, never in a log line.
- Strict `Origin`/`Host` check, no CORS headers, no DNS-rebinding hole.
- The server refuses to bind a fixed port by default.

This is hardening against local cross-origin access, not a security boundary.
The docs say so in those words.

## Theme

The same 12 tokens, injected as CSS custom properties. One `loadTheme()` call in
the server, one `<style>` block, and `--print-theme` keeps working. Decision #8
holds: omarchy themes the cockpit like any other application. No second token
cascade is introduced.

## Files

NEW:

- `src/core/session-host.ts` — `createSessionHost(cfg, opts)`: the extracted
  assembly, one implementation for both front-ends. Named to avoid collision
  with `src/ext/host.ts`, which is the *extension* host (`ArnessHost`) — a
  different object with a different lifetime.
- `src/gui/server.ts` — loopback HTTP, token exchange, CSP, static serving
- `src/gui/index-store.ts` — the derived-index writer and reader (FTS5)
- `src/gui/reindex.ts` — rebuild from the logs; the whole recovery story
- `src/gui/cockpit.ts` — the front-end controller: one turn at a time, undo,
  diff, approvals
- `src/gui/graph.ts` — `buildGraph` + `layoutGraph`, pure, no DOM
- `src/gui/client.ts` + `client-app.ts` — the page and its script, hand-written
- `src/gui/figures.ts` — figure load/save/resolve, over the role dialect
- `src/gui/run.ts` — `arness gui` wiring
- `src/core/approvals.ts` — the rule table and the decision function
- `assets/figures/.keep` — seed directory, ships empty like `assets/prompts/`

MODIFIED:

- `src/main.ts` — `gui` and `reindex` subcommands, `--figure`, `--port`,
  `--no-open`; `runTui`/`runPrint` consume the host
- `src/core/commands.ts` — `/undo` (fork-and-switch)
- `src/core/loop.ts` — the `onEvent` write-through seam, the approval gate,
  `tool_result` meta + duration, self-describing `usage` events
- `src/capabilities/memory.ts` — injection count + last-selected turn
- `src/optimizer/report.ts` — figure-switch cache reason, RTK filters, saved
  tokens, `usageEventData`
- `src/optimizer/index.ts` — filter hit counts, bytes→tokens
- `src/core/tokens.ts` — `estimateChars`, the one estimator's second door
- `src/core/config.ts` — the `approvals` block
- `scripts/check-names.mjs` — skip the inspiration doc

TESTS:

- `test/session-host.test.ts` — assembly is import-safe, `stop()` is idempotent,
  a dry-run stop skips the review, core capabilities survive `--no-ext`
- `test/index.test.ts` — write-through, reindex fidelity, idempotency, FTS5
- `test/e2e.test.ts` — the whole stack over real HTTP: auth, CSP, theme vars,
  API surface, approvals, figures, graph
- `test/live.test.ts` — real turns with a stubbed provider: graph population,
  status, undo, search, concurrency, index/log agreement

Precedent: `test/ext/ports.test.ts` already binds `127.0.0.1:0` and unix sockets
in-test, and `replayFixture` drives a renderer from a JSONL fixture with no I/O.
Both patterns are what the GUI tests use, so the suite stays offline.

## Build sequence

All five slices and the v1.5 set are **shipped**. 367 tests pass; the name
guard is clean over 178 files.

1. **Host refactor, verified alone.** `createSessionHost()`; `main.ts` and the
   TUI consume it. **DONE** — verified with the TUI in a real PTY and
   `--no-ext`.
2. **Derived index.** Write-through from the loop's `onEvent` seam, `reindex`
   rebuilds from the log, FTS5 over user and assistant text. **DONE.** A
   rebuild reproduces every row byte-for-byte, which is what makes the index
   disposable; that property is asserted, not assumed.
3. **Server + token + transcript.** `arness gui`, loopback, token exchange,
   SSE from `LoopDeps.emit`, status strip, the 12 theme tokens as CSS
   variables, CSP. **DONE.**
4. **The four instruments.** RTK filters persisted, tool meta + duration on
   `tool_result`, memory injection counts, bytes→tokens. **DONE.**
5. **The graph.** SVG, one node per provider call, token counts on the edges,
   figure-switch labelled distinctly. **DONE.**

v1.5, all **DONE**: figures (files, prompt block, per-figure prefix, `--figure`
selector), the session manager (FTS5 search, status, `/diff`, `/undo` as
fork-and-switch in both front-ends), and the approval rule table in core.

Measured on 47 real sessions: 42 provider calls indexed, cache hit rates around
96% (28,672 of 29,696 tokens on one session), 82 messages searchable.

### Two bugs the tests found, worth recording

- **`cacheMiss` read as a number.** The event carries a boolean, the ledger row
  a number, and the index read it strictly as a number — so every real cache
  miss indexed as 0 and the graph showed a clean bill of health. The kind of
  bug that is *safe*, which is exactly why it needed a test rather than a code
  read.
- **`approvals` never read from the config file.** The key was copied into the
  merged config and never read out of it, so a user's rules silently did
  nothing. Also safe-by-default, also invisible. Both now have regression
  tests that fail if the wiring is removed.

## Reversals (explicit, deliberate)

- **`CONTEXT.md` non-goals**: "a web UI, a database, a service framework" is
  dropped. Kept: multi-user, remote sessions, cloud sync, plugin marketplace.
  Single user, loopback, local files.
- **Decision #12 wording**: the written rule is broader than the guard. The
  guard forbids one token, one scope and 14 package names; the prose says "no
  document names another harness." Tighten the prose to describe the mechanism
  that exists, and add `docs/inspiration.md` as a named, skippable exception
  where design references are recorded for humans. The rule still prevents
  accidental inheritance of a foreign contract; it just stops claiming a
  guarantee it was never enforcing.
- **`TUI-PLAN.md` "Deliberately out"**: the `/diff viewer` exclusion stands for
  the terminal. `/diff` ships in the GUI, which `TUI-PLAN.md` does not govern.
- **`CONTEXT.md` memory claims**: the injection-count and review-yield claims are
  either implemented by instrument 3 or struck. Do not leave a documented
  promise the code does not keep.
- **`PLAN.md:85`'s `--role`**: specced, never built. It is the figure selector;
  build it as one rather than inventing a second mechanism.

## Deliberately out

Figure sharing, templates, or any export path. A second user. Accounts, auth
beyond the per-launch token, rate limiting. Per-figure memory. Concurrent turns
across figures. Group chats, bot-to-bot handoffs, scheduled routines. Model
pricing tables, cache TTL tracking (the current provider does not even record
`cacheWrite`). A client framework, a bundler, a build step. Markdown rendering,
syntax highlighting. Alt-screen or a TUI parity push. `/diff` in the TUI — the
cockpit has it, the terminal deliberately does not.

Each is named so the next reader knows it was considered, not missed.

## What is NOT true, and is now fixed

Recorded because the shape of these bugs matters more than the bugs did.

- `CONTEXT.md` claimed memory entries tracked injection count and last-selected
  turn, and that `/savings` reported what auto-learn produced. Neither existed.
  **Now implemented** (`MemoryEntry.injections` / `lastTurn`, written through
  the memory manager's own drift-guarded writer), and `/memory` shows them plus
  the count of stored facts that never fit the inject budget.
- `TUI-PLAN.md` said "removing `src/ext/` must still typecheck". It never did —
  four `src/` errors, at HEAD and after this work. **Corrected** in place: the
  invariant is the `--no-ext` flag, which is what is actually tested.
- `CONTEXT.md` decision #12 claimed a guarantee ("no document names another
  harness") the guard never enforced — it forbids one token, one scope, and 14
  package names. **Rewritten** to describe the mechanism, with
  `docs/inspiration.md` as one named exemption.
- `PLAN.md:85` specced `--role`, which was never built. **Built**, as `--figure`.

## Standing rules (do not re-litigate)

Zero runtime dependencies — `node:sqlite` is stdlib, not a dependency. ESM, real
`.ts` extensions, erasable syntax only. `tsc --noEmit` in the loop. `node scripts/check-names.mjs`
exit 0. One `chars/4` estimator. No `Date.now()` in the render path. The JSONL
is the only authoritative record. Loopback bind only.
