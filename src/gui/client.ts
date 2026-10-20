/**
 * The client: hand-written, no framework, no bundler, no build step.
 *
 * There is nothing to compile, so this ships as a string that the server
 * inlines — which means the whole front-end is one file a human can read top to
 * bottom, and `tsc --noEmit` still checks the one part worth checking (this
 * module is plain JS-in-a-string, checked by `test/e2e.test.ts` for the
 * invariants that matter: no external requests, no eval, theme-driven colour).
 *
 * Colour comes exclusively from the `--a-*` custom properties the server injects
 * from `loadTheme()`, so omarchy themes the cockpit like any other application
 * and there is no second token cascade to keep in sync. The one derived value
 * the design needs is an elevation — a surface that is neither the page nor the
 * text — and it is `color-mix()` against the same two tokens at each use site
 * rather than a thirteenth variable, so the cascade stays exactly twelve.
 */

import { TOKENS, type LoadedTheme } from "../tui/theme.ts";
import { CLIENT_JS } from "./client-app.ts";

/* Surfaces and hairlines are the two values a desktop app needs and a colour
   scheme does not carry. Both are mixed from the tokens that already exist:
   `lift()` is a card sitting on the page, `hairline()` is a separator that
   recedes. No literal appears below — `test/e2e.test.ts` asserts that, and it is
   the assertion that keeps omarchy in charge of the palette. */
const lift = (pct: number): string =>
  `color-mix(in srgb, var(--a-fg) ${pct}%, var(--a-bg))`;
const hairline = (pct = 70): string =>
  `color-mix(in srgb, var(--a-border) ${pct}%, transparent)`;

/* One curve for everything that moves. A spring-ish bezier: fast out of the
   gate, long settle. `linear` and `ease-in-out` read as machine motion. */
const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const move = (props: string, ms = 180): string =>
  `${props} ${ms}ms ${EASE}`;

/* The page is set in a proportional grotesque and reserves monospace for code,
   commands and numbers. A terminal typeface across prose is the single loudest
   tell that an app is really a TUI in a window. Noto Sans leads because it is
   the one family here with a real weight range (Light through Black); macOS and
   Windows have no Noto Sans and fall through to their own system face. */
const SANS = '"Noto Sans", system-ui, "Segoe UI", sans-serif';
const MONO = 'ui-monospace, "JetBrains Mono", "Noto Sans Mono", monospace';

