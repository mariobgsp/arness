# arness — own extension API plan (tools + commands + hooks, hand ports)

Versioned minimal host, directory scan, ESM import with timeouts, fail-open
containment. No compatibility shim, no foreign imports ever. Core must be
complete with every extension removed — proven by test, not promise.

## Host surface v1 (`apiVersion: "1"`)

Entry: default-exported `setup(host: ArnessHost): Promise<void> | void`.
Registration through the host only; no returned contribution object.

```ts
host.apiVersion: "1"
host.log(msg: string): void
host.config.get(key: string): unknown
host.cwd: string
host.sessionId: string
host.registerTool(def: { name: string; description: string; parameters: ToolSchema; run(args, ctx): Promise<ToolOutcome> }): void
host.registerCommand(def: { name: string; description: string; handler(argv, ctx): Promise<CommandOutcome> }): void
host.on(name: HookName, fn: HookHandler): void
```

`ToolSchema`, `ParamSpec`, `ToolOutcome`, `ToolContext { cwd, signal? }` reused
verbatim from the registry. `CommandContext = { cwd, sessionId, signal? }`;
`CommandOutcome = { ok, text }` (the TUI prints `text`). `HookHandler` returns
`HookResult | void`; only `before_tool` honors `{ veto, reason }`.

Deliberately omitted: any `ui.*` (footer becomes a log line, picking becomes
argv), any model-registry access (vision's second-model path degrades honestly
in v1), session-manager writes and transcript appends (extension-local files or
plain output instead), flags and mode/idle gating (one flag via config),
network/spawn helpers (extensions use `node:*` directly under the same-process
trust model: install only what you trust).

## Discovery and loading

Two directories in order: bundled `./extensions/<name>/`, then
`~/.config/arness/extensions/<name>/` for the user. First registration wins;
later duplicate names skip with a warning. One module per extension
(`<dir>/index.ts`, ESM only, erasable syntax). Optional
`<dir>/extension.json` (`{ name?, version?, minApiVersion?}`) for identity
only; missing means name-from-directory and `0.0.0`; malformed JSON skips the
extension. `await import()` per extension in isolated try/catch. Setup races a
3s timeout: throw or timeout skips the extension (nothing registered, nothing
half-wired), warning logged, turn continues.

Per-stage isolation: unreadable dir skips it; bad manifest, import throw, and
setup throw/timeout each skip that extension; hook throw/timeout disables that
extension (all its tools, commands, hooks unregistered); tool throw becomes
`ok:false` plus disable; command throw becomes `{ok:false,text}` plus disable.
Nothing an extension does breaks a turn.

## Hooks (from actual use, with payloads)

- `session_start { sessionId, cwd }` — fired from main wiring before the first
  turn. `session_end { sessionId, reason }` — fired from the finally stop path.
- `turn_start { input }` and `turn_end { usage, totals }` — fired from the
  loop's existing emits; replaces message-level subscriptions.
- `before_tool { name, args } -> { veto?, reason? }` — fired before
  `registry.run` with a 500ms timeout, fail-open allow; the sole veto gate. A
  veto skips the run and writes `tool_result ok:false` with the reason.
- `after_tool { name, ok, output }` — observer-only after the result emit,
  1000ms timeout.
- `stream_delta { kind: "text"|"reasoning"|"tool_call", chars, atMs }` —
  observer-only fan-out, 500ms timeout, never blocks the stream.

Not offered: message/agent lifecycle events, custom cross-extension events,
`optimized`, `notice`, `error`, `aborted` subscriptions, or `process.on("exit")`
inside extensions (`session_end` is the cleanup path).

## Tools and commands

`host.registerTool` delegates to `ToolRegistry.register` with
`source: "extension"` (registry unchanged). Existing name validation applies;
all 17 ported names pass. Collision with core, capability, or sibling names
fails setup for that extension with a warning — no shadowing, no prefixing.
Extension `run` is wrapped: args pre-checked, 10s timeout failing to `ok:false`,
throw disabling the owner. Commands live in a loader-owned table
`Map<name,{description,handler,owner}>` exposed to the TUI slash dispatcher
after the 7 builtins; names are `[a-z0-9_-]+` without leading slash; builtin or
sibling collision rejects with a warning. Ports: `crew`, `vision-model`,
`describe-image`. Handlers return `{ok,text}`; no message injection.

## Versioning

