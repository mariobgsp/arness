# arness — LSP client plan (diagnostics + navigation only)

One capability file, stdlib only, no `vscode-jsonrpc` package. The deliberate
differences from the MCP client: Content-Length header framing (LSP spec) instead
of newline-delimited JSON, and explicit tools only (diagnostics are pulled, never
auto-injected). Everything else is copied: pending-map with numeric ids, timeouts
racing the response, dead-stays-dead, stdin-close to SIGTERM to SIGKILL shutdown,
`<area>.<tool>`-style names with `source:"capability"`.

## Framing

ASCII headers, `Content-Length: <bytes>\r\n\r\n` plus UTF-8 JSON-RPC. Byte length
is `Buffer.byteLength(body, "utf8")`, never `string.length`. The parser accumulates
a `Buffer`, scans for `\r\n\r\n`, parses headers case-insensitively, requires
Content-Length, waits for the full body, and JSON-parses in try/catch: malformed
is counted and dropped, never thrown. `stderr` is log text only, capped at 4KB,
never parsed. No batching. `id: number` monotonic per client, never reused, never
null. Notifications carry `method` plus optional `params`, no `id`.

## Lifecycle (exact order per client)

`initialize` request -> check result -> `initialized` notification once -> ready.
No non-`exit` notification and no request before the init response. Shutdown:
`shutdown` request, await `result:null` with 5s timeout, `exit` notification,
close stdin, wait 2s, SIGTERM, wait 2s, SIGKILL, then unref, remove listeners,
reject pending. `process.on('exit')` kills synchronously; SIGINT reuses the
existing AbortController.

`initialize` params verbatim:
`{processId: process.pid|null, rootUri, capabilities, workspaceFolders:[{uri,name}]|null,
initializationOptions per-server, clientInfo:{name:"arness",version:"0.0.0"}, locale:"en",
trace:"off"}`. Send `rootUri` AND single-entry `workspaceFolders` (servers still
key off the deprecated field). Client capabilities:
`{textDocument:{synchronization:{dynamicRegistration:false},
publishDiagnostics:{relatedInformation:true,versionSupport:true,codeDescriptionSupport:false},
definition:{linkSupport:true},hover:{contentFormat:["markdown","plaintext"]}},
workspace:{workspaceFolders:true}, general:{positionEncodings:["utf-16"]}}`.
Offsets are UTF-16, 0-based on the wire, 1-based in the tool API.

Capabilities gating: store `ServerCapabilities` from the result. Only sync
documents when `textDocumentSync` is not None (always offer Full regardless of
Incremental). Only send `definition` when `definitionProvider` is truthy and
`hover` when `hoverProvider` is truthy; otherwise return
`{ok:false,"lsp <server> does not advertise <feature>"}` without sending.
Handle `-32002` (too early), `-32601` (unimplemented), `-32800/-32801`
(cancelled/stale), `-32602/-32603`.

## Server table (exact paths, never PATH lookup)

| server | command | root markers, first hit wins | init options |
| --- | --- | --- | --- |
| `rust` | `~/.cargo/bin/rust-analyzer` fallback `bin/rust-analyzer` under the managed tool dir (see TOOL_BIN in lsp.ts), no args | `Cargo.toml` required, else fail fast without spawn | `{cargo:{buildScripts:{enable:true}},procMacro:{enable:true},diagnostics:{enable:true}}` |
| `go` | `~/.local/share/mise/installs/go/1.27.1/bin/gopls`, no args | `go.work` > `go.mod`/`go.sum` > `.git` | `{}` |
| `clangd` | `/usr/bin/clangd`, `["--background-index"]` | `compile_commands.json` > `.clangd` > `CMakeLists.txt` > `Makefile` > `.git` | none, flags only |
| `ts` | `typescript-language-server --stdio` under the managed tool dir (`tools/node_modules/.bin`), env `TSSERVER_PATH` pointing at the matching `typescript/lib/tsserver.js` | `tsconfig.json` > `package.json` > `.git` | `{}` |
| `python` | `pyright-langserver --stdio` under the managed tool dir | `pyrightconfig.json` > `pyproject.toml` > `setup.py` > `setup.cfg` > `.git` | `{openFilesOnly:true}` |

