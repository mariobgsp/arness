---
name: design-control-loop
description: Interview the user to design an agentic control loop (sensor, controller, actuator under disturbances) tailored to their codebase, then build it as locally-runnable components plus a scheduled workflow.
sidecars: [references/control-loop-taxonomy.md, references/example-control-loop.md, references/agent-runner-templates.md, references/workflow-template.yml, references/prompt-template.md, references/memory-template.md, references/skill-template.md, references/response-template.md, references/example-skill.md, references/agent-iteration.ts]
---

# Design Control Loop

Use this skill when a user wants to drive some property of their codebase toward a target with small, low-risk, reviewable changes on a schedule — an **agentic control loop**.

Your job is to **interview the user, design the loop _with_ them, then build it for them**. The design must be tailored to _their_ codebase and the tooling they already use. There is no fixed toolset and no template to reproduce: propose options grounded in what you find in the repo, discuss trade-offs, agree on a design, then implement it.

## The mental model

Borrow from control theory. The codebase is a dynamic system being changed continuously (by teammates, dependencies, and generated code — the **disturbances**). A control loop drives it toward a desired state instead of all at once:

- **Set point** — the desired end state for some property of the codebase.
- **Sensor** — measures the current state, producing the gap to the set point.
- **Controller** — decides the next small, low-risk change from that measurement.
- **Actuator** — a coding agent that applies the change and opens a PR.
- The result feeds back into the next run. A human stays _on_ the loop to steer it.

Walk the user through these concepts before designing anything, and treat any worked example you find as an illustration, not a blueprint.

## How to run this skill

- **Read the repo before you ask** (Phase A). Come to the interview with proposals, not a blank form.
- **Tailor every component.** The right sensor, controller, and actuator depend entirely on the user's problem and stack; the examples below spark discussion, never a checklist.
- **Make each component runnable locally and standalone before wiring it into CI** (Phase D). The workflow should only orchestrate pieces the user can already run by hand.
- **Capture the agreed design in writing** before building, so the user can correct it cheaply.

## Outputs

Create or update these in the target repo, tailored to the agreed design:

- The **sensor** and **controller** as version-controlled commands/scripts the user can run locally.
- `.arness/skills/<skill-name>/SKILL.md` — the **actuator** skill capturing the agent's judgement.
- The recurring **workflow** that runs the loop and opens a PR (GitHub Actions by default; whatever CI the repo uses).
- A **memory/feedback file** carrying standing feedback between runs.
- Optionally, a **dampener** (regression gate) that keeps the problem from getting worse while the loop improves it.

## Workflow

### Phase A — Understand the system

Read before asking setup questions:

- Existing CI: `.github/workflows/*.yml`, `.github/actions/**`, or the repo's non-GitHub CI config — runner, checkout, dependency install, cache, and PR conventions.
- Package manager files (`package.json`, `bun.lock`, `pnpm-lock.yaml`, `yarn.lock`, `package-lock.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`).
- Existing validation scripts: typecheck, lint, test, format, and package-scoped commands.
- Existing `.arness/skills`, `.arness/roles`, and any existing agent loops (workflows, `agent-memory`, where glue scripts live) — mirror conventions instead of inventing new ones.
- The static-analysis, linting, codegen, and test tooling already in the repo; these are the likeliest raw material for a sensor.
- The packages, services, and purpose of the repo at a high level.

Completion criterion: you can name the repo's package manager, install command, likely validation commands, CI platform, and any existing loop conventions.

### Phase B — Design the loop with the user

This is an interview. Work through each component, proposing grounded options and surfacing trade-offs rather than mandating a choice, and record the decisions as you go.

1. **Set point.** What property are we driving, to what target? An invariant ("no module imports the old pattern"), a threshold ("coverage ≥ X in these packages"), or a direction ("fewer occurrences each run"). Pin the **scope** too: which directories the loop may change, and which it may only read.

2. **Sensor.** How will the loop measure the gap? Inspect the codebase and existing tooling, then propose what fits _their_ stack — a lint or static-analysis tool, a structural search, a test suite, a type checker, a telemetry query, a small script, or an agent-based check. Discuss the trade-offs that matter to them (stability, cost, repeatability, and whether the measurement can be silently disabled). Aim for a measurement the controller can act on repeatably.

3. **Controller.** How does the loop choose the next increment, sized to stay low-risk and reviewable? Design this _with_ the user: how to prioritise targets, how big one increment is, what "one reviewable unit of work" means here. It can be fully deterministic (a script picking the next target) or fully agentic, and it may be **fused** with the sensor or the actuator. This is the part you **tune over time**; start simple and expect to revise it.

4. **Actuator.** The headless invocation is `arness -p "<prompt>"`: one turn, prints the answer, exits, and reads its route from `ARNESS_MODEL` / `ARNESS_BASE_URL` / `ARNESS_API_KEY`.
   - **Agent + credentials.** Put the route in the job environment from workflow secrets; never a tracked file.
   - **Golden patterns first.** Before automating, establish what a good change looks like: ask whether existing patterns should be followed and inspect the code to find them. Capture these in the actuator skill (Phase C).
   - **Validation.** Decide which commands must pass before the agent commits (propose from Phase A, confirm).

