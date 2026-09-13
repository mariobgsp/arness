/**
 * Theme: 12 tokens, omarchy first, builtins as fallback.
 *
 * Read order at startup:
 *   1. staged `arness.json` (rendered by omarchy; preferred)
 *   2. staged `colors.toml` (direct keys + fallback chain; `border` is the one
 *      blend this file computes, since no staged theme defines it)
 *   3. builtin `dark` (default) / `light`
 *
 * `mode: "auto"` follows omarchy when a staged theme exists; tokens omarchy
 * does not supply fall back to the builtin matching the staged theme's own
 * `mode`, so a light omarchy theme is never patched with dark constants. With
 * no staged theme at all the fallback is builtin `dark`. `"dark"` / `"light"`
 * force that builtin and ignore omarchy. `loadTheme` reports `{theme, source,
 * variant}` so a surprise palette is diagnosable in one line.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const TOKENS = [
  "bg",
  "fg",
  "muted",
  "accent",
  "success",
  "error",
  "warning",
  "info",
  "border",
  "diffAdd",
  "diffDel",
  "selection",
] as const;

export type ThemeToken = (typeof TOKENS)[number];
export type Theme = Record<ThemeToken, string>;
export type ThemeSource = "staged" | "colors.toml" | "builtin";
export type ThemeVariant = "dark" | "light";
export type ThemeMode = "auto" | "dark" | "light";

const DARK: Theme = {
  bg: "#1a1b26",
  fg: "#c0caf5",
  muted: "#565f89",
  accent: "#7aa2f7",
  success: "#9ece6a",
  error: "#f7768e",
  warning: "#e0af68",
  info: "#7dcfff",
  border: "#3b4261",
  diffAdd: "#9ece6a",
  diffDel: "#f7768e",
  selection: "#33467c",
};

const LIGHT: Theme = {
  bg: "#fafafa",
  fg: "#1a1b26",
  muted: "#6f6f7d",
  accent: "#34548a",
  success: "#2e7d32",
  error: "#c62828",
  warning: "#9a6a00",
  info: "#0277bd",
  border: "#c9c9d4",
  diffAdd: "#2e7d32",
  diffDel: "#c62828",
  selection: "#b6d0f5",
};

export const BUILTINS: Record<ThemeVariant, Theme> = {
  dark: DARK,
  light: LIGHT,
};

/** omarchy key (or chain fallback) behind each of the 12 tokens. `border` has no
 *  staged key anywhere, so the loader computes the one blend instead. */
const TOML_KEYS: Record<ThemeToken, string[]> = {
  bg: ["background"],
  fg: ["foreground"],
  muted: ["muted"],
  accent: ["accent"],
  success: ["green"],
  error: ["red"],
  warning: ["yellow"],
  info: ["cyan"],
  border: ["border"], // a real staged border wins; otherwise the loader blends
  diffAdd: ["green"],
  diffDel: ["red"],
  selection: ["selection"],
};

export interface LoadThemeOptions {
  /** config.theme.mode or the `--theme` single-run override (CLI wins; the
   *  caller resolves that before calling). */
  mode?: ThemeMode;
  /** omarchy state root; defaults to `~/.local/state/omarchy`. */
  omarchyStateDir?: string;
  env?: Record<string, string | undefined>;
}

export interface LoadedTheme {
  theme: Theme;
  source: ThemeSource;
  variant: ThemeVariant;
}

function stateDir(env: Record<string, string | undefined>): string {
  const base = env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return join(base, "omarchy");
}

function isTheme(x: unknown): x is Partial<Theme> {
  return typeof x === "object" && x !== null;
}

/** `key = "value"` lines only; sections, comments and anything else are
 *  ignored. Twenty lines instead of a dependency for a flat string table. */
export function parseTomlScalars(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const noComment = stripComment(rawLine);
    const m = /^\s*([A-Za-z0-9_.-]+)\s*=\s*"(.*)"\s*$/.exec(noComment);
    if (m?.[1] !== undefined && m[2] !== undefined) out[m[1]] = m[2];
    else {
      const s = /^\s*([A-Za-z0-9_.-]+)\s*=\s*'(.*)'\s*$/.exec(noComment);
      if (s?.[1] !== undefined && s[2] !== undefined) out[s[1]] = s[2];
    }
  }
  return out;
}

