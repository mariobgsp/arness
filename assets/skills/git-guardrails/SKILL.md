---
name: git-guardrails
description: Install a tool-call veto that blocks dangerous git commands (push, reset --hard, clean -f, branch -D, checkout .) before they run. Use when the user wants to prevent destructive git operations or add git safety guardrails.
---

# Git Guardrails

An extension that vetoes dangerous `bash` calls **before they execute**, and tells the model the only honest thing: it does not have authority for that command.

## What gets blocked

- `git push` (all variants, including `--force`)
- `git reset --hard`
- `git clean -f` / `git clean -fd`
- `git branch -D`
- `git checkout .` / `git restore .`

## How the veto works

The extension contract's only blocking hook is `before_tool`. `host.on("before_tool", fn)` receives `{ name, args }` and blocks the call by returning `{ veto: true, reason }`. Notes that matter:

- The budget is **500ms** per veto handler, and a throw or a timeout **disables the owner and lets the turn continue** (fail-open). Keep the handler synchronous, total, and dependency-free.
- Only `before_tool` can block; every other hook is an observer.
- Every veto is logged, so a veto-all guardrail reads as a broken extension instead of a silent wall.
- Extensions are optional by design: `--no-ext` skips them, and removing this one must leave a fully working harness.

## Steps

### 1. Ask scope

Install for **this repo** (`extensions/git-guardrails/`, version-controlled with the code) or for **all projects** (`<configDir>/extensions/git-guardrails/`, where `<configDir>` defaults to `~/.config/arness` or `$ARNESS_CONFIG_DIR`)?

### 2. Write the extension

Create `extensions/git-guardrails/index.ts` (or the config-dir equivalent), default-exporting `setup`:

```ts
const BLOCKED: Array<[string, RegExp]> = [
  ["git push", /\bgit\s+push\b/],
  ["git reset --hard", /\bgit\s+reset\s+--hard\b/],
  ["git clean -f", /\bgit\s+clean\s+-[a-z]*f/],
  ["git branch -D", /\bgit\s+branch\s+-D\b/],
  ["git checkout . / git restore .", /\bgit\s+(checkout|restore)\s+\.(?:\s|$)/],
];

/** The command the veto refuses, or null. Exported so a check can call it. */
export function blockedCommand(command: string): string | null {
  for (const [label, re] of BLOCKED) if (re.test(command)) return label;
  return null;
}

export default function setup(host: {
  on(name: string, fn: (payload: any) => unknown): void;
}): void {
  host.on("before_tool", (payload) => {
    if (payload?.name !== "bash") return;
    const command = payload?.args?.command;
    if (typeof command !== "string") return;
    const hit = blockedCommand(command);
    if (hit === null) return;
    return { veto: true, reason: `no authority for \`${hit}\`` };
  });
}
```

An optional `extension.json` `{ "name": "git-guardrails", "version": "1.0.0" }` names it for diagnostics.

### 3. Verify it bites

The guardrail's whole value is that it fires. Run this beside the extension (Node strips the types, no build step):

```js
// check.mjs — node check.mjs
import setup, { blockedCommand } from "./index.ts";

const handlers = [];
setup({ on: (name, fn) => name === "before_tool" && handlers.push(fn) });
const veto = (command) =>
  handlers.some((fn) => fn({ name: "bash", args: { command } })?.veto === true);

console.assert(blockedCommand("git push origin main"), "git push must be refused");
console.assert(veto("git push origin main"), "the hook must veto git push");
console.assert(veto("git reset --hard HEAD~3"), "the hook must veto reset --hard");
console.assert(!veto("git status --short"), "read-only git must pass");
console.assert(!veto("grep -rn push ."), "matching text must not be vetoed");
console.log("guardrails ok");
```

A pass means: the dangerous forms veto, and ordinary read-only git still runs.

### 4. Ask about customization

Ask whether to add or remove patterns, and edit `BLOCKED` accordingly. Keep each pattern anchored to the real command shape — a bare `/push/` vetoes `grep push`, which trains everyone to work around the guardrail.
