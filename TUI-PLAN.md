# arness — Claude Code-style TUI plan (inline scrollback)

Renderer: **inline** (classic scrollback). Fullscreen alt-screen is explicitly Wave 3
(`src/tui/fullscreen.ts`, named but not built). No alt-screen escapes, no mouse in v1.

## Terminal primitives (inline only)

- `process.stdin.setRawMode(true)` + `readline.emitKeypressEvents(stdin)`; restore on
  exit and on `SIGINT`/`SIGTERM` (try/finally, no leaked raw mode).
- Transcript appends to `stdout`; live status rewrites `stderr` via `\r\033[2K`.
- Reuse `src/core/render.ts:createCoalescer(write,{minIntervalMs})`: 16ms text,
  100ms status. Do not invent a new throttle.
- `Ctrl+L` prints spacing, never a clear-screen escape. Transcript is append-only.
- Resize (`SIGWINCH`) re-wraps the input line only. `NO_COLOR`, `isTTY` guards,
  EPIPE-quiet, `Ctrl+D` double-press exit.

## Regions (top to bottom) and the LoopEvent map

Transcript (stdout, append) | notices (stdout, one line) | input (stdout, mutable
line) | status (stderr, rewritten at 100ms).

- `turn_start{input}` -> transcript `> input` echo
- `text_delta` -> transcript append via the 16ms coalescer (no newline until turn end)
- `reasoning_delta` -> status only (`…reasoning N chars`), never transcript
- `tool_call_delta` -> status only (`tool:name (+N bytes)`); fragments are not text
- `tool_call` -> collapsed row `● name(args-hash/1-line)` (muted)
- `tool_result` -> `✓/✗ name` + existing RTK-truncated output (verbose flag for full)
- `usage` -> `formatInline(ledger)` + `formatTurnLine`; totals update
- `notice` -> `! message` (warning), token counts verbatim, transcript not status
- `optimized` -> hidden unless `--debug`/dry-run
- `aborted` / `error` -> transcript line + input unlock

## Files

NEW:

- `src/tui/tui.ts` — `startTui(loop,deps)`: raw mode, regions, coalescers, slash dispatch
- `src/tui/theme.ts` — `loadTheme(opts):{theme,source,variant}` + `paint()` honoring NO_COLOR
- `src/tui/input.ts` — line buffer + keypress to KeyAction; in-memory history only
- `src/core/commands.ts` — `parseSlash` + `runLocal`; the loop never imports it
- `assets/omarchy/arness.json.tpl` — 12-key template (verbatim from PLAN.md)

MODIFIED:

- `src/main.ts` — `--tui` (default when stdin+stdout are TTY and no `-p`); wire emit; SIGINT abort
- `src/core/config.ts` — `theme:{mode:'auto'|'dark'|'light'}` default `auto` (no other new keys)
- `src/core/session.ts` — read-only helpers only (`listBranches`); reuse fork/switch/eventsOf

TESTS:

- `test/tui.test.ts`, `test/theme.test.ts`

NOT created: `fullscreen.ts`, `diff.ts`, `mouse.ts`, keybindings loader.

## Boundaries

May import: `loop.ts` (LoopEvent type + runTurn only), `render.ts` (coalescers),
`tokens.ts` (formatting + the ONE estimator — never duplicate), `report.ts`
(`formatInline`, `formatSavings` — render, never recompute), `session.ts`
(listBranches/eventsOf/forkBranch/switchBranch/readTail), `commands.ts`,
`theme.ts`, config reads.

Must NOT know: `providers/*` internals, `optimizer/index.ts` stages, `rtk.ts`,
`context.ts`, `ext/*` internals, the session write path. `--no-ext` must still
run with every extension absent: that flag, not directory removal, is the
invariant, and it is the one `test/ext/isolation.test.ts` enforces.