/**
 * Strip a trailing `#` comment, but only outside quotes. Every palette value is
 * a `#rrggbb` string, so a naive `split("#")` eats the value itself and the
 * whole theme silently falls back to builtins. That is exactly what happened.
 */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

function isHex(s: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(s);
}

async function readJson(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

function stagedMode(raw: unknown): ThemeVariant {
  if (!isTheme(raw)) return "dark";
  const m =
    (raw as Record<string, unknown>).mode ??
    (isTheme((raw as Record<string, unknown>).colors)
      ? ((raw as Record<string, unknown>).colors as Record<string, unknown>)
          .mode
      : undefined);
  return m === "light" ? "light" : "dark";
}

function stagedColors(raw: unknown): Partial<Theme> {
  if (!isTheme(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const colors = isTheme(rec.colors)
    ? (rec.colors as Record<string, unknown>)
    : rec;
  const out: Partial<Theme> = {};
  for (const t of TOKENS) {
    const v = colors[t];
    if (typeof v === "string" && isHex(v)) out[t] = v;
  }
  return out;
}

export async function loadTheme(
  opts: LoadThemeOptions = {},
): Promise<LoadedTheme> {
  const mode = opts.mode ?? "auto";
  if (mode === "dark" || mode === "light")
    return { theme: { ...BUILTINS[mode] }, source: "builtin", variant: mode };
  const root = opts.omarchyStateDir ?? stateDir(opts.env ?? process.env);
  const themeDir = join(root, "current", "theme");

  const staged = await readJson(join(themeDir, "arness.json"));
  if (staged !== null) {
    const variant = stagedMode(staged);
    const colors = stagedColors(staged);
    const base = BUILTINS[variant];
    const theme = { ...base, ...colors };
    return { theme, source: "staged", variant };
  }

  const tomlText = await readText(join(themeDir, "colors.toml"));
  if (tomlText !== null) {
    const toml = parseTomlScalars(tomlText);
    const variant: ThemeVariant = toml.mode === "light" ? "light" : "dark";
    const base = BUILTINS[variant];
    const theme = { ...base };
    let borderStaged = false;
    for (const t of TOKENS) {
      const keys = TOML_KEYS[t] ?? [];
      for (const k of keys) {
        const v = toml[k];
        if (typeof v === "string" && isHex(v)) {
          theme[t] = v;
          if (t === "border") borderStaged = true;
          break;
        }
      }
    }
    // No staged theme defines `border`; degrading to `muted` is visibly wrong
    // (88 vs a true 60 on the active theme), so compute the one blend here.
    if (!borderStaged) theme.border = mixHex(theme.bg, theme.fg, 0.2);
    return { theme, source: "colors.toml", variant };
  }

  return { theme: { ...DARK }, source: "builtin", variant: "dark" };
}

function hexToRgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

/**
 * The single blend the theme needs: `border = mix(background, foreground, 20%)`.
 * One arithmetic blend over already-validated hex, not the omarchy mix engine.
 */
function mixHex(a: string, b: string, weightB: number): string {
  const pa = hexToRgb(a);
  const pb = hexToRgb(b);
  const mix = (x: number, y: number): number =>
    Math.round(x * (1 - weightB) + y * weightB);
  const two = (n: number): string =>
    Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0");
  return `#${two(mix(pa[0], pb[0]))}${two(mix(pa[1], pb[1]))}${two(mix(pa[2], pb[2]))}`;
}

/** Wrap `text` in the token's foreground colour. `NO_COLOR` (any non-empty
 *  value) returns the text unchanged; source/variant reporting is unaffected. */
export function paint(
  theme: Theme,
  token: ThemeToken,
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const noColor = env.NO_COLOR;
  if (text === "" || (noColor !== undefined && noColor !== "")) return text;
  const [r, g, b] = hexToRgb(theme[token]);
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[0m`;
}
