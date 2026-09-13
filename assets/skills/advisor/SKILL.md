---
name: advisor
description: Use when the user asks for a recommendation, second opinion, tradeoff analysis, code review, implementation plan, or codebase recon. Route advice, review, planning, and recon to role-overlay children (advisor, reviewer, planner, scout).
---

# Advisor

Advice and recon run as `task` children, each narrowed to one role's tool allowlist. The roles ship in `assets/agents/` and can be overridden per user (`~/.config/arness/roles/`) or per project (`.arness/roles/`).

| Role | Use when | Tools |
| --- | --- | --- |
| `advisor` | Recommendation, tradeoff, second opinion, debugging advice | read, grep, find, ls, bash (read-only bash by policy) |
| `reviewer` | Review a diff or files for bugs, security, and smells | read, grep, find, ls, bash |
| `planner` | Turn context + requirements into a concrete plan | read, grep, find, ls |
| `scout` | Fast recon returning compressed context for another agent | read, grep, find, ls, bash, edit, write |
| `explore` | Structure of the working tree, files, next steps | read, grep, find, ls |
| `research` | A question answered from files and fetched pages | read, grep, web_search, web_fetch |
| `builder` | Implementation of an approved plan | read, grep, find, ls, bash, edit, write |

The allowlist is enforced: a child gets exactly the tools its role names, never `task`, and never anything the role left out. `scout` and `builder` can write; the advisor role cannot, so **advice comes back as text and the parent applies it**.

## Workflow

1. Single question → one `task` with `role: "advisor"`.
2. Recon then decide → `scout`, then `advisor`, passing the scout's report into the advisor's prompt.
3. Plan then implement → `scout`, then `planner`; the **parent** executes the plan (or hands it to `builder`).
4. Review after changes → `reviewer` with the diff scope.

Every task needs: objective, repo/cwd, relevant files or scope, and what the answer must contain. Children run one at a time and cannot spawn their own children, so chain them yourself and carry the context forward in the prompt.

A role file can pin a model and thinking effort per role (that is deployment policy, so it lives in the role file, not in the prompt). The advisor role ships pinned to a strong reasoning configuration; edit the role to change it.
