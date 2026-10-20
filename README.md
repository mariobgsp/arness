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
arness gui                      # browser cockpit on 127.0.0.1
arness gui --figure reviewer    # …as a named figure
arness reindex                  # rebuild the derived index from the logs
arness -p "explain src/main.ts" # one turn, print, exit
arness -p "..." --dry-run     # optimizer report, sends no request
```

## Cockpit

`arness gui` serves a local browser front-end over the same core the TUI uses —
one process, one session, one turn at a time, bound to `127.0.0.1` and gone when
the process exits. It is not a service: no daemon, no accounts, no sharing.

- **Live transcript** streamed over SSE, the same `LoopDeps.emit` the TUI binds.
- **Token & cache flow graph** — one node per provider call, token counts on the
  edges. A cache miss is drawn in the error colour; a *figure switch* is drawn
  dashed and labelled, because it is expected rather than a regression.
- **Sessions & search** — FTS5 across every session on this machine. Local,
  free, instant: no model call, so searching costs nothing.
- **Figures** — a persistent assistant identity, a `Role` promoted. A file under
  `~/.config/arness/figures/<name>.md`; its durable rules join the system prompt
  once, at session start. `--figure <name>` selects one.
- **Approvals** — a core rule table (`{tool, path?, decision}`) deciding whether
  a call asks, is allowed, or is denied. The default is `ask`. A rule that asks
  with nobody to ask **refuses**.
- **Theme** — the same 12 tokens the TUI uses, delivered as CSS custom
  properties, so omarchy themes the cockpit like any other application.

Security is hardening, not isolation: `bash` is unrestricted and this is not a
sandbox. The server binds loopback only, exchanges a per-launch token (carried
in the URL *fragment*, so it never reaches a server log) for an `HttpOnly`
cookie, checks `Host` strictly against DNS rebinding, sends no CORS headers, and
sets a CSP that forbids loading anything external.

## Approvals

`~/.config/arness/arness.json`:

```json
{
  "approvals": {
    "rules": [
      { "tool": "read", "decision": "allow" },
      { "tool": "bash", "path": "/home/you/project", "decision": "allow" },
      { "tool": "write", "path": "/etc", "decision": "deny" }
    ]
  }
}
```

A rule naming a path beats one naming only the tool; a `deny` anywhere in the
matched set is final. Anything unmatched asks. A rule with an unrecognised
verdict is dropped rather than treated as `allow`.

Grab a specific version: `ARNESS_VERSION=v0.2.0 ... | sh`
(`$env:ARNESS_VERSION="v0.2.0"` on Windows).
Direct download: [releases](https://github.com/mariobgsp/arness/releases)
(`arness-{linux,darwin,windows}-{x64,arm64}.tar.gz|.zip`).

Spec of record: `CONTEXT.md` (vocabulary, locked decisions) and
`PLAN.md` (design, build sequence, risks).

## Develop

Requirements (dev only): **node v26.8.1**, `bun` (for `node --run build`).

Config: `~/.config/arness/arness.json` on Linux/macOS,
`%APPDATA%\arness\arness.json` on Windows (every key optional — see
`src/core/config.ts` for the defaults). Environment overrides:
`ARNESS_MODEL`, `ARNESS_BASE_URL`, `ARNESS_API_KEY`, `ARNESS_MAX_TOKENS`,
`ARNESS_CONFIG_DIR`, `ARNESS_STATE_DIR`, `ARNESS_TAIL_BREAKPOINT`.

State: `~/.local/state/arness/` on Linux/macOS,
`%LOCALAPPDATA%\arness\` on Windows — `sessions/<cwd-slug>/<iso>_<id>.jsonl`
(one JSONL event log per session) and `optimizer.jsonl`
(one savings row per provider call). The cockpit adds `index.sqlite`, a
**derived** read model over those logs: disposable, rebuilt by `arness reindex`,
never authoritative. The JSONL remains the only record that matters.

Print mode writes the answer to stdout and status lines to stderr:
optimizer accounting, the turn's token line, session totals, and the log path.

## Checks

```sh
node --run check       # no foreign harness references (scripts/check-names.mjs)
node --run typecheck   # tsc --noEmit, erasable syntax only
node --run test        # node --test
node --run sweep       # feature sweep through the real CLI (offline)
node --run verify      # all four, in that order
```

The sweep is a smoke test with a summary: it drives the commands a person
actually types, in an isolated state dir, and reports one line per feature. It
sends no requests.

Test discovery is node's own default: on node 26 `node --test` finds
`test/*.test.ts` with no flags. `node --test "test/*.test.ts"` is equivalent if
you prefer it explicit. Tests never touch the network — the provider adapter is
parsed against the committed SSE captures in `test/fixtures/`.

## Notes

- The `bash` tool runs `bash -lc` on Linux/macOS and `cmd /c` on Windows:
  unrestricted code execution. This is a single-user
  local CLI, **not** a sandbox — there is no isolation layer, and none is
  promised. Two gates sit in front of a call: the `before_tool` extension hook,
  and the core approval table. Neither is a sandbox; both refuse by default.
- `typescript` is the only devDependency (used for `tsc --noEmit` only). The
  cockpit adds no dependency either: `node:sqlite` is stdlib, and the client is
  hand-written with no framework and no build step.
- Built so far: config, event log + branches (`/fork`, `/switch`, `/undo`),
  provider adapter, tokens, optimizer (prefix order, compression, clamp,
  breakpoints, prune), savings ledger, tools, turn loop, print mode, TUI,
  system prompt + skills, extension API, omarchy theme, subagents, memory,
  auto-learn review, MCP + LSP capabilities, the browser cockpit (derived
  SQLite index with FTS5 search, the token/cache graph, figures, approvals).