Host carries `apiVersion: "1"` (string major). Extensions may declare
`extension.json` `{ version: "<semver>", minApiVersion?: "1" }`. Additive-only
within a major: new methods, hooks, and optional fields only — never rename,
remove, or reshape payloads. `minApiVersion` above the host means skip at load
with a warning, never crash, never partial-load. The extension version is
recorded in the loader table for diagnostics.

## Ports in order (easiest first, browser-auto last)

1. `herdr-agent-state` — no tools or commands, socket IPC. Rewrite event
   subscriptions and session access onto the host; env reads and `node:net`
   JSON-RPC stay as-is. Drop the custom cross-extension event (no generic bus
   in v1). Accept: stub-socket test proves session start/end payloads, and a
   throwing build disables without breaking the turn.
2. `token-rate` — no tools; stream and lifecycle events plus status writes.
   Logic as-is (chars/4 estimator, 100ms throttle); events map to the seven
   hooks; output becomes a `host.log` line (footer upgrade deferred). Accept:
   stub stream yields the expected rate plus time-to-first-token line.
3. `crew` (mandatory-todo-delegation) — 4 tools, `/crew`, blocking guard.
   Schemas translate verbatim; the `tool_call` veto becomes `before_tool`;
   subprocess calls and env stay as-is; session appends become local JSON or
   tool-output text. Accept: veto test blocks one serial call with its reason;
   all 4 tools list with `source:"extension"`.
4. `vision-handoff` — 2 tools, 2 commands, 1 flag, second-model access. Flags
   become config plus argv; the second-model call degrades to an explicit
   `ok:false "second-model deferred to v2"` or routes through the core `task`
   tool; file validation stays (10MB, image types); no foreign AI imports
   remain. Accept: model pick persists to local JSON; oversized or non-image
   files rejected.
5. `browser-auto` — 11 thin tools over an untouched Python daemon. Schemas
   translate; signal threading, spawn, lockfile, and localhost fetch stay
   byte-identical; shutdown hooks map to `session_end` with group kill. Accept:
   daemon spawn, health, snapshot, and kill cycle passes offline against a stub
   port; the daemon file diffs clean; no foreign imports remain.

## Files (4 new core, 2 touched, tests separate)

- `src/ext/types.ts` (new) — host, setup, hook, and command types, extension
  dirs, timeout constants.
- `src/ext/host.ts` (new) — `createHost` with owner attribution and rollback.
- `src/ext/loader.ts` (new) — scan, manifest, import, setup race, own/disable
  table, hook dispatch with per-hook timeouts.
- `src/ext/hooks.ts` (new) — hook bus plus the `before_tool` veto path the
  loop calls.
- `src/core/loop.ts` (touch) — hook calls at existing emit points; veto skips
  the run and writes the reasoned result.
- `src/main.ts` + `src/core/commands.ts` (touch, one wiring surface) — loader
  build, `--no-ext` flag, session brackets, slash fall-through.
- `extensions/<five>/index.ts` plus optional `extension.json` (ports, not core).
- Tests, all offline: `test/ext/api-surface.test.ts` (host keys exactly the
  spec set), `test/ext/no-ext.test.ts` (empty dirs plus `--no-ext` prove
  core-complete on a stub provider), `test/ext/isolation.test.ts` (throwing
  setup/hook/tool plus timeouts disable without breaking turns),
  `test/ext/veto.test.ts` (veto blocks one call; timeout allows),
  `test/ext/ports.test.ts` (17 tools plus 3 commands, dup-name rejection,
  daemon byte-identical).

## Build sequence (every step green on tests plus typecheck)

1. `types.ts` plus `host.ts` — the surface test enumerates exact host keys;
   foreign-import grep empty.
2. `hooks.ts` plus `loader.ts` without loop wiring — good/bad/slow fixtures
   load, skip, or disable with warnings.
3. Loop hook points plus main brackets plus `--no-ext` — the no-ext test runs
   a full stub-provider turn with zero extensions; isolation and veto green.
4. Command table plus TUI fall-through — fixture `/crew` dispatches; builtin
   collision rejected.
5. The five ports in order, one per commit with its accept line — 17 tools and
   3 commands counted; name guard plus foreign-import grep clean; daemon diff
   clean.

## Deliberately out

Custom-event bus, interactive UI prompts and pickers, second-model and image
host APIs, transcript writes and message injection, flags beyond one config
key, provider overrides, tool shadowing, sandboxing, marketplaces and
distribution. Each breaks only its own surface, documented per port.

## Standing rules

Zero runtime deps. ESM, real `.ts` extensions, erasable syntax only. `tsc
--noEmit` in the loop. `node scripts/check-names.mjs` exit 0. Never reference
another harness by name.