/** `diffAdd` → `diff-add`, so the client names the same tokens the TUI paints. */
function kebab(token: string): string {
  return token.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

export const STYLES = `
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  background: var(--a-bg);
  color: var(--a-fg);
  font: 13.5px/1.65 ${SANS};
  -webkit-font-smoothing: antialiased;
}
::selection { background: var(--a-selection); color: var(--a-fg); }
:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--a-accent) 60%, transparent);
  outline-offset: 2px;
}
* { scrollbar-width: thin; scrollbar-color: var(--a-border) transparent; }

/* ---- shell: a rail for navigation, a column for the work ---------------- */
#shell { display: grid; grid-template-columns: 232px 1fr; grid-template-rows: auto minmax(0, 1fr); height: 100dvh; }

/* ---- window chrome (desktop shell only) --------------------------------
   The window is frameless, so the title strip is the page's own. It is a
   drag region for the compositor and carries the three window buttons; cut 2
   fills the empty middle with the tab strip. Rendered hidden in the browser
   cockpit, where there are no window buttons to press -- it stays in the grid
   so both shapes share one layout. */
#chrome {
  grid-column: 1 / -1; display: none;
  align-items: center;
  height: 38px;
  background: ${lift(2)};
  border-bottom: 1px solid ${hairline()};
  -webkit-user-select: none; user-select: none;
}
body.desktop #chrome { display: flex; }
#chrome .grip { flex: 1; align-self: stretch; }
#chrome button {
  display: grid; place-items: center;
  width: 44px; height: 38px;
  background: transparent; border: 0; color: var(--a-muted);
  cursor: pointer;
  transition: ${move("background-color, color")};
}
#chrome button:hover { background: ${lift(6)}; color: var(--a-fg); }
#chrome button[data-window="close"]:hover { background: var(--a-error); color: var(--a-bg); }
#chrome button:disabled { opacity: 0.3; cursor: default; }
#chrome svg { width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 1.1; }

#rail {
  display: flex; flex-direction: column; min-height: 0;
  background: ${lift(2)};
  border-right: 1px solid ${hairline()};
}
#brand {
  display: flex; align-items: center; gap: 9px;
  height: 46px; padding: 0 18px;
  font-weight: 600; font-size: 13.5px; letter-spacing: -0.01em;
}
#brand .mark {
  width: 9px; height: 9px; border-radius: 3px;
  background: var(--a-accent);
}
#nav { display: flex; flex-direction: column; gap: 2px; padding: 8px; }
.nav-item {
  display: flex; align-items: center; gap: 10px;
  padding: 7px 10px;
  background: transparent; border: 0; border-radius: 8px;
  color: var(--a-muted); font: inherit; text-align: left; cursor: pointer;
  transition: ${move("background-color, color")};
}
.nav-item::before {
  content: ""; width: 5px; height: 5px; border-radius: 50%;
  background: currentColor; opacity: 0.45;
}
.nav-item:hover { background: ${lift(5)}; color: var(--a-fg); }
.nav-item[aria-pressed="true"] {
  background: color-mix(in srgb, var(--a-accent) 15%, transparent);
  color: var(--a-fg);
}
.nav-item[aria-pressed="true"]::before { opacity: 1; }
#rail-foot {
  margin-top: auto; padding: 12px 18px;
  border-top: 1px solid ${hairline()};
  color: var(--a-muted); font-size: 12px; overflow-wrap: anywhere;
}

#work {
  display: grid; grid-template-rows: 1fr auto;
  min-width: 0; min-height: 0;
}
main { display: grid; grid-template-columns: 1fr; min-height: 0; }
/* The display:flex below would otherwise beat the UA stylesheet rule for the
   hidden attribute — origin wins over specificity — so every pane stayed on
   screen at once and the tabs did nothing. Restore it explicitly. */
section[hidden] { display: none; }
section { min-width: 0; min-height: 0; display: flex; flex-direction: column; }
h2 {
  position: sticky; top: 0; z-index: 1;
  margin: 0; padding: 16px 24px 10px;
  background: var(--a-bg);
  font-size: 11px; font-weight: 500;
  letter-spacing: 0.11em; text-transform: uppercase;
  color: var(--a-muted);
}
.scroll { overflow: auto; padding: 0 24px 26px; flex: 1; min-height: 0; }

/* ---- transcript ---------------------------------------------------------
   A measured column: prose stops being readable past ~78 characters, and the
   user card is the only filled surface in the thread, so the eye finds the turn
   boundary without a rule or an avatar. */
#transcript {
  display: flex; flex-direction: column; gap: 16px;
  width: 100%; max-width: 800px; margin: 0 auto; padding-top: 8px;
}
.msg {
  margin: 0; white-space: pre-wrap; overflow-wrap: anywhere;
  animation: rise 340ms ${EASE} both;
}
@keyframes rise {
  from { opacity: 0; transform: translateY(7px); }
  to { opacity: 1; transform: none; }
}
.msg.user {
  align-self: flex-start;
  padding: 11px 15px; border-radius: 13px;
  background: ${lift(6)};
  border: 1px solid ${lift(9)};
}
.msg.assistant { font-size: 14.5px; line-height: 1.72; }
.msg.tool {
  padding-left: 12px;
  border-left: 2px solid ${hairline(90)};
  color: var(--a-muted);
  font-family: ${MONO}; font-size: 12px; line-height: 1.55;
}
.msg.tool .ok { color: var(--a-success); }
.msg.tool .bad { color: var(--a-error); }
.msg.notice, .msg.system { color: var(--a-info); font-size: 13px; }
.msg.error { color: var(--a-error); }
.msg strong { font-weight: 600; }
.msg code {
  font-family: ${MONO}; font-size: 0.88em;
  background: ${lift(9)}; border: 1px solid ${lift(7)};
  border-radius: 5px; padding: 0.08em 0.34em;
}

/* ---- graph ------------------------------------------------------------- */
#graph { display: block; width: 100%; }
#graph .node rect { fill: ${lift(4)}; stroke: ${hairline()}; rx: 6; }
#graph .node.miss rect { stroke: var(--a-error); }
#graph .node.switch rect { stroke: var(--a-info); stroke-dasharray: 3 2; }
#graph .node text { fill: var(--a-fg); font-size: 10px; }
#graph .node text.sub { fill: var(--a-muted); }
#graph .edge { stroke: var(--a-muted); stroke-width: 1; fill: none; }
#graph .edge.reread { stroke: var(--a-error); stroke-width: 2; }
#graph .edge.expected { stroke: var(--a-info); stroke-dasharray: 3 2; }
#graph .hit { fill: var(--a-success); }

/* ---- tables & search --------------------------------------------------- */
table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
th, td {
  text-align: left; padding: 8px 10px;
  border-bottom: 1px solid ${hairline(55)};
}
th {
  color: var(--a-muted); font-weight: 500;
  font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase;
}
td.num { text-align: right; color: var(--a-muted); font-variant-numeric: tabular-nums; }
#search {
  width: 100%; margin-bottom: 16px; padding: 9px 13px;
  background: ${lift(4)}; color: var(--a-fg);
  border: 1px solid ${hairline(85)}; border-radius: 11px;
  font: inherit; font-size: 13px;
  transition: ${move("border-color, background-color", 200)};
}
#search:focus {
  outline: none; border-color: color-mix(in srgb, var(--a-accent) 55%, transparent);
  background: ${lift(6)};
}
.hit { padding: 11px 0; border-bottom: 1px solid ${hairline(55)}; }
.hit .meta {
  color: var(--a-muted); font-size: 11px;
  letter-spacing: 0.06em; text-transform: uppercase;
}
.hit mark {
  background: var(--a-selection); color: var(--a-fg);
  border-radius: 3px; padding: 0 2px;
}
.empty { color: var(--a-muted); }

/* ---- connect -----------------------------------------------------------
   One rule per control, so the panel is theme-driven like the rest of the page
   rather than falling back to the browser default in browser blue. */
#pane-connect label {
  display: block; margin: 18px 0 7px;
  color: var(--a-muted); font-size: 11px;
  letter-spacing: 0.08em; text-transform: uppercase;
}
#pane-connect input, #pane-connect select {
  width: 100%; padding: 9px 13px;
  background: ${lift(4)}; color: var(--a-fg);
  border: 1px solid ${hairline(85)}; border-radius: 11px;
  font: inherit;
  transition: ${move("border-color", 200)};
}
#pane-connect input:focus, #pane-connect select:focus {
  outline: none; border-color: color-mix(in srgb, var(--a-accent) 55%, transparent);
}
#pane-connect button {
  margin: 18px 10px 0 0; padding: 9px 20px;
  background: var(--a-accent); color: var(--a-bg); border: 0;
  border-radius: 999px; font: inherit; font-weight: 500; cursor: pointer;
  transition: ${move("transform, opacity")};
}
#pane-connect button:hover:not(:disabled) { transform: translateY(-1px); }
#pane-connect button:active:not(:disabled) { transform: scale(0.97); }
#pane-connect button:disabled { opacity: 0.4; cursor: default; }
#connect-now { margin: 0; color: var(--a-fg); }
#connect-msg { margin: 10px 0 0; min-height: 1.4em; }
#connect-msg.ok { color: var(--a-success); }
#connect-msg.bad { color: var(--a-error); }

/* ---- composer & status -------------------------------------------------
   The composer is one lit surface with the send control nested at its right
   edge, and the status line sits under it rather than over it: the thread reads
   down to the prompt the way a desktop client does. */
footer { padding: 16px 24px 0; }
#compose {
  display: flex; align-items: flex-end; gap: 10px;
  width: 100%; max-width: 800px; margin: 0 auto; padding: 10px 10px 10px 17px;
  background: ${lift(5)};
  border: 1px solid ${hairline(85)};
  border-radius: 15px;
  transition: ${move("border-color, background-color", 200)};
}
#compose:focus-within {
  background: ${lift(7)};
  border-color: color-mix(in srgb, var(--a-accent) 50%, transparent);
}
#input {
  flex: 1; min-width: 0; padding: 4px 0;
  background: transparent; border: 0; outline: none;
  color: var(--a-fg); font: inherit; font-size: 14px; line-height: 1.6;
  resize: none;
}
#input::placeholder { color: var(--a-muted); }
#send {
  flex: none; width: 34px; height: 34px;
  background: var(--a-accent); color: var(--a-bg); border: 0;
  border-radius: 50%; font: inherit; font-size: 15px; line-height: 1; cursor: pointer;
  transition: ${move("transform, opacity")};
}
#send:hover:not(:disabled) { transform: scale(1.07); }
#send:active:not(:disabled) { transform: scale(0.93); }
#send:disabled { opacity: 0.35; cursor: default; }
#status {
  width: 100%; max-width: 800px; margin: 10px auto 0;
  padding: 0 3px 13px;
  color: var(--a-muted); font-size: 11.5px; min-height: 1.4em;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}

/* Motion is decoration; a reader who asked for less of it gets the layout
   without the choreography, not a faster version of it. */
@media (prefers-reduced-motion: reduce) {
  .msg { animation: none; }
  .nav-item, #send, #pane-connect button, #search, #compose, #input {
    transition: none;
  }
}

/* Narrow: the rail becomes a top strip and the reading column keeps its
   measure rather than stretching across the viewport. */
@media (max-width: 860px) {
  #shell {
    grid-template-columns: 1fr;
    grid-template-rows: auto auto minmax(0, 1fr);
  }
  #rail {
    flex-direction: row; align-items: center; gap: 12px;
    border-right: 0; border-bottom: 1px solid ${hairline()};
  }
  #brand { height: auto; padding: 12px 14px; }
  #brand span { display: none; }
  #nav { flex-direction: row; padding: 8px 4px; overflow-x: auto; }
  #rail-foot {
    margin-top: 0; margin-left: auto; padding: 12px 14px;
    border-top: 0; max-width: 44vw; text-align: right;
  }
  .scroll, footer { padding-left: 14px; padding-right: 14px; }
}
`;

/** The three window buttons are drawn only when the desktop shell started
 *  this server. Thin 1px strokes, inline: an icon set would be a dependency
 *  and a CSP `img-src` for three glyphs. */
const WINDOW_BUTTONS: Record<string, string> = {
  minimize: '<path d="M2.5 6.5h9"/>',
  maximize:
    '<rect x="2.5" y="2.5" width="9" height="9" rx="1.5"/>',
  close: '<path d="M3 3l7 7M10 3l-7 7"/>',
};

export function renderClient(opts: {
  theme: LoadedTheme;
  css: string;
  /** The desktop shell started this server, so it is driving the window. */
  desktop?: boolean;
}): string {
  const desktop = opts.desktop === true;
  const chrome = desktop
    ? `<div id="chrome">
  <span class="grip" data-tauri-drag-region></span>
${Object.entries(WINDOW_BUTTONS)
  .map(
    ([action, glyph]) =>
      `  <button data-window="${action}" aria-label="${action}" title="${action}">` +
      `<svg viewBox="0 0 13 13" aria-hidden="true">${glyph}</svg></button>`,
  )
  .join("\n")}
</div>`
    : `<div id="chrome"></div>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="${opts.theme.variant}">
<title>arness</title>
<style>
${opts.css}
${STYLES}
</style>
</head>
<body${desktop ? ' class="desktop"' : ""}>
<div id="shell">
${chrome}
  <aside id="rail">
    <div id="brand"><i class="mark"></i><span>arness</span></div>
    <nav id="nav">
      <button id="tab-chat" class="nav-item" aria-pressed="true">chat</button>
      <button id="tab-graph" class="nav-item" aria-pressed="false">graph</button>
      <button id="tab-sessions" class="nav-item" aria-pressed="false">sessions</button>
      <button id="tab-connect" class="nav-item" aria-pressed="false">connect</button>
    </nav>
    <div id="rail-foot"><span id="who"></span></div>
  </aside>
  <div id="work">
<main id="main">
  <section id="pane-chat">
    <h2>transcript</h2>
    <div class="scroll" id="transcript"></div>
  </section>
  <section id="pane-graph" hidden>
    <h2>token &amp; cache flow</h2>
    <div class="scroll"><svg id="graph" xmlns="http://www.w3.org/2000/svg"></svg></div>
    <div class="scroll" style="flex:0 0 auto;max-height:40%">
      <table id="graph-totals"></table>
    </div>
  </section>
  <section id="pane-sessions" hidden>
    <h2>sessions &amp; search</h2>
    <div class="scroll">
      <input id="search" type="search" placeholder="search every session…" autocomplete="off">
      <div id="hits"></div>
      <table id="sessions"></table>
    </div>
  </section>
  <section id="pane-connect" hidden>
    <h2>connect a provider</h2>
    <div class="scroll">
      <p id="connect-now"></p>
      <label for="connect-provider">provider</label>
      <select id="connect-provider"></select>
      <label for="connect-url">base URL (custom providers only)</label>
      <input id="connect-url" type="text" placeholder="https://host/v1" autocomplete="off">
      <label for="connect-key">API key</label>
      <input id="connect-key" type="password" placeholder="written to auth.json, mode 0600" autocomplete="off">
      <button id="connect-list">list models</button>
      <label for="connect-model">model</label>
      <select id="connect-model"></select>
      <button id="connect-go" disabled>activate</button>
      <p id="connect-msg" aria-live="polite"></p>
    </div>
  </section>
</main>
<footer>
  <div id="compose">
    <textarea id="input" rows="1" placeholder="ask arness… (enter to send)"></textarea>
    <button id="send" aria-label="send" title="send">&#8593;</button>
  </div>
  <div id="status">connecting…</div>
</footer>
  </div>
</div>
<script>
${CLIENT_JS}
</script>
</body>
</html>`;
}

/** The 12 tokens this front-end consumes, asserted here so a rename in
 *  `tui/theme.ts` breaks the build rather than the colours. */
export const CLIENT_TOKENS = TOKENS.map(kebab);

export { CLIENT_JS };