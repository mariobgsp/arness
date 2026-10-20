# arness — v0 plan

Derived from recon (see `CONTEXT.md` for the findings and locked decisions).
Runtime decided: **node v26.8.1, native TS type-stripping, no bun, no build step.**

## Verified environment facts (checked, not assumed)

- routre is **up** at `127.0.0.1:20128` — `/healthz` returns `ok`.
- Wire: `POST /v1/chat/completions` (**openai-completions**), also `/v1/responses`,
  `/v1/messages`. `apiKey` is a placeholder string; routre holds the real keys.
- **Both model ID forms are accepted** (verified by live spike; `forward_unknown: true`):
  bare `deepseek/deepseek-v4-flash` and prefixed `commandcode/deepseek/deepseek-v4-flash`
  both return a 200 stream. `/v1/models` advertises the prefixed form; a bare ID is also
  accepted. Config defaults to the bare form.
- Context window 1,048,576 and max output 384,000 for the deepseek models; 1,000,000 /
  64,000 for the claude ones. The clamp must read these per model, not hardcode.
- **routre's own numbers: `cache_entries: 101`, `cache_bytes: 33,101,909`,
  `cache_hit_ratio: 0`, `cache_miss_reasons: {absent: 102}`**, and
  `cache.prompt_cache: false`. Its exact-match cache stores everything and hits
  nothing, and its prompt-cache breakpoints are switched off. This is the measured
  baseline arness's optimizer has to beat.

### Wire contract (verified live, not inferred)

Fixtures committed at `test/fixtures/sse-text.txt` and `test/fixtures/sse-toolcall.txt`.

- **`usage` is a hybrid object** — OpenAI and Anthropic shapes in the *same* response:
  `{prompt_tokens, completion_tokens, total_tokens,`
  `prompt_tokens_details:{cached_tokens, audio_tokens, video_tokens},`
  `completion_tokens_details:{reasoning_tokens, image_tokens},`
  `cache_creation_input_tokens}`.
  The adapter reads `prompt_tokens_details.cached_tokens` **and**
  `cache_creation_input_tokens`, tolerates either being absent, and must not assume one
  dialect. This directly validates the plan's "read both naming conventions" rule.
- **Reasoning arrives in its own field, not in `content`**: `delta.reasoning` plus
  `delta.reasoning_details[].text`. An adapter that reads only `delta.content` silently
  emits nothing on reasoning-heavy turns.
- **`reasoning_tokens` count against `max_tokens`.** Empirically: `max_tokens: 16` produced
  16 reasoning tokens, 0 content, `finish_reason: "length"`. Hence the clamp floor, and the
  reasoning budget must be modelled separately from the answer budget.
- **Streamed tool calls**: the first chunk carries
  `{index, id, type:"function", function:{name, arguments:""}}`; every later chunk carries
  only `{index, function:{arguments:"<fragment>"}}` and **arguments arrive as fragments that
  must be concatenated** (observed split mid-token: `{`, `"`, `path`, ...). `id` and `name`
  appear once only. Final chunk: `finish_reason: "tool_calls"`. Stream ends `data: [DONE]`.
- **The echoed `model` field changes mid-stream** (`deepseek/deepseek-v4.1-flash` on early
  chunks, `deepseek/deepseek-v4-flash` on the last). Do not trust the first chunk's model and
  do not use it as a cache key. This also exposes routre's fallback routing in action —
  exactly the case the `max_tokens` clamp exists for.
- First chunk is `delta:{role:"assistant"}`.

## Runtime rules (law, not preference)

- `package.json` → `{"type":"module"}`. **ESM only.** Relative imports carry the real
  extension: `import { x } from "../core/events.ts"`.
- **Erasable syntax only** — no `enum`, `namespace`, parameter properties, or
  decorators. `tsconfig` sets `erasableSyntaxOnly: true`. `import type` must be explicit.
- Type checking is a separate step: `tsc --noEmit` via `node --run typecheck`.
  devDependencies are `typescript` and `@types/node` — both types-only, dev-only,
  and never shipped.
