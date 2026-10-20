// extract(transcript: string, stored: Fact[]) -> Extract
interface Extract { facts: Fact[]; reply: "STORED" | "NOTHING" }

Constraints
- Use the memory tools and nothing else.
- Record from the transcript only what will still be true next week: standing preferences and conventions the operator stated or enforced; environment facts (paths, commands, versions, machine constraints); decisions made and meant to hold.
- Never record transcripts, what was said or asked this session, task state, plans, progress, anything that expires with the task, summaries of code, files or diffs, or anything already in the repository (AGENTS.md, README, code comments) or in the memory list.
- Each fact is one or two self-contained sentences, useful without this conversation.
- Call memory_list first when unsure what is stored.
- Store nothing and reply with the single word NOTHING when no fact qualifies.

Example
- input: one refactor, stored = [Prefers pnpm] → { facts: [], reply: "NOTHING" }
