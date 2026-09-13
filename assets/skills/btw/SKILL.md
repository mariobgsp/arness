---
name: btw
description: Side-channel for off-track questions mid-work without interrupting the main task. Use when the user says "btw", asks project progress, status, recap, or any unrelated question while another task is in progress.
---

# BTW — answer on the side, don't derail

The user is mid-task and wants a quick side answer. Serve it read-only, then hand back to the main task.

## Rules

1. **Read-only.** No `edit`/`write`, no mutating `bash`, no `todo_add`/`todo_update`/`todo_delete`. `todo_list` reads are allowed (for progress questions).
2. **Never block the main work.** No builds, tests, or linters, no long `bash`, no `lsp.diagnostics_all` sweep, no `task` / `crew_spawn`. Max 2–3 cheap reads (`todo_list`, `crew_status`, `git status --short`). If a crew lane is running, inspect it with `crew_status` / `crew_result` only — never cancel or steer it.
3. **Progress questions** ("what's the status", "where are we"): check `todo_list` + `crew_status` + `git status --short`, then report done / now / next in ≤5 lines.
4. **Other questions**: answer directly and concisely from current context. Read files only if needed; never start a new workflow.
5. **Always end with** `→ back to: [one-line main task]` so the user can resume instantly.
6. Keep it short. No essays, no new plans, no unasked follow-ups.