- Tests: `node --test test/*.test.ts`. No framework.
- Run: `node src/main.ts`; `bin/arness` is a 3-line `sh` exec wrapper.

## Project rules

- **Zero foreign references.** No code, config, default, path, identifier, string or doc in
  this repository names another harness, its packages or its publisher. Enforced by
  `node scripts/check-names.mjs` (exit 1 on violation), which the builder runs before
  declaring any step done. Decisions are stated on their own reasoning. See CONTEXT.md
  decision 11.
- **One estimator.** Exactly one `chars/4` helper lives in the codebase, in
  `src/core/tokens.ts`. The optimizer's estimates and the token counter both import it. Two
  estimators means two different numbers for the same request.

## Storage (XDG)

    config  ~/.config/arness/{arness.json, auth.json (0600), AGENTS.md,
                               extensions/, skills/, roles/}
    state   ~/.local/state/arness/sessions/<cwd-slug>/<iso>_<id>.jsonl
            ~/.local/state/arness/optimizer.jsonl
    project <cwd>/.arness/{extensions,skills}/, AGENTS.md walked up to /
            (only when projectAgents is on; off by default)

## Layout

    src/main.ts                     argv (util.parseArgs), wire core, print | TUI | --role
    src/core/config.ts              ~/.config/arness/arness.json + env overrides + defaults
    src/core/tokens.ts              THE estimator: chars/4, usage record, rate/ttft derivation
    src/core/events.ts              Event union, ids/seq/ts, factory
    src/core/session.ts             append-only JSONL, replay, branch table, fork/switch
    src/core/context.ts             materialize branch -> Msg[] (head->root walk, reversed)
    src/core/loop.ts                one turn: optimize -> stream -> tools -> events
    src/core/system-prompt.ts       deterministic assembly, NO timestamps
    src/core/skills.ts              scan roots, frontmatter + retained meta, index block
    src/core/ponytail.ts            mode resolve + instructions (ported prose)
    src/core/commands.ts            slash commands
    src/providers/types.ts          Provider interface, wire-neutral types
    src/providers/openai.ts         openai-completions SSE adapter
    src/optimizer/index.ts          THE SEAM: buildRequest()
    src/optimizer/rtk.ts            fail-open tool_result compression
    src/optimizer/report.ts         savings accounting + optimizer.jsonl + /savings
    src/tools/registry.ts           Tool type, namespace rule, hand-written param check
    src/tools/fs.ts                 read, write, edit (exact-string replace)
    src/tools/search.ts             grep, find, ls
    src/tools/bash.ts               spawn, stream, timeout, abort via signal
    src/capabilities/agents.ts      role loader + `task` tool spawning child arness
    src/capabilities/search.ts      fetch_url stopgap
    src/capabilities/memory.ts      memory store + memory tool (wave 2)
    src/capabilities/review.ts      counter-gated auto-learn review branch (wave 2)
    src/tui/theme.ts                12 tokens: staged json -> colors.toml -> builtin
    src/tui/tui.ts                  ANSI renderer + raw-mode input
    src/ext/types.ts                ArnessAPI/Extension/Hooks — the only public seam
    src/ext/load.ts                 discover, import, timeout, isolate failures
    assets/omarchy/arness.json.tpl  omarchy template (12 keys)
    assets/agents/*.md              own frontmatter, own dir
    assets/skills/ponytail/SKILL.md prose source
    test/*.test.ts                  node:test, incl. tokens + memory
    scripts/check-names.mjs         guard: this repo names no other harness

Wave 2 (named slots, files intentionally absent in v0): `capabilities/mcp.ts`,
`capabilities/lsp.ts`, `capabilities/browser.ts`, `providers/anthropic.ts`.

## Module boundaries (the refactorability contract)

- `core/events.ts` — knows nothing of messages, providers, tools, optimizer, tui.
- `core/session.ts` — `openSession/appendEvent/forkBranch/switchBranch/readEvents/readTail`.
  **The log IS the branch table**: `fork` and `branch_switch` are Events, so replay
  derives branches. No sidecar file that can drift.
- `core/context.ts` — `materialize(session, branchId): Msg[]`. Produces the **raw** view.
  **Only `optimizer/index.ts` and tests may call it.**
- `optimizer/index.ts` — `buildRequest(session, branchId, opts) -> {request, report}`.
  The **only** door from events to a provider request.
- `optimizer/rtk.ts` — pure, deterministic, fail-open. No clock, no session, no neighbours.
- `providers/types.ts` — `Provider { id, supportsCacheBreakpoints, stream(req, signal, on) }`.
  Reads `cacheBreakpoints` indices only; knows nothing of events or the optimizer's stages.
- `tools/registry.ts` — `Tool { name, description, parameters, source, run }`, plus
  `checkParams()` (~25 lines, replaces zod/ajv).
- `core/loop.ts` — `runTurn(deps, input)`. **One `emit` seam**; TUI, ext hooks and the
  savings ledger are all subscribers.
- `ext/types.ts` — `Extension { name, setup(api) }`, hooks
  `session_start, turn_start, turn_end, user_message, tool_call, before_request,
  after_response, shutdown`. `tool_call` may return `{block: string}`.
  Removing `src/ext/` must leave core compiling and running (`--no-ext` + a test).

## Dependencies

**Runtime dependencies: none.** stdlib only: global `fetch` + `response.body` for HTTP/SSE,
`util.parseArgs`, `readline` + raw mode, `fs/promises`, `crypto` sha256, `node:test`.
Hand-write instead of importing: param validation (~25 lines), YAML frontmatter scalars
(~20 lines), diff display (~30 lines), LRU (`Map` + TTL).
No markdown rendering, no syntax highlighting, no tokenizer, no sqlite, no singleflight.
devDependencies: `typescript` (checking) and `@types/node` (stdlib types). Both are
dev-only and change nothing at runtime, so neither touches the zero-runtime-dependency
rule. Hand-written ambient typings were tried first and removed: they collapsed
overloads — `readFile` declared as returning `Promise<string>` where reality gives a
`Buffer` — so real bugs typechecked clean. Do not reintroduce a hand-rolled shim.

## Optimizer design

Stages, call order inside the loop:
`materialize -> buildRequest(stages) -> provider.stream -> tool exec -> appendEvent ->
report.account -> emit {type:"optimized"}`.

1. **prefixOrder** — systems first, order otherwise preserved; no-op when already ordered
   (port of routre's `OrderPrompt`). Keeps the cacheable region a contiguous head.
2. **rtk** — per `tool_result`, deterministic, **fail-open**: return the original unless
   strictly smaller (`changed:false, bytesBefore===bytesAfter`). Three filters ship:
   strip blank lines, dedup consecutive identical lines (>=2), head(40)/tail(15)
   truncate. A fourth, "collapse repeated long paths", was **deleted after review**: it
   reconstructed the matched token verbatim and its only real mutation mangled `//` in
   URLs, so it corrupted content the model then read while reporting a saving. A filter
   that saves tokens by corrupting text is worse than no filter. Add routre's remaining
   filters only if measured reduction misses target.
3. **clamp** — self-calibrating and deliberately conservative:
   `room = maxInputTokens - ceil(estInput / ratio) - reserve`, floored at 1024. `ratio`
   is the ledger's measured `est / actual` (fallback 0.75) because the `chars/4`
   estimator is known to undercount; `reserve` is tens of thousands of tokens, not the
   512 this originally used. If the prompt cannot fit, **refuse the turn with an `error`
   event** rather than sending an impossible request — a refused turn is recoverable, a
   provider 400 on an append-only branch is not.
4. **breakpoints** — `[systemPrefixEndIndex]`, plus `[lastMessageIndex]` only when
   `stages.tailBreakpoint` is set, which is **off by default**. This is recorded as a
   *preference, not a measurement*: the active wire declares
   `supportsCacheBreakpoints: false` and no breakpoint is ever sent, so the ledger holds
   **zero** cache-write tokens and cannot settle the question. Revisit when a
   breakpoint-capable adapter exists. Indices, not content markers: `Msg` stays
   wire-neutral.
5. **prune** — **off by default.** When on, replaces the content of `tool_result` events
   older than N events with a one-line stub. Lossy and causally coupled, therefore opt-in
   and always reported in `byStage`.

**Prefix stability invariant:** for branches A and B where B forked from A at event E, the
optimized messages at indices `0..k(E)` must be byte-identical and `stablePrefixHash` equal.

Four rules, each a test:

1. **Causality** — output at position *i* depends only on inputs at positions <= *i* and on
   `OptimizeOptions`. Never the tail, never the clock, never a session counter. This bans
   "compress only the newest 3 results" (not causal) and "truncate oldest N when over
   budget" (globally coupled).
2. **Determinism** — canonical JSON (sorted keys, no whitespace) for keys; no `Map`/`Set`
   iteration order reaching output; no `Date.now()` in any stage. (Port routre's `CanonicalJSON`.)
3. **Volatile content goes last, or nowhere** — system prompt order is
   `[static prose][global AGENTS.md][project AGENTS.md, opt-in][skills index][ponytail]` with **no
   timestamp and no date**. A per-turn timestamp there invalidates the whole prefix every
   request — the most expensive mistake available here.
4. **Breakpoints are start-relative** — index from the start of the array so a fork shares
   every breakpoint up to the fork point. Never from the branch tip.

**Savings measurement — provider numbers are ground truth:**
estimate with `chars/4` (needed before the request exists) and report it as `est`; truth is
`usage` from the provider. The openai adapter reads **both** naming conventions and tolerates
absence: `prompt_tokens_details.cached_tokens` OR `cache_read_input_tokens` /
`cache_creation_input_tokens`. Each turn stores `estInput` vs `actualInput`; `/savings` prints
the running ratio so the `chars/4` knob is calibrated against this provider, not assumed.
Net cache gauge (port): `cachedRead*0.9 - cachedWrite*0.25`, plus `cacheHitRatio`.
Targets: RTK tool-result bytes reduced **>=60%** on a tool-heavy session with the fail-open
rate reported; cache gauge **> 0** per session. The tail breakpoint stays off until a
breakpoint-capable wire produces cache-write numbers to judge it by.
Surface: one inline line per turn (`12.4k->8.1k -35% · cache 62% · rtk -3.1k`), `/savings` for
totals, and one row per turn in `~/.local/state/arness/optimizer.jsonl`.

## Omarchy theme

12 tokens chosen so no `mix` is needed to resolve them:
`bg, fg, muted, accent, success, error, warning, info, border, diffAdd, diffDel, selection`
mapped from `background, foreground, muted, accent, green, red, yellow, cyan,
mix background foreground 20% (tpl only), green, red, selection`.
`orange`/`brown` are **not used** (3 of 22 stock themes lack them).

Read path, in order at startup:

1. `~/.local/state/omarchy/current/theme/arness.json` (omarchy-rendered; preferred)
2. `~/.local/state/omarchy/current/theme/colors.toml` — direct keys + fallback chain
   (`key = toml[key] ?? toml[fallback] ?? builtin[variant]`). No `mix` in this path:
   `border` degrades to `muted`.
3. Builtin palettes — **two variants, `dark` (the default) and `light`** (headless/tests).

Variant selection, `theme.mode`, default `auto`:

- `auto` — follow omarchy when a staged theme exists. Tokens omarchy does not supply fall
  back to the builtin variant **matching omarchy's own `mode` field**, so a light omarchy
  theme is never patched up with dark constants. With no omarchy theme at all, the fallback
  is builtin **dark**.
- `dark` / `light` — force that builtin palette; omarchy is ignored.

`loadTheme()` returns `{theme, source, variant}`, so `--print-theme` shows provenance
(`staged | colors.toml | builtin`, plus `dark | light`). `--theme dark|light|auto` overrides
the config key for a single run. Honor `NO_COLOR`.

Install: `arness theme install` copies `assets/omarchy/arness.json.tpl` to
`~/.config/omarchy/themed/arness.json.tpl` (mkdir -p, refuse to overwrite without `--force`)
and prints the follow-up `omarchy theme set "$(cat ~/.local/state/omarchy/current/theme.name)"`
— omarchy renders templates at theme-set time, so without that step nothing appears.

Template:

```json
{ "name": "omarchy-system", "version": 1,
  "colors": { "bg": "{{ background }}", "fg": "{{ foreground }}", "muted": "{{ muted }}",
              "accent": "{{ accent }}", "success": "{{ green }}", "error": "{{ red }}",
              "warning": "{{ yellow }}", "info": "{{ cyan }}",
              "border": "{{ mix background foreground 20% }}",
              "diffAdd": "{{ green }}", "diffDel": "{{ red }}", "selection": "{{ selection }}" } }
```

Golden test: `omarchy-theme-color --all` is the reference. Assert the 11 non-mix tokens match
it; assert `border` matches the mix within +/-1 per channel; assert no crash on the three
themes lacking `orange`/`brown` (`catppuccin`, `flexoki-light`, `white`).

Variant tests, which are the point of having two palettes:

- `dark` and `light` builtins both exist, are complete (all 12 tokens), and differ.
- `--theme light` yields the light palette; `--theme dark` yields dark; the default with no
  omarchy theme present is **dark**.
- A staged theme whose `mode` is `light` with one token missing resolves that token from the
  **light** builtin, not dark. This is the case that a single dark fallback would ruin.
- `--print-theme` reports `source` and `variant` so a surprise palette is diagnosable in one
  line rather than by inspecting the terminal.

## Build sequence (steps 0-8 are this wave)

| # | Files | Acceptance check (must pass before the next step) |
| --- | --- | --- |
| 0 | `package.json`, `tsconfig.json`, `bin/arness` | `node --run typecheck` exits 0; `node --run test` reports no tests with no discovery error (if node 26 doesn't glob `.ts` tests, pin `test/*.test.ts` and record it); `node scripts/check-names.mjs` exits 0 and is wired as a `check` script |
| 1 | `src/main.ts` | `node src/main.ts --help` prints usage exit 0; `--bogus` exits 2 |
| 2 | `src/core/config.ts`, `test/config.test.ts` | defaults when file missing; env override wins; malformed JSON -> exit 1 with a one-line message |
| 3 | `src/core/events.ts`, `src/core/session.ts`, `test/session.test.ts` | append 5 events in a `mkdtemp` dir, reopen, replay equals; `forkBranch(at=event3)` -> head=event3, original unchanged, both replays share an identical prefix; unknown `kind` tolerated |
| 4 | `src/core/context.ts`, `test/context.test.ts` | fixture log -> expected `Msg[]`; **fork prefix equality**: branch B's messages up to the fork point are deep-equal to A's |
| 5 | `src/providers/types.ts`, `src/providers/openai.ts`, `test/providers.openai.test.ts` | Fixtures **already captured** (`test/fixtures/sse-text.txt`, `sse-toolcall.txt`). Test: parse both -> content + reasoning deltas, concatenated tool-call arguments, usage incl. cached/reasoning fields, stopReason. **No live network in tests** |
| 6 | `src/core/tokens.ts`, `src/optimizer/{index,rtk,report}.ts`, `test/optimizer.test.ts` | (a) `buildRequest` twice on one branch -> byte-identical + identical `stablePrefixHash`; (b) non-shrinking result returns unchanged with `changed:false`; (c) fork prefix hash equality; (d) clamp never returns `max_tokens < 1024`; (e) the optimizer and the counter return the **same** estimate for the same text |
| 7 | `src/tools/{registry,fs,search,bash}.ts`, `test/tools.test.ts` | read/grep/find/ls/bash against a temp dir; registry rejects duplicate names; `checkParams` rejects a wrong type |
| 8 | `src/core/loop.ts`, print mode in `src/main.ts` | **first E2E**: `node src/main.ts -p "list the files in this directory"` returns a real answer with one tool call, and the session JSONL contains `user_message, assistant_message, tool_call, tool_result, usage` in that order. Offline: `--dry-run` prints the optimizer report and exits without a request |

Steps 9-14 (TUI, system prompt/skills/ponytail, ext API, theme, agents) are the next wave.

Step 8 must also wire the **token counter** end to end, since the loop is where usage
lands: per-turn in/out/cache/reasoning from provider usage, `chars/4` estimate marked `~`
until usage arrives, tokens/s from the first-token timestamp, ttft from turn start, and
running session totals. Acceptance: a real turn prints a final line with real (not `~`)
numbers, and the session log contains a `usage` event whose totals match what was printed.

## Wave 2 — memory and auto-learn (designed now, built after step 8)

Spec of record: CONTEXT.md, section "Memory and auto-learn (locked)". Do not re-derive it.

| # | Files | Acceptance check |
| --- | --- | --- |
| 15 | `src/capabilities/memory.ts`, `test/memory.test.ts` | Store: section-delimited entries, char caps (`memory` 2200, `user` 1375), exact-duplicate rejection, **over-budget add returns the current entry list and writes nothing**, per-turn failure cap of 3, provenance (session/branch/event/tool) persisted per entry. Drift guard: an external edit then an add -> refuses the blind rewrite, leaves a `.bak`, surfaces it. An unreadable file is an error, not empty |
| 16 | frozen-snapshot injection in `src/core/system-prompt.ts` | Snapshot is byte-identical across two turns **in the same session even after a write lands on disk**; a new session shows the new entry. This is the cache-safety property — test it, do not assume it |
| 17 | `src/capabilities/review.ts`, `test/review.test.ts` | Counter-gated review **branch**: forks at head, tool whitelist is `[memory]` only, hard caps (max provider calls + input-token budget). **The review branch's `stablePrefixHash` equals its parent's up to the fork point** — that equality is the whole warm-cache claim, so it is the acceptance test. Budget exceeded -> review aborts and the ledger records why. Never triggers for a subagent run, a trivial prompt, or an interrupted turn |
| 18 | `/memory` + `/savings` surfaces | `/savings` reports what each review cost (tokens) and whether it produced anything, plus per-entry injection counts |

## Risks

1. All traffic goes through routre; if the wire drifts every test that matters is fake.
   **Mitigated for v0**: the wire contract is captured as committed fixtures and the adapter
   test runs offline. `baseUrl` stays one config field, so a direct vendor is a config edit,
   not a code change.
2. Erasable-only TS: an `enum` compiles under `tsc` but dies at runtime under node.
   Mitigation: `erasableSyntaxOnly` + `node --run typecheck` in the check loop.
3. Cache TTL vs human cadence (see breakpoints above). **Unmeasured on the current
   wire** — no breakpoints are sent, so there are no cache-write tokens in the ledger to
   reason from. Recorded as a preference.
4. Nondeterministic compression silently kills cache hits, and looks like "the provider got
   expensive" rather than a bug. Mitigation: determinism test + `stablePrefixHash` in every
   ledger row + fork equality tests, so a regression is a hash flip, not a mystery.
5. Extension code runs in-process: wrap each `setup()` in try/catch + 2 s timeout, print and
   skip failures, keep exit 0, `--no-ext` as the escape hatch.
6. Session schema lock-in: readers tolerate unknown `kind` and unknown `data` fields.
7. `bash` is unrestricted code execution. Single-user local machine (a personal CLI, not a
   sandboxed service); documented in README. The `tool_call` hook exists in v0 so a
   `confirm-destructive` extension can veto without touching core. Do not promise a sandbox
   that does not exist.
8. Subagent fork-bomb: `ARNESS_DEPTH` incremented per spawn; depth >= 1 does not register
   `task`; `maxParallel` caps concurrent children.
