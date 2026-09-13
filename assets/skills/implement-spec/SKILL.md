---
name: implement-spec
description: "Implement a specification in code."
disable-model-invocation: true
slashOrig: [/code-review]
---

You have been provided a spec. This spec should have tickets associated with it, describing how to implement the spec.

The goal is a PR which implements the entire spec on a single branch.

The tickets are not a list of steps. They are a **task graph** with blocking relationships between them. This means there is always a **frontier** of tickets which are ready to be grabbed.

Communication to and from agents working tickets should be sparse. Communicate primarily through **context pointers**: to the spec, tickets, research notes, and previous commits. Don't duplicate information already available via pointers.

**Implementer agents** should be run where possible for **maximum concurrency**.

## Steps

1. Read the spec and tickets. Read enough to understand the task graph.

2. (optional) Delegate any exploration required by the tickets - relevant codebase files or external documentation - with the task tool. The exploration should save its markdown notes in a directory outside the repo, accessible by all future agents. This lets **implementer agents** focus on implementation rather than exploration.

3. Create a branch, and a draft PR. The PR should be marked as 'closing' the spec issue and tickets.

4. Use **implementer agents** (task tool, one per ticket) to implement each ticket. Each implementer agent should work in its own worktree, on its own branch.

5. Once an **implementer agent** completes, merge its work to the PR branch.

6. If this changes the **frontier** of available tickets, kick off more **implementer agents** to work on the new tickets. This allows for maximum concurrency.

7. Once all tickets are complete, run the code-review skill (`/skill code-review`) on the PR branch. Fix all issues raised by the code review in a single **implementer agent**.

8. Mark the PR as ready for review.

9. Clean up all **implementer agent** worktrees.
