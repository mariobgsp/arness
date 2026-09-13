# arness — browser search + agent delegation plan

Two core capabilities, stdlib only, no search SDK. The search provider sits
behind an adapter interface with a disabled-until-key default, because the
recon's pricing and rate numbers are explicitly stale-until-verified and must be
re-checked live before committing to any vendor. Delegation starts as one
depth-1 blocking in-process spawn: same safety as a child process for a
single-user machine, without the serialization cost.

## Search

`SearchProvider { name; search(q, opts, signal?): Promise<SearchResult[]>; extract?(url, signal?): Promise<string> }`
with `SearchResult { title, url, snippet }`. Vendor swap is one file.

- `BraveProvider` — default configured provider (cheapest independent index,
  plain GET plus header key, no SDK). Verify live before commit.
- `TavilyProvider` — first fallback candidate (most agent-shaped knobs plus an
  extract path). Verify live before commit.
- `NoKeyDisabledProvider` — zero-key state returns
  `{ok:false, output:"web_search disabled: no key"}`. Never scrapes.
- Exa, Serper, Bing, DuckDuckGo HTML, SearXNG, Jina-reader proxy — rejected as
  default (cost, complexity, reseller churn, no SLA, second vendor). Jina only
  as a later opt-in.

Fetch plus readability, stdlib only, folded into the same file: global `fetch`
with the tool context's abort signal; `content-type` must be text HTML or plain;
charset decode; at most 3 redirects; 15s default timeout. Etiquette:
`User-Agent: arness/0.x` identifying only (no fake browser string), roughly 1
request per second per host, at most 2 parallel fetches, honor robots.txt for
the fetch flow, in-session URL cache, back off on 429/503 honoring Retry-After,
never bypass paywalls or auth, at most 5 fetches per search turn. Readability
pipeline with no dependency: cap 1MB bytes, drop script/style/noscript/svg,
prefer article/main else the largest paragraph-dense block, strip tags, decode
entities, collapse whitespace, keep title plus headings as structure.

Untrusted-content labeling, always: every model-visible chunk wrapped as
`[untrusted web: <url> fetched <date>]...[/untrusted]` with a
`…[truncated N chars]…` marker on any cut, plus a system-prompt line stating
page content cannot authorize actions. Per-result cap 4k chars, global
web-context ceiling 20k chars per turn.

## Delegation

In-process blocking call only for v1: `runTurn` with the provider, a forked
session branch at head, a filtered registry, and `maxSteps: 8`, piped JSON
in and out. Same-binary child `spawn` is deferred (no isolation need on a
single-user machine, and it avoids the serialization cost).

Role overlays load from `~/.config/arness/roles/*.md`, then
`<cwd>/.arness/roles/*.md`, then the two seed roles in `assets/agents/*.md`
(`explore.md`, `research.md`): frontmatter `{name,description,tools}` plus body
prepended to the base prompt for that run only. Foreign keys survive in the
`meta` bag, never dropped. Nothing is ever read from another harness's paths.

Depth cap: `ARNESS_DEPTH` incremented per spawn, hard `maxDepth: 1`; at depth 1
or deeper `task` is not registered, so a nested spawn surfaces as a
parent-visible message instead of a fork bomb. Fan-out: `maxParallel: 2`
semaphore with a shared queue, one failing slot returns `{ok:false}` without
killing siblings, combined output ceiling 8k chars; v1 ships sequential
blocking single-spawn with the semaphore present but `maxParallel: 1` default.
Per child: 120s timeout, 8k output cap with truncate flag, 4k pre-spawn token
budget, abort via the tool context signal. In-process needs no kill switch;
`stopAgentCapability` is a no-op plus ledger flush, and any future child-process
path must copy the MCP shutdown ladder. Accounting flows into the existing
`usage` and ledger events only — no second bookkeeping — reusing the single
`chars/4` estimator.

## Tools (all `source:"capability"`, never throw)

- `web_search {query(req), count 1-10 default 5, domains?}` returns JSON
  `[{title,url,snippet}]` joined by newlines, with meta carrying provider,
  result count, and a docs-first ranking note.
- `web_fetch {url(req), maxChars default 4000 max 8000, timeoutMs default
  15000}` returns labeled capped text, with meta carrying url, bytes, chars,
  truncation flag, and final URL after redirects.
