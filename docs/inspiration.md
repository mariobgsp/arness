# Design references

Where the shapes in `GUI-PLAN.md` came from, so the next reader can judge the
choices instead of reverse-engineering them.

This file is skipped by `scripts/check-names.mjs` (see the guard's skip list).
Nothing here is a dependency, a port, or a compatibility target. No foreign code,
asset, wording or format is used, and no foreign contract is inherited — the rule
in `CONTEXT.md` decision #12 exists to prevent exactly that, and a design note is
not inheritance.

## Grok Bot (xAI)

Borrowed, as product shape:

- **"Setup is a message, not a workflow builder."** A named entity plus a
  description field plus an immediately usable conversation; the profile editor
  exists but is not a gate. This became the figure creation UX.
- **Durable rules vs. task instructions.** Their docs are explicit that the
  description holds rules that stay true and the message holds per-task text.
  We split the same way, which prevents one-off task text from poisoning every
  future session.
- **Named, durable identity.** A bot is something you return to, not a preset
  you apply. We took the shape and renamed it — see *Vocabulary* below.
- **Approval as a rule surface.** Ask-first vs. allow-automatically, keyed on
  tool and scope. Not in v1; recorded in `GUI-PLAN.md` as core, v1.5.

Deliberately not taken: the shared-computer deployment model. Their own docs warn
that separate bots are not security boundaries; we take the opposite bet with
per-figure sessions. Their sharing format is proprietary and explicitly
non-redistributable, so there is no import path and no template format to match.

## Nous Research Hermes Agent (MIT)

Borrowed, as capability ideas:

- **A context inspector.** A per-category breakdown of where the context window
  actually goes, with a per-file status. We did not copy the layout, but the
  instinct — make context consumption visible and finite — is the same.
- **Published memory budgets as a UI element.** Showing a used/total count for a
  capped store is good design and costs nothing.
- **A pending-writes review queue.** Staged writes you approve with a gist and a
  diff. Same instinct as our approval table; not in v1.
- **Session search over FTS5**, with a locally computed status recap.
- **Worktree-per-agent** as the isolation primitive.
- **A desktop shell rather than a browser tab.** The window is the product:
  a left rail for navigation, a tab strip across the top, a frameless title bar
  with real window controls, and a bottom status line. We took the shell shape,
  not their packaging — see `CONTEXT.md` decision #1 for why ours is a window
  over a loopback server instead of their process layout.
- **The visual discipline of the transcript.** Proportional type for prose with
  monospace reserved for code and commands; the user turn as the only filled
  surface in the thread; inline `code` and **bold** rendered rather than shown
  as raw markdown; hairline separation instead of boxed panels; one easing curve
  rather than per-element durations. None of it needed a webfont or an animation
  library — the whole look came from a type scale, a fixed reading measure, and
  elevation mixed from the twelve theme tokens we already have.

Deliberately not taken: their branch semantics. A branch there is an independent
copy; ours is a pointer — no copying, no information loss, instant. Copying that
would be a downgrade of something already better. Their command vocabulary and
`~/.hermes/` layout are also not ours to mirror.

Also not taken: `/compress` and `/focus`. They are LLM summarization, which
decision #5 rules out here.

## Open standards

The **Agent Skills** `SKILL.md` format is the one open convention in this space.
No compatibility claim is made yet — the spec and licence were not read closely
enough to assert it. If arness ever wants skill interop, that is the format to
implement, and our existing `SKILL.md` layout is already close.

## Vocabulary

Three product concepts converge on similar shapes, and none of them owns a clean
name:

| Our term | The generic concept |
|---|---|
| **Figure** | a named, durable assistant identity |
| **Role** | a subagent definition, spawned per task |
| **Skill** | progressive-disclosure capability, `SKILL.md` |

"Bot" is the obvious generic word and was rejected: it is claimed by several
unrelated products, and it is the specific thing we are not copying. "Agent" was
rejected because this codebase already uses it for a subagent's child. "Profile"
was rejected as too generic next to config profiles.

## What we believe we can do better

Neither reference product ships a visual session tree, and neither ships a graph
linking a run to the tool calls and files it produced. Both have the capability;
neither draws it. Our fork-by-pointer model makes the tree cheap to draw, and the
token/cache graph is a differentiator rather than a port.
