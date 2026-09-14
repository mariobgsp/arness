# arness

A lean, local AI coding harness: CLI + TUI, MCP/LSP, skills, extensions,
and a token optimizer. Ships as a single binary — no runtime needed.

## Install

Linux / macOS:

```sh
curl -fsSL https://raw.githubusercontent.com/mariobgsp/arness/master/install.sh | sh
```

Installs to `~/.local/share/arness` and links `~/.local/bin/arness`.

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/mariobgsp/arness/master/install.ps1 | iex
```

Installs to `%LOCALAPPDATA%\arness` and adds a shim dir to your user PATH.

Then, from anywhere:

```sh
arness                          # interactive TUI, new session
arness -p "explain src/main.ts" # one turn, print, exit
arness -p "..." --dry-run     # optimizer report, sends no request
```

Grab a specific version: `ARNESS_VERSION=v0.1.0 ... | sh`
(`$env:ARNESS_VERSION="v0.1.0"` on Windows).
Direct download: [releases](https://github.com/mariobgsp/arness/releases)
(`arness-{linux,darwin,windows}-{x64,arm64}.tar.gz|.zip`).

Spec of record: `CONTEXT.md` (vocabulary, locked decisions) and
`PLAN.md` (design, build sequence, risks).

## Develop

Requirements (dev only): **node v26.8.1**, `bun` (for `node --run build`).

Config: `~/.config/arness/arness.json` (every key optional — see
`src/core/config.ts` for the defaults). Environment overrides:
`ARNESS_MODEL`, `ARNESS_BASE_URL`, `ARNESS_API_KEY`, `ARNESS_MAX_TOKENS`,
`ARNESS_CONFIG_DIR`, `ARNESS_STATE_DIR`, `ARNESS_TAIL_BREAKPOINT`.

State (XDG): `~/.local/state/arness/sessions/<cwd-slug>/<iso>_<id>.jsonl`
(one JSONL event log per session) and `~/.local/state/arness/optimizer.jsonl`
(one savings row per provider call).

Print mode writes the answer to stdout and status lines to stderr:
optimizer accounting, the turn's token line, session totals, and the log path.

## Checks

```sh
node --run check       # no foreign harness references (scripts/check-names.mjs)
node --run typecheck   # tsc --noEmit, erasable syntax only
node --run test        # node --test
node --run verify      # all three, in that order
```

Test discovery is node's own default: on node 26 `node --test` finds
`test/*.test.ts` with no flags. `node --test "test/*.test.ts"` is equivalent if
you prefer it explicit. Tests never touch the network — the provider adapter is
parsed against the committed SSE captures in `test/fixtures/`.

## Notes

- The `bash` tool runs `bash -lc` on Linux/macOS and `cmd /c` on Windows:
  unrestricted code execution. This is a single-user
  local CLI, **not** a sandbox — there is no isolation layer, and none is
  promised. The `tool_call` extension hook (next wave) exists so an extension
  can veto a call before it runs.
- Types for the node stdlib surface used here are declared by hand in
  `src/types/node.d.ts`: node ships none, and this project keeps `typescript`
  as its only devDependency.
- Built so far: config, event log + branches, context view, provider adapter,
  tokens, optimizer (prefix order, compression, clamp, breakpoints, prune),
  savings ledger, tools, the turn loop, print mode.
- Not built yet (next wave): TUI, system prompt + skills, extension API,
  omarchy theme, subagents, memory and auto-learn.