`languageId`: rust, go, c/cpp/c++/objc to clangd, typescript/typescriptreact/
javascript/javascriptreact to ts, python. URIs are `file://` plus absolute path;
root `uri` is `file://` plus root dir, `name` is the basename. Absent from the
table and never referenced in code or defaults: pylsp, basedpyright, bare
pyright/typescript-language-server on PATH, lua servers, and the extra managed
dir linters.

## Document sync

`didOpen {textDocument:{uri,languageId,version,text}}` once per URI on first
touch, full file text read from disk, `version:1`. At most one open per URI; a
`languageId` change is `didClose` plus `didOpen`. `didChange` is Full only: one
`{text}` full-replacement event with `version = lastVersion+1`. Sent when an
arness edit or write touches an already-open URI (read post-write content; when
the open version is unknown, `didOpen` first instead). No range computation.
`didClose {textDocument:{uri}}` on idle shutdown of that client (closing all its
URIs), never per edit. Version table `Map<uri,number>` per client;
`publishDiagnostics.version` is compared against it.

## Diagnostics

Per-client cache `Map<uri,{version:number|null,diagnostics,receivedAt}>`. On
`publishDiagnostics {uri,version?,diagnostics}`: version older than cached is
dropped as stale; overwrites otherwise. Missing version overwrites
unconditionally and is marked `version:null` (fresh-but-unversioned, never
blocks navigation). Severity `1→error, 2→warning, 3→info, 4→hint`, missing
means error. Render `path:line:col: severity: message [source/code]` with
1-based lines and cols. `relatedInformation` appends up to 3
`→ <uri>:<line+1>:<col+1> <message>` lines.

Tools, explicit pull only:

- `lsp.diagnostics {path, severity?}` resolves server plus root by markers,
  lazy-spawns, ensures `didOpen`, returns that file's cached diags filtered by
  minimum severity, or `"<file>: no diagnostics"`. Unknown server or no server
  is `{ok:false,"lsp <server> unavailable: <reason>"}`. Meta carries
  `{uri,version,count,server}`.
- `lsp.diagnostics_all {root?, severity?}` groups every cached URI under that
  root as `<server> <path>:...` lines, or `"no diagnostics"`.

No watcher ingestion, no pull `textDocument/diagnostic`, no annotation of edit
or write output.

## Navigation

`lsp.definition {path, line, character}` (1-based in, 0-based on wire): ensure
open, send `textDocument/definition`, normalize `Location|Location[]|
LocationLink[]` to `path:line:col [-> selection]` lines (target fields for
links, 1-based). `null` is `{ok:true,output:"no definition found"}`.
`lsp.hover {path, line, character}`: same position conversion; `MarkupContent`
takes `value`, `MarkedString` as-is or joined with `\n`, `{language,value}`
renders as a fenced block; `range` renders `(at path:l:c)` when present.
Truncate contents at 4KB plus `…[truncated]`. Both gate on the advertised
provider, race 10s, and report `-32601/-32002/-32800/-32801` as
`lsp <server>.<op> failed: <message>`.

## Lifecycle and resources

Lazy spawn in `getOrStart(serverId, root)` keyed `${serverId}:${root}`; root by
marker walk-up from the path, then `cwd`, then the file's dir; rust without
`Cargo.toml` fails fast without spawning. Spawn with `cwd:root`,
`env:{...process.env,...server.env}`, `stdio:["pipe","pipe","pipe"]`; ENOENT
marks dead immediately. Pending map capped at 32 per client, extra calls fail
fast `{ok:false,"lsp <server> overloaded"}`. Timeouts: initialize 10s,
definition/hover 10s, shutdown 5s. Late responses ignored by id.

Idle shutdown: `idleMs` default 120000 with per-server override; `lastUsed`
bumps on every request, notification, and diagnostic; one 15s interval sweeps
idle clients through `didClose`-all plus shutdown-to-exit ordering and deletes
them from the map; timers unref'd. Dead-server policy copied from MCP: no
auto-restart, exit/error/3-strikes/spawn-ENOENT/init-timeout marks dead, rejects
pending `{ok:false}`, stubs that server's tools to
`{ok:false,output:"lsp <server> unavailable: <reason>"}`, siblings untouched,
next process start retries. `source:"capability"` always.

