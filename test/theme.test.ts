import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTINS,
  TOKENS,
  loadTheme,
  paint,
  parseTomlScalars,
} from "../src/tui/theme.ts";

function envNoOmarchy(): Record<string, string | undefined> {
  return {
    XDG_STATE_HOME: await0(),
    NO_COLOR: undefined,
  };
}
function await0(): string {
  return `/nonexistent-arness-theme-${Math.random().toString(36).slice(2)}`;
}

test("dark and light builtins are complete and differ", () => {
  for (const v of ["dark", "light"] as const) {
    for (const t of TOKENS) {
      assert.match(
        BUILTINS[v][t],
        /^#[0-9a-fA-F]{6}$/,
        `${v}.${t} must be a hex colour`,
      );
    }
  }
  assert.notDeepEqual(BUILTINS.dark, BUILTINS.light);
});

test("default with no omarchy theme is dark builtin", async () => {
  const loaded = await loadTheme({ env: envNoOmarchy() });
  assert.equal(loaded.source, "builtin");
  assert.equal(loaded.variant, "dark");
  assert.deepEqual(loaded.theme, BUILTINS.dark);
});

test("--theme light/dark force that builtin", async () => {
  const light = await loadTheme({ mode: "light", env: envNoOmarchy() });
  assert.deepEqual(light.theme, BUILTINS.light);
  assert.equal(light.variant, "light");
  assert.equal(light.source, "builtin");
  const dark = await loadTheme({ mode: "dark", env: envNoOmarchy() });
  assert.deepEqual(dark.theme, BUILTINS.dark);
  assert.equal(dark.variant, "dark");
});

test("staged light theme with a missing token falls back to light builtin", async () => {
  const root = await mkdtemp(join(tmpdir(), "arness-omarchy-"));
  const dir = join(root, "current", "theme");
  await mkdir(dir, { recursive: true });
  const colors: Record<string, string> = {};
  for (const t of TOKENS)
    if (t !== "accent") colors[t] = BUILTINS.dark[t] ?? "#000000";
  colors["bg"] = "#123456"; // staged wins where present, not just where we fall back
  await writeFile(
    join(dir, "arness.json"),
    JSON.stringify({ name: "t", version: 1, mode: "light", colors }),
  );
  const loaded = await loadTheme({
    omarchyStateDir: root,
    env: { NO_COLOR: undefined },
  });
  assert.equal(loaded.source, "staged");
  assert.equal(loaded.variant, "light");
  assert.equal(loaded.theme.bg, "#123456", "a staged token must win");
  assert.equal(loaded.theme.accent, BUILTINS.light.accent);
});

test("toml: a # inside quotes is a value, not a comment", () => {
  // Regression: the comment stripper used split("#"), which cut every hex
  // palette value in half. The whole theme then silently fell back to builtins
  // while reporting source colors.toml.
  const parsed = parseTomlScalars(
    [
      'background = "#0c0b0c"',
      'accent = "#b59790" # trailing comment',
      "# a full-line comment",
      'mode = "dark"',
    ].join("\n"),
  );
  assert.equal(parsed.background, "#0c0b0c");
  assert.equal(parsed.accent, "#b59790");
  assert.equal(parsed.mode, "dark");
});

test("golden: staged values match omarchy-theme-color --all", async (t) => {
  // Pins loadTheme to the canonical resolver instead of asserting our own
  // constants back at us. Skipped where omarchy is absent.
  const run = (args: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile("omarchy-theme-color", args, (err, stdout) =>
        err ? reject(err) : resolve(stdout),
      );
    });
  let table: string;
  try {
    table = await run(["--all"]);
  } catch {
    t.skip("omarchy-theme-color unavailable");
    return;
  }
  const map = new Map<string, string>();
  for (const line of table.split("\n")) {
    if (line === "") continue;
    const tab = line.indexOf("\t");
    map.set(line.slice(0, tab), line.slice(tab + 1));
  }
  const loaded = await loadTheme({});
  // Whatever the source (staged arness.json when installed, else colors.toml),
  // the values must equal the canonical resolver — never a stale builtin.
  assert.ok(
    loaded.source === "staged" || loaded.source === "colors.toml",
    `unexpected source ${loaded.source}`,
  );
  const direct: Array<[keyof typeof BUILTINS.dark, string]> = [
    ["bg", "background"],
    ["fg", "foreground"],
    ["muted", "muted"],
    ["accent", "accent"],
    ["success", "green"],
    ["error", "red"],
    ["warning", "yellow"],
    ["info", "cyan"],
    ["diffAdd", "green"],
    ["diffDel", "red"],
    ["selection", "selection"],
  ];
  for (const [ours, theirs] of direct)
    assert.equal(
      loaded.theme[ours],
      map.get(theirs),
      `${ours} must equal the resolver, not a stale builtin`,
    );
  // border is mix(background, foreground, 20%): recompute and allow rounding.
  const hex = (s: string | undefined): [number, number, number] => {
    assert.match(s ?? "", /^#[0-9a-fA-F]{6}$/);
    const n = parseInt((s as string).slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const [br, bg2, bb] = hex(map.get("background"));
  const [fr, fg2, fb] = hex(map.get("foreground"));
  const mix = (a: number, b: number): number => Math.round(a * 0.8 + b * 0.2);
  const [ar, ag, ab] = hex(loaded.theme.border);
  for (const [got, want] of [
    [ar, mix(br, fr)],
    [ag, mix(bg2, fg2)],
    [ab, mix(bb, fb)],
  ] as Array<[number, number]>)
    assert.ok(
      Math.abs(got - want) <= 1,
      `border channel ${got} must match the mix ${want} within rounding`,
    );
});

test("NO_COLOR honored, source/variant still reported", async () => {
  const loaded = await loadTheme({ env: envNoOmarchy() });
  assert.equal(loaded.source, "builtin");
  assert.equal(loaded.variant, "dark");
  assert.equal(paint(loaded.theme, "accent", "hi", { NO_COLOR: "1" }), "hi");
  const coloured = paint(loaded.theme, "accent", "hi", {});
  assert.match(coloured, /^\x1b\[38;2;\d+;\d+;\d+mhi\x1b\[0m$/);
});
