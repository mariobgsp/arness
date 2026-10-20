# demands: review
# The pre-rewrite prompt was `REVIEW_PROMPT` in `capabilities/review.ts`, 854
# chars. Every demand below is a sentence of that text.
before: 214

## D1
demand: Review the work above and record only what will still be true next week.
disposition: kept
slot: constraints

## D2
demand: Use the memory tools and nothing else.
disposition: kept
slot: constraints

## D3
demand: Record standing preferences and conventions the operator stated or enforced.
disposition: kept
slot: constraints

## D4
demand: Record environment facts: paths, commands, versions, machine constraints.
disposition: kept
slot: constraints

## D5
demand: Record decisions that were made and are meant to hold.
disposition: kept
slot: constraints

## D6
demand: Never record transcripts, or what was said and asked in this session.
disposition: kept
slot: constraints

## D7
demand: Never record task state, plans, progress, or anything that expires when the task ends.
disposition: kept
slot: constraints

## D8
demand: Never record summaries of code, files, or diffs.
disposition: kept
slot: constraints

## D9
demand: Never record anything already in the repository (AGENTS.md, README, code comments) or in the memory list.
disposition: kept
slot: constraints

## D10
demand: One or two sentences per fact, self-contained, phrased so it is useful without this conversation.
disposition: kept
slot: constraints

## D11
demand: Call memory_list first if you are unsure what is already stored.
disposition: kept
slot: constraints

## D12
demand: If nothing durable was learned, reply with the single word NOTHING and store nothing.
disposition: kept
slot: constraints
