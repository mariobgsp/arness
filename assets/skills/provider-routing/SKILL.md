---
name: provider-routing
description: Use when a run talks to the wrong model or endpoint, a model reports the wrong context window, or keys and routes need auditing. Which model and base URL a run talks to, where that comes from, and how to point it elsewhere.
---

# Provider Routing

Every request leaves through one path: `model` + `provider` + `baseUrl` + `apiKey`, resolved in one place, so no other module reads the environment for a tunable.

## Resolution order

Later wins:

1. built-in defaults
2. `<configDir>/arness.json` (default `<configDir>` is `~/.config/arness`, or `$ARNESS_CONFIG_DIR`)
3. environment
4. CLI flags

A **malformed config file is a hard error**, never a silent fallback to defaults: a path typo must not quietly read as "no config". Unknown keys are ignored on purpose, so an older binary tolerates a newer file.

## Keys

| Key | Meaning |
| --- | --- |
| `model` | model id sent in the request |
| `provider` | wire adapter; `openai` is the openai-completions adapter |
| `baseUrl` | endpoint root, e.g. `http://127.0.0.1:20128/v1` |
| `apiKey` | bearer for that endpoint |
| `maxTokens` | explicit output cap; the clamp still applies |
| `modelLimits` | `pattern -> { contextWindow, maxOutputTokens }`, `*` wildcard, **first match wins** |
| `optimizer.*` | `tailBreakpoint`, `rtk`, `prune`, `maxTokensFloor`, `reserveTokens` |
| `notices.cacheMiss` | say so when a turn's prompt cache misses unexpectedly |

## Environment and flags

| Env | CLI | Sets |
| --- | --- | --- |
| `ARNESS_MODEL` | `--model` | `model` |
| `ARNESS_PROVIDER` | — | `provider` |
| `ARNESS_BASE_URL` | `--base-url` | `baseUrl` |
| `ARNESS_API_KEY` | — | `apiKey` |
| `ARNESS_MAX_TOKENS` | — | `maxTokens` (rejected if not a number) |
| `ARNESS_TAIL_BREAKPOINT=1` | — | `optimizer.tailBreakpoint` |
| `ARNESS_CONFIG_DIR`, `ARNESS_STATE_DIR` | — | where config and state live |

Keys belong in the environment, never in a repo-tracked file.

## The route

The default `baseUrl` is the local gateway on `127.0.0.1:20128/v1`, which is the intended route while the native cache and token optimization are still being finished: it keeps auth in one place and keeps the ledger and cache accounting honest. Pointing arness straight at a vendor host is a deliberate change, not a default, and it is expected to become the normal case once the native path covers the gateway.

Whatever the route, `--print-config` is how you see what a run will actually use. It prints the resolved config with `apiKey` redacted (an empty key stays empty, so "no key configured" remains visible).

## Model limits

`modelLimits` is the harness's own number, not something the endpoint tells it: the wire formats carry no context window, so a model the config does not name falls back to the `*` entry (200K in / 8K out). When a model really has a larger window, declare it:

```json
{
  "modelLimits": {
    "*deepseek*": { "contextWindow": 1048576, "maxOutputTokens": 384000 },
    "*claude*": { "contextWindow": 1000000, "maxOutputTokens": 64000 },
    "*": { "contextWindow": 200000, "maxOutputTokens": 8192 }
  }
}
```

Patterns are substrings with `*` wildcards and **first match wins**, so order the specific ones first. A wrong window is not cosmetic: the clamp, the reserve, and the `maxTokensFloor` all compute from it, and reasoning tokens count against the output cap, which is why the floor exists.

## Verify

```bash
arness --print-config          # resolved route, key redacted
arness -p "reply with ok"      # one turn end-to-end through that route
arness --savings               # optimizer totals from the ledger
```

Route changes take effect at startup: restart the session rather than expecting a live reload.