Main wiring only: `startLspServers(cfg.lsp, registry)` after `buildRegistry()`
(registers tools, starts the sweeper, spawns nothing eagerly); `stopLspServers()`
in the turn-cleanup finally on both print and TUI paths. The loop stays
name-generic and untouched. `fs.ts` untouched.

## Files (6 paths)

- `src/capabilities/lsp.ts` (NEW) — framing, spawn-per-root, init gating,
  sync, diag cache, tool specs plus run, idle sweeper, dead guard, start/stop.
- `src/core/config.ts` (MOD) — additive `lsp:{servers:Record<string,
  LspServerConfig{command,args?,env?,idleMs?,disabled?}>, defaultIdleMs?}`,
  defaults `{servers:{}}`, merge branch mirroring `mcp`.
- `src/main.ts` (MOD) — start/stop wiring only.
- `test/lsp.test.ts` (NEW) — framing splits and partials and malformed input,
  init order, Full sync versions, stale-version drop, severity render,
  definition shapes and null, hover shapes and null, provider-gate skip,
  pending cap, idle close, dead-stays-dead, no orphan.
- `test/fixtures/lsp-fake-server.mjs` (NEW) — Content-Length fake speaking
  initialize/initialized/didOpen/didChange/definition/hover/publishDiagnostics/
  shutdown/exit, with `--hang --crash --no-definition --stale-diag --bad-header`.

## Build sequence (offline-first; real binaries only where named)

1. Fixture. Check: piped `initialize` gets a framed `InitializeResult`; the
   framing-only test subset is green, no network.
2. Transport: framed write, read loop, id map, cap 32. Check: round-trip against
   the fixture; `--bad-header` counted and dropped; `rust-analyzer --version`
   spawn only.
3. Init plus gating: `initialize→initialized`, stored caps, provider gate, 10s
   timeout. Check: fixture init passes; `--no-definition` returns
   provider-missing without a wire send; real `gopls` initializes against a
   temp `go.mod` root.
4. Sync: didOpen/didChange-Full/version map/didClose. Check: fixture records
   open version 1 then change version 2; real `clangd --background-index`
   accepts open plus Full change on a temp `compile_commands.json` root.
5. Diagnostics cache plus tools: handler, `lsp.diagnostics` and
   `lsp.diagnostics_all`, severity render. Check: `--stale-diag` older version
   dropped; real `pyright-langserver --stdio` publishes an error for a temp
   file with an undefined name.
6. Navigation: normalize plus render, null handling, 10s race. Check: `--hang`
   gives `ok:false` timed out; real `typescript-language-server --stdio` returns
   a definition for a temp `tsconfig.json` project; real `rust-analyzer`
   hovers on a temp `Cargo.toml` hello project.
7. Lifecycle plus wiring: lazy per-root map, 120s idle sweeper, dead-stays-dead,
   start/stop in `main.ts`, `lsp` config. Check: two roots equal two processes,
   forced idle timeout leaves zero, killing the fixture mid-call gives
   `ok:false` unavailable with `ps` clean, and typecheck, tests, and the name
   guard are all green.

## Deliberately out

Completion, codeAction, rename, references beyond definition, document and
workspace symbols, semantic tokens (hence no `ui.semanticTokens` in the gopls
init), inlay hints, watched-file and file-operation notifications, pull
`textDocument/diagnostic` (push-only; pull-only servers report `unavailable:
pull-only`), formatting, code lens, progress, work-done tokens, dynamic
registration, configuration. Each breaks only its own surface.

## Standing rules

Zero runtime deps. ESM, real `.ts` extensions, erasable syntax only. `tsc
--noEmit` in the loop. `node scripts/check-names.mjs` exit 0. Never reference
another harness by name. No `Date.now()` where a hash, id, or version is
derived (versions are counters; `receivedAt` is observability only).