5. **Disturbances + dampener (offer).** Name what changes the system outside the loop (teammates shipping concurrently, dependency bumps, generated code). Then **offer** a dampener: a check that keeps the measured problem from getting worse while the loop chips away at it — a PR check comparing the sensor's output to a baseline and surfacing newly introduced deviations. Optional; some loops do not need one.

Completion criterion: a short written design naming the set point, sensor, controller, actuator (agent + skill + validation), and disturbances/dampener, with every component something the user can run locally.

### Phase C — Build the actuator skill

Write a repo-local skill capturing the actuator's judgement. It can use repo-specific paths and conventions, since it lives in the repository.

- Put ordered behaviour in `SKILL.md` as steps with checkable completion criteria; move long templates and examples to sibling reference files.
- Encode the golden patterns from Phase B4 so the agent follows established conventions.
- Keep one source of truth per rule: do not repeat the same guidance in the skill, the prompt, and the memory file.
- Include a response template defining the agent's final output, which becomes the PR body, and instruct the skill to follow it.
- Frontmatter: `name` matching the directory (a skill named `migrate-foo` lives in `.arness/skills/migrate-foo/`), plus a one-line `description`.

Completion criterion: the skill explains the job clearly enough that the agent can do it unattended, including how to format its final response.

### Phase D — Make each component runnable locally

Before any CI exists, land the sensor and controller as version-controlled commands or scripts (following the repo's convention for where such scripts live), and verify the whole loop by hand:

- Run the **sensor** standalone and confirm it produces a stable, usable measurement.
- Run the **controller** on real sensor output and confirm it selects a sensible next increment.
- Run the **actuator** locally with `arness -p` on a controller-selected target, and confirm it makes the change and passes validation.

Only proceed to CI once each piece runs locally on its own: that keeps the loop debuggable and the workflow a thin orchestrator of things the user can already run.

Completion criterion: the user can run sensor, controller, and actuator locally and independently.

### Phase E — Wire the loop into CI

Assemble the components into a recurring job. GitHub Actions is the default because it already has the code, the secrets, version control, and scheduling — use whatever CI the repo uses.

- Run the loop as **discrete steps: sensor → controller → actuator**, then commit and open a PR using the agent's final message as the body. When components are fused (the sensor prioritises, or one agent both selects and changes), collapse them into one step rather than inventing separation the design does not have.
- Reusable logic can live in a composite action.
- Decide the **cadence** from task risk and review burden (daily, weekdays, weekly, monthly, manual-only, or custom cron).
- Interpolate the memory file (Phase F) into the actuator prompt, after the controller's output.
- Assemble the prompt into a file and run `arness -p "$(cat /tmp/agent-prompt.md)" > /tmp/pr-body.md`, with the route in the job environment.

Completion criterion: the workflow can run from `workflow_dispatch` without relying on files that do not exist.

### Phase F — Put a human on the loop

A scheduled loop drifts without steering. Give the human two channels, both of which should change future behaviour, not just the current PR:

- **Memory/feedback file.** A version-controlled markdown file (e.g. `.github/agent-memory/<task-slug>.md`) loaded deterministically into the actuator's prompt **after the controller** on every run. Good entries: permanent scope exclusions, known false-positive areas, reviewer feedback that should change future selections. Bad entries: one-off instructions, single-run logs.
- **`/iterate` on the PR.** Label each loop's PRs and embed a marker so a workflow only handles comments on PRs it created. When a maintainer comments `/iterate`, the matching workflow loads the PR context (diff, comments) and the feedback, and the agent updates its memory and the PR.

Frame this for the user as **how you tune the controller and skill over time** — the loop gets better because a human keeps correcting it.

Completion criterion: standing feedback survives between runs, and `/iterate` (if enabled) updates the existing PR.

### Phase G — Flow control

Bound work-in-progress so the loop never produces PRs faster than they can be reviewed. **Recommended default: one open PR per loop.**

- The workflow checks for open PRs with this loop's label and no-ops on scheduled runs when the bound is met; manual `workflow_dispatch` runs bypass the check.
- Decide PR metadata: label name, PR title prefix, branch prefix.

Without this, a daily loop can stack duplicate or conflicting PRs while nobody is reviewing. Completion criterion: scheduled runs no-op once the open-PR bound is met.

### Phase H — Validate, dry-run, iterate faster

**Validate** the workflow YAML (`bunx js-yaml file.yml`, `python -c "import yaml,sys; yaml.safe_load(open(sys.argv[1]))" file.yml`, or `yq`), and confirm every path named by the skill, workflow, and memory file exists or is created by this task.

**Dry-run.** A workflow cannot be dispatched until it has run once: add a temporary `push` trigger for the current branch, push, watch it run, then remove the trigger. Review any PR it opens to confirm the loop's behaviour.

**Iterate faster** once the loop is tuned and producing consistently good output: increase the frequency, widen the controller's batch (select N targets per run), run sense→control→actuate N times per run, or run the workflow several times and assign one PR per teammate.

Completion criterion: the YAML parses, every referenced file exists, and the loop has produced at least one reviewed PR.
