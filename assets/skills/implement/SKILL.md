---
name: implement
description: "Implement a piece of work based on a spec or set of tickets."
disable-model-invocation: true
slashOrig: [/tdd, /code-review]
---

Implement the work described by the user in the spec or tickets.

Build each slice test-first with the tdd skill (`/skill tdd`) where possible, at pre-agreed seams.

Run typechecking regularly, single test files regularly, and the full test suite once at the end.

Once done, review the work with the code-review skill (`/skill code-review`).

Commit your work to the current branch.
