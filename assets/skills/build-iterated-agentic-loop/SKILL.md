---
name: build-iterated-agentic-loop
description: Build a repo-local skill and install a matching iterated coding-agent GitHub Actions workflow, prompt, memory file, and response template.
sidecars: [references/workflow-template.yml, references/agent-runner-templates.md, references/agent-iteration.ts, references/prompt-template.md, references/memory-template.md, references/skill-template.md, references/response-template.md, references/example-skill.md]
---

# Build Iterated Agentic Loop

Use this skill when the user wants to turn a repeatable agent task into a repo-local skill plus a GitHub Actions workflow that runs a coding agent on a schedule, manually, or both.

The target shape is an iterated agentic loop: a focused skill defines the agent's judgement, a workflow invokes the agent with a repo-specific prompt, a memory file carries standing feedback between runs, and each workflow labels its PRs so only one open PR exists per loop. The `narrow-react-prop-types` skill is the concrete reference pattern, and the task skill this produces follows the same shape.

## Outputs

Create or update these files in the target repo:

- `.arness/skills/<skill-name>/SKILL.md` for the repo-local agent behavior. A skill is reached either by the one-line description in the injected index or by `/skill <name>`; `name` must equal the directory.
- `.github/workflows/agent-<task-name>.yml` for the recurring automation.
- `.github/agent-memory/<task-name>.md` for stable feedback and scope constraints.
- Optional references under `.arness/skills/<skill-name>/references/` when the skill needs templates, examples, or long supporting material.

## Workflow

### 1. Explore the target repo

Read before asking setup questions:

- Existing `.github/workflows/*.yml` and `.github/actions/**` for runner, checkout, dependency install, cache, and PR patterns.
- Package manager files (`package.json`, `bun.lock`, `pnpm-lock.yaml`, `yarn.lock`, `package-lock.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`).
- Existing validation scripts, especially typecheck, lint, test, format, and package-scoped commands.
- Existing `.arness/skills` and `.arness/roles` to avoid duplicating conventions.

Completion criterion: you can name the repo's package manager, install command, likely validation commands, and existing workflow conventions.

### 2. Ask setup questions

Walk the user through these decisions, recommending defaults from repo evidence instead of presenting a blank form.

1. **Route and model.** The loop's actuator is `arness -p "<prompt>"`: one turn, prints the answer, exits. Its route comes from `ARNESS_MODEL` / `ARNESS_BASE_URL` / `ARNESS_API_KEY` in the job environment, so the secret is a workflow secret and the key never lands in a tracked file. Confirm the route and the model for the loop.
2. **Cadence**: daily, weekdays, weekly, monthly, manual-only, or custom cron. Recommend from task risk and review burden — most often weekdays, daily, or weekly.
3. **Task**: what should the loop accomplish? Check whether an existing skill already covers it, and ask whether to read recent PRs, git history, or particular directories as reference.
4. **Scope**: which directories/packages the loop may change, and which it may only inspect.
5. **Validation**: which commands must pass before the agent commits (propose from step 1 and confirm).
6. **PR bounding**: should scheduled runs no-op when open PRs from this agent already exist, and how many open PRs to allow before blocking?
   - **Recommended: yes, bound to 1 open PR per loop.** Without bounding, a daily agent can stack up unreviewed PRs faster than a human can read them.
   - The workflow uses a label (e.g. `agent-<task-slug>`) and checks `gh pr list --label <label> --state open`, skipping when the count meets the bound.
   - Manual `workflow_dispatch` runs bypass the bound, so a forced run stays possible.
7. **PR metadata**: label name, PR title prefix, branch prefix. Suggest `[MM/DD][Agent: <Agent Name>]: <Concise Description>`.
8. **Response format**: how the agent formats its final output, which becomes the PR body. Ask what reviewers need — summary stats, risk levels, verification steps, file lists — and write a response template into the skill's `references/`.
9. **Iteration behavior**: should `/iterate` comments on the loop's PRs feed back into the existing PR? If yes, install a small helper script (footer marker + prompt building) wherever the repo keeps CI scripts, and add the `issue_comment` trigger. If no, leave the trigger out.

Completion criterion: every placeholder in the workflow, prompt, and memory template has a chosen value or an explicit default.

### 3. Define the agent job

Extract the smallest repeatable job the agent should perform. Work through three questions with the user:

