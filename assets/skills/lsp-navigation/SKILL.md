---
name: lsp-navigation
description: Use as PRIMARY for code intelligence and type/error checks before builds, tests, or a grep-based hunt. Navigate code with LSP-backed definition and hover, and pull proactive diagnostics for one file or the whole workspace.
---

# LSP Navigation and Diagnostics

Use `lsp.definition` and `lsp.hover` as **PRIMARY** for code intelligence, and `lsp.diagnostics` / `lsp.diagnostics_all` as **PRIMARY** for type and error checks. Reach for `grep` first only when the question is about text, not about a symbol.

Diagnostics are **cached and pull-only**: nothing is pushed at you, so pull when you need them, and a result that looks empty usually means the file has not been opened by the server yet.

## Diagnostics

Use `lsp.diagnostics` before builds/tests and after touching several files:

| Need | Tool call |
| --- | --- |
| Check one file | `lsp.diagnostics({ path: "src/file.ts" })` |
| Errors only, one file | `lsp.diagnostics({ path: "src/file.ts", severity: "error" })` |
| Everything under a root | `lsp.diagnostics_all({ root: "src" })` |
| Errors only, workspace | `lsp.diagnostics_all({ root: "src", severity: "error" })` |

`severity` is the **minimum** severity to report, one of `error`, `warning`, `info`, `hint`; leaving it off reports everything cached. `lsp.diagnostics_all` groups by file and takes an optional `root` to keep unrelated directories out of the answer.

Servers resolve from the file's extension and the project's markers (ts, python, rust, go, clangd); `lsp.servers` in the config only **overrides** those entries, it does not switch the capability on or off. If a pull reports no server for the language, say so rather than reading the absence as "no errors".

## Navigation (Code Intelligence)

| Question | Tool call | Parameters |
| --- | --- | --- |
| Where is this defined? | `lsp.definition` | path, line, character |
| What type is this / what does it do? | `lsp.hover` | path, line, character |

Both are **1-based** line and character, and both answer from what the server has indexed. For everything the registry does not carry — references, rename, symbols, call hierarchy, code actions — use `grep` / `find` and say which one you used.

### What to do instead

| Task | Use |
| --- | --- |
| Find patterns (`console.log`) or text / TODOs | `grep` |
| Find files by name | `find` |
| List a directory | `ls` |
| Read file content | `read` |
| Type or error check | `lsp.diagnostics` (one file), `lsp.diagnostics_all` (workspace) |

## Operational Notes

- **`lsp.definition` returns nothing?** The file may not be indexed yet. `read` it, then retry — the pull is what wakes the server for that file.
- **Empty diagnostics for a file you know is broken?** Same cause: pull the file explicitly before trusting a workspace-wide answer.
- **Query from the definition site**, not a usage site, when you are hunting usages with `grep`: a usage-site pattern is partial by construction.
- **Slow servers** (Rust, Go, or a language you configured) answer the second pull, not the first.

## Golden Rule

**Code intelligence → `lsp.definition` / `lsp.hover` first. Type and error validation → `lsp.diagnostics*` first. Text, patterns, filenames → `grep` / `find` / `ls` / `read`.**