Note: deleting the `src/ext/` **directory** does not typecheck, and never did.
`main.ts` (and now `core/session-host.ts`) statically import `ext/hooks.ts`,
`ext/loader.ts` and `ext/types.ts`, and `tsconfig.json` includes
`extensions/**`. Four `src/` errors, identical before and after the host
refactor — a pre-existing gap in this paragraph, not a refactor regression.

## Keys (fixed, no rebind file)

Enter submit; Esc abort in-flight (noop on empty idle line); Ctrl+C first=abort,
second within 800ms=quit; Ctrl+D empty twice or `/quit` = quit; Ctrl+L = spacing;
Up/Down history; Left/Right, Ctrl+A/E/K/U/W, Backspace subset; PgUp/PgDn noop
(native scrollback owns scroll). Multiline: single-line buffer; Ctrl+J or
`\`+Enter inserts `\n` sent as one prompt.

Slash (start-of-line `/` only): `/help /quit /fork [eventId] /branches /switch <id>
/savings /theme [auto|dark|light]`. Unknown command = error, never silent.

## Status line (single stderr line, 100ms, nothing recomputed)

`[model] ctx NN% · t/tot tok (in/out/cacheR) · NN tok/s ttft Ns · <formatInline> · theme:src/variant`

- model: last-chunk echo, display only
- ctx percent: usage totals or `~` estimate via the shared estimator (marked `~`)
- totals: `usage.totals` cumulative
- tok/s + ttft: existing first-token/per-delta derivation
- optimizer line: `formatInline(ledger)` verbatim
- theme: `loadTheme()` `{source,variant}` verbatim
- cache misses: transcript `notice` lines, never status

## Theme

12 tokens, no `orange`/`brown`, no `mix` in code. `config.theme.mode` (`auto`
default) + `--theme` single-run override (CLI wins) + `--print-theme` prints
`{source,variant}` + values. Read order: staged `arness.json` -> staged
`colors.toml` (`toml[k] ?? toml[fallback] ?? builtin[variant]`, `border→muted`) ->
builtin `dark`|`light`. `auto` + staged present -> missing tokens from the builtin
matching staged `mode`; no staged -> builtin `dark`. `dark`|`light` forces that
builtin. NO_COLOR honored, source/variant still reported.

## Build sequence

1. `src/tui/theme.ts` + `assets/omarchy/arness.json.tpl` + `test/theme.test.ts` —
   `node --test test/theme.test.ts` 5/5 green.
2. `src/core/commands.ts` (parse + unknown-command error; `grep -r providers
   src/core/commands.ts` empty) — parse-table test green, no loop import.
3. `src/tui/input.ts` + `src/tui/tui.ts` shell (raw mode, regions, fake-emit
   harness replaying `test/fixtures/loop-events.jsonl` -> transcript snapshot) —
   coalescing, tool one-liner, notice passthrough asserted.
4. Wire `--tui` + `config.theme.mode` + live loop — non-TTY falls back to print;
   TTY shows status + `formatTotals`; session JSONL order holds.
5. Fork nav (`/fork /branches /switch`) — fork at event3 -> byte-identical prefix +
   equal hashes; `check-names` exit 0; typecheck exit 0; `--tui --no-ext` runs
   with `src/ext/` removed.

## Deliberately out

Fullscreen/mouse/click-expand, `/diff` viewer, syntax highlight, markdown render,
`/compact` or any summarization UI (`/rewind` explicitly rejected — fork replaces
compaction), rebindable keys, fuzzy menus, hooks, marketplace, MCP/LSP panels,
screen-reader renderer, queue-while-busy, background tasks. Each belongs to Wave 3
or never; the file that will own it is named where applicable.

## Standing rules (do not re-litigate)

Zero runtime deps. ESM, real `.ts` extensions, erasable syntax only. `tsc --noEmit`
in the loop. `node scripts/check-names.mjs` exit 0. One `chars/4` estimator. No
`Date.now()` in the render path. Never reference another harness by name.
