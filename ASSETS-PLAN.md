# arness — hand-port plan (7 roles + 51 skills + minimal loader)

No bulk copy: every file opened, rewritten, committed individually in batch
order. `cp -r` forbidden. Verifier per batch is `git status` showing one new
path per item plus the name guard clean.

## What gets ported

- Roles: 7 hand-ported (2 seeds exist in `assets/agents/`, 5 new). Keep
  name/description/tools/body intent; remap tool names to the arness registry
  (`read grep find ls bash web_search web_fetch task`); strip researcher
  web-tool assumptions, advisor subagent shape, herdr multiplexer refs, slash
  refs, and absolute foreign paths; every other foreign key goes to `meta`
  (never dropped silently); scrub secrets.
- Skills: 51 unique (64 minus 13 byte-identical dups, deduped by sha256 before
  porting; the dup overlay is never a source). Each to
  `assets/skills/<name>/SKILL.md` with the same foreign-assumption strip, body
  kept to task-relevant prose, harness triggers and sidecars moved to `meta`.
- Stays out, zero ported: `MEMORY.md`, `page-table.jsonl`, traces, prompts
  (none exist — ship empty `assets/prompts/.keep` plus a tolerant loader),
  the dup overlay, herdr skills as-is, researcher as-is.

Batch order: seeds (touch nothing, baseline) → pure-file roles → file+bash
roles → ~30 generic skills → ~15 slash-ref/path skills → researcher, advisor-
shape, and herdr-multiplexer skills last (heavy rewrite or defer, never as-is).

## Skills consumer: minimal loader (not extension commands)

51 skills cannot fit in a system prompt, and 51 slash commands is O(N) code
with TUI churn. The loader is O(1): scan plus capped index plus on-demand
`read` (progressive disclosure), matching the PLAN step-9 slot and the
frozen-snapshot cache rule.

`src/core/skills.ts`: scan roots low to high (`assets/skills/`,
`~/.config/arness/skills/`, `<cwd>/.arness/skills/`), one `SKILL.md` per dir,
later wins on collision, missing dir skipped never fatal, unknown frontmatter
tolerated. Frontmatter: `name` (required, dirname fallback), `description`
(required, collapsed to one line, length kept — the renderer truncates; YAML
block scalars `|`/`>` accepted), everything else into `meta` verbatim;
body is markdown after `---`. Index block for the system prompt only: a header
naming the bodies root, an alphabetical roster line naming EVERY skill, then
`- <name>: <description>` detail lines (description cut at a word boundary with
`…`), default cap 80 entries and 6000 chars sorted alpha, overflow line
`- ... (+M more: ls <root>, then read <root>/<name>/SKILL.md)`; full body
never injected. Duplicate names inside one root are reported as a problem.
Snapshot frozen at session start. `skill <name>` slash command
in `src/core/commands.ts` cats the body on demand.

`src/core/system-prompt.ts` (new, PLAN step-9 slot): assemble `[static prose,
AGENTS.md, skills index, ponytail]` deterministically, no timestamps.

## Targets and config

- Roles: `assets/agents/` seeds, `~/.config/arness/roles/` user,
  `<cwd>/.arness/roles/` project, later wins. Reader is the existing
  `loadRoles()` — reuse, do not fork.
- Skills: `assets/skills/<name>/`, `~/.config/arness/skills/<name>/`,
  `<cwd>/.arness/skills/<name>/`. Reader is new `loadSkills()`, same pattern.
- Config: `AgentsConfig.rolesDir` exists; add `SkillsConfig` (`skillsDir`,
  `maxIndexChars`, `maxEntries`) with types, defaults, and env, same pattern.
- Memory: fresh `~/.local/state/arness/memory/{MEMORY.md,USER.md}` created only
  by the later memory wave — never by this port.

## Frontmatter mapping

Understood: `name`, `description`, `tools` (remapped to the arness registry;
unknown names kept but filtered at spawn with a skip). Retained in `meta`:
`model`, `thinking`, `systemPromptMode`, `inheritProjectContext`,
`inheritSkills`, `output`, `defaultProgress`, `owner`, `audience`, plus any
other unknown scalar or list verbatim. Dropped with a note in `meta._dropped`:
`trigger`, `auto-invoke`, `background`, `daemon` (no daemon in v0). Rewritten:
`command`/`slash`/slash-refs to arness names (original in `meta.slashOrig`),
absolute foreign paths and harness names to relative/neutral (originals never
kept — the name guard requires it).

## Per-batch acceptance

- Baseline: typecheck, agents tests, and the name guard green with 2 seeds.
- Each role: loader lists the new name; foreign-path grep empty; its tools are
  a subset of the registry.
- Each skill: dry-run shows the `Skills (N)` index with the new entry;
  foreign-ref grep empty; unknown keys assert-present in `meta`.
- Risky batch: dry-run shows the index hit then an explicit `read` (no body
  auto-injected); rewritten tool lists contain no foreign literals.
- Global after each batch: full tests green; diff stat shows at most
  batch-size new files; the index block stays within 6000 chars.

## Files (4 code, 58 content, 2 tests)

- `src/core/skills.ts` (new): parse, load, capped index render.
- `src/core/system-prompt.ts` (new): deterministic assembly.
- `src/core/config.ts` (mod): `SkillsConfig`.
- `src/core/commands.ts` (mod): `/skill <name>`.
- `assets/agents/*.md` (5 new), `assets/skills/*/SKILL.md` (51 new).
- `test/skills.test.ts` (new): parse, precedence, caps, empty prompts, grep
  fixture. `test/agents.test.ts` (mod): per-role load, tools, meta retention.

## Standing rules

Zero runtime deps. ESM, real `.ts` extensions, erasable syntax only. `tsc
--noEmit` in the loop. `node scripts/check-names.mjs` exit 0 every batch.
Never reference another harness by name in code, comments, ported content, or
tests. Secrets grep gate before every content commit.