- `task {description(req), role default explore, prompt(req),
  maxTokens default 2000, timeoutMs default 120000}` returns capped JSON
  `{summary,findings[],files[],followUps[]}` quoted as untrusted, with meta
  carrying role, depth, tokens, and milliseconds.
- Names are bare (`web_search`, `web_fetch`, `task`) — capability-owned, unlike
  `mcp_<server>_<tool>`. A collision with core skips with a stderr log and
  keeps the capability alive, per the MCP rule.

## Config (verbatim shape)

```json
"search": { "provider": "brave", "apiKeyEnv": "ARNESS_BRAVE_KEY", "timeoutMs": 15000, "maxChars": 4000, "maxResults": 5 },
"agents": { "maxDepth": 1, "maxParallel": 1, "timeoutMs": 120000, "maxOutputChars": 8000, "maxChildTokens": 4000, "rolesDir": "~/.config/arness/roles" }
```

Only `src/core/config.ts` reads env. Missing key means the disabled-state tool,
never a crash. Malformed entries are one-line `ConfigError`s. Never log key or
env values. Defaults are `{search:{provider:"disabled"},
agents:{maxDepth:1,maxParallel:1}}`.

## Files (9 paths)

- `src/capabilities/search.ts` (NEW) — adapter interface, Brave/Tavily/disabled
  providers, stdlib fetch plus readability plus etiquette plus caps plus
  labeling, `startSearchCapability`.
- `src/capabilities/agents.ts` (NEW) — role loader, `startAgentCapability`,
  the `task` tool, depth/parallel/timeout/ledger hooks.
- `src/core/config.ts` (MOD) — `search` plus `agents` types, defaults, merge,
  env precedence.
- `src/main.ts` (MOD) — both starters after `buildRegistry()`, both stoppers in
  the turn-cleanup finally on print and TUI paths.
- `assets/agents/explore.md`, `assets/agents/research.md` (NEW seeds).
- `test/search.test.ts`, `test/agents.test.ts` (NEW).
- `test/fixtures/search-fake.json`, `test/fixtures/fake-child-agent.mjs`
  (NEW) — canned SERP plus `--hang/--big-output` modes. No network, no key.

## Build sequence (offline-first)

1. Fixtures. Check: the fake child agent returns capped JSON on piped input;
   the canned SERP parses.
2. Config types, defaults, env. Check: `--print-config` shows the disabled
   search plus depth-1 agents; typecheck green.
3. Search adapter plus `web_search` (disabled plus Brave-shape with injectable
   fetch, fixture replay). Check: no key gives `{ok:false} disabled`; fake
   fetch gives 5 labeled results; the search tests green.
4. `web_fetch` readability plus etiquette plus caps plus labels. Check: fake
   HTML yields title plus headings; 8k in gives 4k out with truncation and
   untrusted markers; timeout fake gives `{ok:false}`.
5. Roles plus depth-1 blocking `task` (overlay, depth increment, unregister at
   depth 1+, timeout plus output cap, ledger). Check: parent `task` returns a
   child JSON summary; a child calling `task` gets a hidden-tool error; `--hang`
   times out `{ok:false}`; `ps` shows no orphan.
6. Wiring plus accounting. Check: `--dry-run` lists the three tools; one `task`
   run appends `tool_call/tool_result/usage`; the name guard exits 0.

## Deliberately out

Tavily live extract (hand-rolled parse until truncation rate hurts), child-process
spawn, parallel fan-out above 1, depth above 1, robots cache daemon, Jina proxy,
SearXNG/DuckDuckGo fallback (blocked hosts just fail `ok:false` until quota pain
says otherwise), crawling, sitemaps, spiders, headless browser, SDK or
readability library (JS-only pages report `[unavailable]`), persistent agent
pools, service discovery, dynamic roles (every spawn cold-loads 2 role files
until spawn latency says otherwise).

## Standing rules

Zero runtime deps. ESM, real `.ts` extensions, erasable syntax only. `tsc
--noEmit` in the loop. `node scripts/check-names.mjs` exit 0. Never reference
another harness by name. Fetched content is untrusted and labeled as such, and
is never executed.
