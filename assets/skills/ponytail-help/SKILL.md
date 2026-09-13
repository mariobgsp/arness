---
name: ponytail-help
description: Quick-reference card for all ponytail modes, skills, and commands. One-shot display, not a persistent mode. Trigger: "ponytail help", "what ponytail commands", "how do I use ponytail".
license: MIT
---

# Ponytail Help

Display this reference card when invoked. One-shot, do NOT change mode,
write flag files, or persist anything.

## Levels

| Level | How to ask | What change |
| ------- | ----------- | ------------- |
| **Lite** | `ponytail lite` | Build what's asked, name the lazier alternative in one line. |
| **Full** | `ponytail` | The ladder enforced: YAGNI → stdlib → native → one line → minimum. Default. |
| **Ultra** | `ponytail ultra` | YAGNI extremist. Deletion before addition. Challenges requirements before building. |

Level sticks until changed or session end.

## Skills

| Skill | Trigger | What it does |
| ------- | --------- | -------------- |
| **ponytail** | "ponytail", "be lazy" | Lazy mode itself. Simplest solution that works. |
| **ponytail-review** | "review for over-engineering" | Over-engineering review: `L42: yagni: factory, one product. Inline.` |
| **ponytail-audit** | "audit this codebase" | Whole-repo over-engineering audit: ranked list of what to delete. |
| **ponytail-debt** | "ponytail debt" | Harvest `ponytail:` shortcut comments into a tracked ledger. |
| **ponytail-gain** | "ponytail gain" | Measured-impact scoreboard: less code, less cost, more speed. |
| **ponytail-help** | "ponytail help" | This card. |

The one-line description in the skills index is what makes each of these fire
unprompted; `/skill <name>` prints the full body on demand.

## Deactivate

Say "stop ponytail" or "normal mode". Resume anytime by asking for a level
again.

## Default Level

The default level is `full`, and the ponytail text is assembled into the system
prompt for every session, so the discipline is active without being invoked.
There is no setting to change it: name the level you want for the session
instead (`ponytail lite`, `ponytail ultra`), or say "stop ponytail" to turn it
off.

## More

Upstream docs + benchmark detail: <https://github.com/DietrichGebert/ponytail>