**What are we finding?** How does the agent identify targets? A CLI tool that reports issues (`eslint --format json`), a search pattern (files matching a shape, components using a deprecated API), a diff or changelog, an old pattern to migrate, or a flaky test from previous CI runs.

**What are we changing?** The transformation per target: fix in place, migrate pattern to pattern, generate from existing sources, or refactor without behaviour change.

**How do we validate?** What proves the change correct: build/typecheck passes, tests pass (or a subset), the tool that found the issue now reports it resolved, lint or format passes.

Completion criterion: the job stated in one sentence, e.g. "Find 5 lint violations, fix them, and verify typecheck and lint pass."

### 4. Write the skill

Write a repo-local skill capturing the agent's judgement. It can name repo paths, packages, and conventions, since it lives in that repository.

- Put ordered behaviour in `SKILL.md` as steps with checkable completion criteria.
- Move long templates and examples into sibling reference files and point at them from `SKILL.md`.
- Keep one source of truth per rule: do not repeat the same guidance in the skill, the prompt, and the memory file.
- Include a response template as a reference file and instruct the agent to follow it for the final output that becomes the PR body.
- Frontmatter: `name` (matching the directory) and a one-line `description`.

Completion criterion: the skill explains the job clearly enough that the agent can follow it unattended, including how to format the final response.

### 5. Write the workflow prompt

Put repo-specific targeting in the workflow prompt, not in the generic skill. Include:

- `Begin by using the <skill-name> skill (read .arness/skills/<skill-name>/SKILL.md).`
- Scope: directories/packages the agent may change and may inspect.
- Instructions: the reviewable unit of work, what to avoid, and how to validate.
- Validation commands in fenced bash where applicable.
- The interpolated contents of `.github/agent-memory/<task-name>.md`.
- Finishing requirements: validate, commit, push, and return a PR-ready summary.

Completion criterion: the prompt carries every repo-specific constraint an unattended run needs.

### 6. Install the memory file

Create `.github/agent-memory/<task-name>.md` and keep it short. Good entries: permanent scope exclusions, known false-positive areas, reviewer feedback that should change future runs. Bad entries: one-off instructions, a single run's validation output, or rules already stated in the skill.

Completion criterion: deleting the memory file would lose useful future-run context, not just history.

### 7. Create the workflow

Create `.github/workflows/agent-<task-name>.yml` and replace every placeholder:

- Workflow name, cron, branch prefix, workflow id, agent label, PR title.
- Runner label, checkout, and dependency install for the repo.
- The agent step, in the job environment:

  ```bash
  arness -p "$(cat /tmp/agent-prompt.md)" > /tmp/pr-body.md
  ```

  with `ARNESS_BASE_URL`, `ARNESS_API_KEY`, and `ARNESS_MODEL` supplied from workflow secrets and job env. `-p` runs one turn and prints only the answer, which is exactly the PR body.
- The prompt assembled into `/tmp/agent-prompt.md`, with the memory file appended after any controller output.
- PR bounding gate: check `gh pr list --label "$AGENT_LABEL" --state open` and compare the count; remove the gate entirely if bounding is off.
- If `/iterate` is enabled, install the iteration helper and add the `issue_comment` trigger; otherwise leave both out.

Completion criterion: the workflow can run from `workflow_dispatch` without relying on files that do not exist.

### 8. Validate and verify

Parse the workflow YAML before committing, with whichever is available:

```bash
bunx js-yaml .github/workflows/agent-<task-name>.yml > /dev/null && echo "Valid YAML"
python -c "import yaml; yaml.safe_load(open('.github/workflows/agent-<task-name>.yml'))"
yq eval '.name' .github/workflows/agent-<task-name>.yml
```

Then check that every path named by the skill, workflow, and memory file exists or is created by this task.

Completion criterion: the YAML parses and every referenced file exists.

### 9. Dry-run the workflow

A workflow cannot be dispatched until it has run once. Bootstrap it:

1. Temporarily add a `push` trigger for the current branch.
2. Commit and push the workflow, skill, memory file, and scripts.
3. Watch the Actions tab and confirm the run succeeds.
4. Remove the temporary `push` trigger and push again; the workflow can now be dispatched via the Actions UI or `gh workflow run`.
5. If the dry run opened a PR, review it to confirm the agent's behaviour, then close or merge as appropriate.

Completion criterion: the workflow appears in the Actions tab and dispatches via `workflow_dispatch`.
