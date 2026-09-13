# arness — MCP client plan (stdio-only v1)

Transport: **stdio only.** Streamable HTTP is explicitly Wave 3
(`src/capabilities/mcp-http.ts`, named but not built). No SDK: hand-written
JSON-RPC is ~80 lines over spawn plus readline, and the SDK is not installed
offline and would violate zero-runtime-deps.

## Framing (exact)

One compact JSON object plus `\n` per message on stdin/stdout, UTF-8,
`JSON.stringify` with no pretty-print. Never write non-MCP bytes to stdin.
Malformed stdout lines are dropped and counted, never thrown. `stderr` is log
text only: captured, capped at 4KB, never parsed. No batching. `id: number`,
monotonically increasing per server, never reused, never null. Notifications
carry `method` plus optional `params` and no `id`.

## Lifecycle (exact order per server)

`initialize` request -> check result -> `notifications/initialized` ->
`tools/list` with cursor loop -> ready. Then `tools/call` per turn, `ping` on
idle, `notifications/cancelled` on timeout or abort. Shutdown: close stdin,
wait 2s, SIGTERM, wait 2s, SIGKILL, then unref, remove listeners, reject pending
by id. `process.on('exit')` also kills synchronously; SIGINT reuses the existing
AbortController.

`initialize` params verbatim:
`{protocolVersion:"2025-06-18", capabilities:{}, clientInfo:{name:"arness", version:"0.0.0"}}`.
If `result.protocolVersion !== "2025-06-18"`, close the child and mark the server
dead. Then send `{jsonrpc:"2.0", method:"notifications/initialized"}` with no id
and no params. No non-ping requests before the init response.

Timeouts (chosen, per-server `timeoutMs` overrides `tools/call` only):
initialize 10s, list 10s per page, call 60s default, ping 5s, shutdown grace 2s
per stage. Every timeout races the response promise; late responses are ignored
by id. Pending-map cap: 32 in flight per server, extra calls fail fast.

Start/stop hooks live in `src/main.ts` wiring ONLY (`startMcpServers` after
`buildRegistry()`, `stopMcpServers` in the turn-cleanup finally, for both print
and TUI paths). The loop and the registry stay sync and stateless and never
import the client.

Crash policy: **no auto-restart in v1 — dead stays dead for the session.** Child
`exit`/`error`, 3 consecutive protocol errors, or ping timeout marks
`server.dead`, rejects all pending `{ok:false}`, and stubs its tools to
`{ok:false, output:"mcp <server> unavailable: <reason>"}`. Siblings and the
session log are untouched; the next process start retries.

## Tool mapping

`toToolSchema(inputSchema)`: keep `type:"object"`, `properties` for
string/number/boolean/array/object only (type plus description plus enum),
`required` passthrough, `items.enum` passthrough. `oneOf/anyOf/$ref`/nested
properties coerce to `{type:"string", description:"<original> as JSON string"}`.
`additionalProperties` tolerated per registry default. Unknown or missing schema
becomes `{type:"object", properties:{}}`.

`toOutcome(result)`: `content[]` folds to text joined with `\n`; image/audio
become `[<type> <mimeType?> <N> bytes]` stubs; resource/resource_link become
`[resource <uri>]` plus embedded text when present; `structuredContent` and raw
blocks survive verbatim in `meta`; `isError:true` becomes `{ok:false}` with the
folded text; envelope `error` becomes `{ok:false}`. Never throws.

Names: `remoteName(server, tool) = "<server>_<tool>"`, lowercased, `[^a-z0-9_]`
to `_`, validated with the existing `validateToolName()`. Never register bare.
On collision with core, cross-server collision, or invalid-after-sanitize: skip
that tool, log to stderr, keep the server alive. `source: "capability"` always.

Validation happens ONLY at call time in `registry.run -> checkParams()`. List
time does projection plus name check. `notifications/tools/list_changed` triggers
a re-list that adds or removes that server's tools only.

Model-visible strings (all `ok:false`, never throw): timeout ->
`"mcp <server>_<tool> timed out after <ms>ms (cancelled)"`; dead server ->
`"mcp <server> unavailable: <exit code|signal|spawn ENOENT>"`; protocol
`-32601/-32602/-32603` -> `"mcp <server>_<tool> failed: <message>"`; tool
`isError:true` -> folded content as-is.

## Config (additive)

```json
"mcp": {
  "servers": {
    "memory": {
      "command": "node",
      "args": ["./servers/memory.mjs"],
      "env": { "FOO": "bar" },
      "timeoutMs": 60000,
      "disabled": false
    }
  }
}
```

`ArnessConfig += mcp: { servers: Record<string, McpServerConfig> }`.
`env` merges over `process.env` for that child only. Never log `env` values;
`args` printed as `command + argv[0]` only on spawn failure. Malformed entry is a
one-line `ConfigError`. `disabled:true` skips spawn silently.

## Files (5 paths)

- `src/capabilities/mcp.ts` (NEW) — spawn, ndjson transport, init/list/call/ping/
  cancel, start/stop, schema and outcome mapping, dead-server guard. One file.
- `src/core/config.ts` (MOD) — types, defaults `{servers:{}}`, merge branch.
- `src/main.ts` (MOD) — start after `buildRegistry()`, stop in cleanup finally.
- `test/mcp.test.ts` (NEW) — framing, lifecycle order, version disconnect,
  namespacing, content fold, timeout-to-cancelled, crash to `ok:false`, no orphan.
- `test/fixtures/mcp-fake-server.mjs` (NEW) — speaks init/list/call/ping, with
  `--hang`, `--crash`, `--bad-version`, `--big-line` modes. No network, no binary.

## Build sequence

1. Fixture. Check: `echo ping-request | node test/fixtures/mcp-fake-server.mjs`
   replies with the result plus newline.
2. Transport plus lifecycle: spawn, line reader, id map, init to list with the
   version check and 10s timeouts. Check: init-against-fixture passes,
   `--bad-version` disconnects.
3. Tool adapt plus registry: schema and outcome mapping, `<server>_<tool>`
   registration with `source:"capability"`, re-list on change. Check: fake `add`
   appears as `memory_add`, core `read` stays flat, a fake advertising `read`
   is skipped bare.
4. Call path plus isolation: 60s race, cancelled send, signal abort, crash to
   dead-stays-dead. Check: `--hang` gives `ok:false` timed out; killing the
   fixture mid-call gives `ok:false` unavailable and `ps` shows no child.
5. Config plus wiring. Check: `--print-config` shows `"mcp":{"servers":{}}`;
   a config with the fake server lists `memory_add` in `--dry-run`; SIGINT and
   exit leave no orphan; typecheck, tests, and the name guard all green.

## Deliberately out

Resources, prompts, sampling (`capabilities:{}`), roots, elicitation, OAuth and
streamable HTTP (later `mcp-http.ts`), progress send, completions, logging
ingestion. Each breaks only its own surface: resource links become stubs,
servers needing LLM callbacks fail, remote 401-gated servers are unreachable,
long tools show no progress bar.

## Standing rules

Zero runtime deps. ESM, real `.ts` extensions, erasable syntax only. `tsc
--noEmit` in the loop. `node scripts/check-names.mjs` exit 0. Never reference
another harness by name. No `Date.now()` anywhere a hash or id is derived.
