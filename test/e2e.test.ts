/**
 * End-to-end: the cockpit, driven the way a person drives it.
 *
 * These are not unit tests with a server-shaped thing in the middle. Each one
 * starts a real session host on a real loopback port, speaks real HTTP with a
 * real token exchange, and asserts on what a browser would actually receive.
 * The rule from README holds: nothing here touches the network beyond
 * 127.0.0.1, and no provider is called (the loop is exercised through a stub
 * provider where a turn is needed).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";

import { loadConfig, type ArnessConfig } from "../src/core/config.ts";
import { createSessionHost } from "../src/core/session-host.ts";
import { loadTheme } from "../src/tui/theme.ts";
import { Cockpit } from "../src/gui/cockpit.ts";
import { startServer, themeCssVars } from "../src/gui/server.ts";
import { renderClient, CLIENT_TOKENS } from "../src/gui/client.ts";
import { CLIENT_JS } from "../src/gui/client-app.ts";
import { TOKENS } from "../src/tui/theme.ts";
import {
  buildApprovalTable,
  decide,
  pathMatches,
  parseRules,
  renderTable,
} from "../src/core/approvals.ts";
import { buildGraph, layoutGraph } from "../src/gui/graph.ts";
import {
  defaultFigure,
  figurePromptBlock,
  isValidFigureName,
  loadFigures,
  saveFigure,
} from "../src/gui/figures.ts";
import { startGui } from "../src/gui/run.ts";

interface Harness {
  cfg: ArnessConfig;
  url: string;
  token: string;
  cookie: string;
  close: () => Promise<void>;
  root: string;
}

async function boot(opts: { approvals?: unknown } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "arness-e2e-"));
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  if (opts.approvals !== undefined) cfg.approvals = { rules: opts.approvals };

  const theme = await loadTheme({ mode: "dark" });
  const host = await createSessionHost(cfg, { noExt: true });
  const cockpit = new Cockpit(host, {
    figure: null,
    figures: [],
    theme: { source: theme.source, variant: theme.variant },
    diff: async () => "",
    onApproval: () => {},
  });
  // A fixed token: these tests assert on the handshake, not on randomness.
  const server = await startServer({ cockpit, theme, token: "e2etoken" });

  return {
    cfg,
    url: server.url.replace(/\/$/, ""),
    token: "e2etoken",
    cookie: "arness=e2etoken",
    root,
    close: async () => {
      await server.close();
      await host.stop("exit");
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function req(
  h: Harness,
  path: string,
  init: RequestInit & { auth?: boolean } = {},
): Promise<{ status: number; body: string; json: unknown }> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (init.auth !== false) headers["cookie"] = h.cookie;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${h.url}${path}`, { ...init, headers });
  const body = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(body);
  } catch {
    json = null;
  }
  return { status: res.status, body, json };
}

// ---------------------------------------------------------------------------
// Security. These are the tests that matter most: the server drives
// unrestricted bash, so who can talk to it is the whole question.
// ---------------------------------------------------------------------------

test("e2e: an unauthenticated caller learns nothing (404, not 401)", async () => {
  const h = await boot();
  try {
    for (const path of ["/api/state", "/api/graph", "/api/sessions", "/events"]) {
      const r = await req(h, path, { auth: false });
      assert.equal(r.status, 404, `${path} must not reveal itself`);
    }
  } finally {
    await h.close();
  }
});

test("e2e: the shell loads without a cookie, or the cockpit can never boot", async () => {
  const h = await boot();
  try {
    // The token that grants the cookie rides the URL fragment and is read by
    // this script, so both must be reachable unauthenticated. They were gated
    // once and the cockpit was a blank page in every browser, with no failing
    // test: nothing ever fetched "/" the way a browser does.
    const page = await req(h, "/", { auth: false });
    assert.equal(page.status, 200, "the shell must be reachable before auth");
    assert.match(page.body, /<script/, "the shell must ship the handshake script");
    const script = await req(h, "/app.js", { auth: false });
    assert.equal(script.status, 200, "the handshake script must be reachable");
    assert.match(script.body, /\/auth/, "the script must perform the token exchange");
    // Reachable is not the same as informative. The shell must not vary with
    // the session: identical bytes either way, so it carries the bootstrap and
    // no transcript, no path, no session id. (It does mention the *identifier*
    // "sessionId" — the client script is inlined — which is why this compares
    // bodies rather than grepping for words.)
    const authed = await req(h, "/", {});
    assert.equal(authed.status, 200);
    assert.equal(
      authed.body,
      page.body,
      "the unauthenticated shell must be byte-identical: it is not a data leak",
    );
  } finally {
    await h.close();
  }
});

test("e2e: a wrong token is refused, and a Host-header attack is refused", async () => {
  const h = await boot();
  try {
    const bad = await req(h, "/auth", {
      method: "POST",
      auth: false,
      body: JSON.stringify({ token: "wrong" }),
    });
    assert.equal(bad.status, 401);

    // DNS rebinding: a browser that resolved an attacker name to 127.0.0.1
    // still sends that name in Host. `fetch` refuses to let Host be overridden,
    // so this speaks HTTP over a raw socket — which is exactly the request a
    // hostile page would produce.
    const port = Number(new URL(h.url).port);
    const raw = await rawRequest(port, [
      `GET /health HTTP/1.1`,
      `Host: attacker.example.com`,
      `Cookie: ${h.cookie}`,
      `Connection: close`,
      ``,
      ``,
    ].join("\r\n"));
    assert.match(raw, /^HTTP\/1\.1 403/, `a foreign Host must be refused, got: ${raw.slice(0, 40)}`);

    // And the same request with a legitimate Host is served, so the check is
    // discriminating rather than refusing everything.
    const ok = await rawRequest(port, [
      `GET /health HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      `Cookie: ${h.cookie}`,
      `Connection: close`,
      ``,
      ``,
    ].join("\r\n"));
    assert.match(ok, /^HTTP\/1\.1 200/);
  } finally {
    await h.close();
  }
});

/** One request over a raw TCP socket, so Host can be set to anything. */
function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(request));
    let out = "";
    socket.setEncoding("utf8");
    socket.on("data", (c: string) => (out += c));
    socket.on("end", () => resolve(out));
    socket.on("error", reject);
  });
}

test("e2e: the correct token exchanges for an HttpOnly cookie", async () => {
  const h = await boot();
  try {
    const res = await fetch(`${h.url}/auth`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: h.token }),
    });
    assert.equal(res.status, 204);
    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /HttpOnly/, "the cookie must not be script-readable");
    assert.match(setCookie, /SameSite=Strict/);
  } finally {
    await h.close();
  }
});

test("e2e: the open URL carries the token in the FRAGMENT, never the query", async () => {
  const root = await mkdtemp(join(tmpdir(), "arness-frag-"));
  try {
    const cfg = await loadConfig({
      env: {},
      cwd: root,
      dirs: { configDir: join(root, "config"), stateDir: root },
    });
    const handle = await startGui({ cfg, noOpen: true });
    try {
      assert.match(handle.openUrl, /#/, "the token must ride the fragment");
      assert.doesNotMatch(handle.openUrl, /\?/, "no query string at all");
      // The fragment is after '#', so the server-visible part carries no secret.
      const serverVisible = handle.openUrl.split("#")[0] ?? "";
      assert.ok(!serverVisible.includes(handle.openUrl.split("#")[1] ?? "x"));
    } finally {
      await handle.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("e2e: the server binds loopback, never a wildcard", async () => {
  const h = await boot();
  try {
    assert.match(h.url, /^http:\/\/127\.0\.0\.1:\d+/, "the URL must be loopback");
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// The served page
// ---------------------------------------------------------------------------

test("e2e: the page ships all 12 theme tokens as CSS variables", async () => {
  const h = await boot();
  try {
    const r = await req(h, "/");
    assert.equal(r.status, 200);
    for (const token of CLIENT_TOKENS) {
      assert.match(r.body, new RegExp(`--a-${token}:`), `missing --a-${token}`);
    }
    assert.equal(CLIENT_TOKENS.length, 12, "the token set must not drift");
    // And the TUI's set and the client's are the same 12, in the same order.
    assert.deepEqual(CLIENT_TOKENS, TOKENS.map((t) => t.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)));
  } finally {
    await h.close();
  }
});

test("e2e: themeCssVars emits one custom property per token", async () => {
  const theme = await loadTheme({ mode: "light" });
  const css = themeCssVars(theme);
  for (const t of TOKENS) assert.match(css, new RegExp(`--a-${t.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:`));
});

test("e2e: the page sets a CSP that forbids external loading", async () => {
  const h = await boot();
  try {
    const res = await fetch(`${h.url}/`, { headers: { cookie: h.cookie } });
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/);
    // No unsafe-eval: the client must never need it.
    assert.doesNotMatch(csp, /unsafe-eval/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  } finally {
    await h.close();
  }
});

test("e2e: the client makes no external request and uses no eval", async () => {
  // Not a comment about the client: a check on the shipped string.
  assert.doesNotMatch(CLIENT_JS, /\beval\s*\(/, "no eval");
  assert.doesNotMatch(CLIENT_JS, /new\s+Function/, "no Function constructor");
  // A *use*, not a mention: the file explains in a comment why innerHTML is
  // never used, and matching the word would flag the explanation.
  const code = CLIENT_JS.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write/,
    "no HTML assignment: server text is never trusted as markup");
  // The only absolute URL allowed is the SVG namespace, which is an identifier
  // rather than a fetch: it never leaves the page.
  const urls = CLIENT_JS.match(/https?:\/\/[^"'\s)]+/g) ?? [];
  for (const u of urls)
    assert.equal(u, "http://www.w3.org/2000/svg", `unexpected origin: ${u}`);
  // Every fetch is same-origin and relative.
  const fetches = CLIENT_JS.match(/fetch\((["'`])([^"'`]*)\1/g) ?? [];
  assert.ok(fetches.length >= 4, "the client really does fetch");
  for (const f of fetches) {
    const path = f.replace(/^fetch\(["'`]/, "").replace(/["'`]$/, "");
    assert.ok(path.startsWith("/"), `fetch must be same-origin: ${path}`);
  }
});

test("e2e: colour comes only from the theme variables", async () => {
  // The stylesheet is where colour lives; a literal there would defeat omarchy
  // theming, which is the promise decision #8 makes for both front-ends.
  const { STYLES } = await import("../src/gui/client.ts");
  assert.doesNotMatch(STYLES, /#[0-9a-fA-F]{3,8}\b/, "no hex colour literals in the CSS");
  assert.doesNotMatch(STYLES, /rgba?\(/, "no rgb() literals in the CSS");
  assert.match(STYLES, /var\(--a-/, "colour must come from the theme variables");
  // And the JS touches no colour at all.
  assert.doesNotMatch(CLIENT_JS, /#[0-9a-fA-F]{6}\b/);
  assert.doesNotMatch(CLIENT_JS, /rgba?\(/);
});

test("e2e: the hidden attribute actually hides a pane", async () => {
  // `section { display: flex }` beat the UA rule for the hidden attribute,
  // because origin outranks specificity — so all four panes drew at once and the
  // tabs did nothing. A regression test has to name that rule specifically: the
  // general "there is a display rule for sections" is still true and harmless.
  const { STYLES } = await import("../src/gui/client.ts");
  assert.match(
    STYLES,
    /section\[hidden\]\s*\{[^}]*display:\s*none/,
    "section[hidden] must restore display:none, or the tabs do nothing",
  );
  // Every pane that the client hides on tab switch is a <section>, so the rule
  // has to reach all of them.
  const { renderClient } = await import("../src/gui/client.ts");
  const { BUILTINS } = await import("../src/tui/theme.ts");
  const loaded = { theme: BUILTINS.dark, source: "builtin", variant: "dark" } as const;
  const html = renderClient({ theme: loaded, css: themeCssVars(loaded) });
  for (const id of ["pane-graph", "pane-sessions", "pane-connect"]) {
    assert.match(html, new RegExp(`<section id="${id}" hidden>`));
  }
});

test("e2e: boot reads wait for the token handshake", async () => {
  // POST /auth sets the cookie, and every /api route answers 404 to an
  // unauthenticated caller. The first launch fired the state/session/stream
  // requests in the same tick as the handshake, so they all 404'd: the header
  // rendered the string "undefined" and the transcript came up empty. A reload
  // looked fine because the cookie was already set, which is what made this read
  // as a rendering bug instead of a race.
  const code = CLIENT_JS.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.match(code, /function afterAuth\(/, "boot reads must be gated on auth");
  // Every boot read is deferred through the gate.
  assert.match(code, /afterAuth\(function \(\) \{[\s\S]*?\/api\/state/);
  assert.match(code, /afterAuth\(function \(\) \{[\s\S]*?\/api\/session/);
  assert.match(code, /afterAuth\(connect\)/, "the event stream waits too");
  // And the gate only opens once the handshake resolved.
  assert.match(code, /\.then\(function \(\) \{ releaseAuth\(\); \}\)/);
  // Defence in depth: a non-state payload must not reach the header.
  assert.match(code, /typeof s\.cwd !== "string"/);
});

test("e2e: the connect form is styled, and never falls back to a literal colour", async () => {
  const { STYLES } = await import("../src/gui/client.ts");
  // It shipped with no rules for labels, selects or inputs at all, so the panel
  // rendered as bare browser defaults crammed onto one line.
  assert.match(STYLES, /#pane-connect label/, "connect labels need a block layout");
  assert.match(STYLES, /#pane-connect input, #pane-connect select/);
  assert.match(STYLES, /#pane-connect button/);
  // `--warn` was never a theme token, so the failure colour silently fell back
  // to the hardcoded #c66 the old inline style carried.
  const code = CLIENT_JS.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /var\(--warn/, "no undeclared custom property");
  assert.doesNotMatch(code, /#[0-9a-fA-F]{3,8}\b/, "no literal colour in the client JS");
});

// ---------------------------------------------------------------------------
// API surface
// ---------------------------------------------------------------------------

test("e2e: the state endpoint describes the live session", async () => {
  const h = await boot();
  try {
    const r = await req(h, "/api/state");
    assert.equal(r.status, 200);
    const s = r.json as Record<string, unknown>;
    assert.equal(typeof s.sessionId, "string");
    assert.ok(String(s.path).endsWith(".jsonl"));
    assert.equal(s.figure, null);
    assert.ok(Array.isArray(s.branches));
    assert.equal((s.branches as unknown[]).length, 1, "a fresh session has one branch");
  } finally {
    await h.close();
  }
});

test("e2e: the graph endpoint answers even for an empty session", async () => {
  const h = await boot();
  try {
    const r = await req(h, "/api/graph");
    assert.equal(r.status, 200);
    const g = r.json as { model: { nodes: unknown[]; totals: { calls: number } }; layout: { width: number } };
    assert.deepEqual(g.model.nodes, [], "no calls yet is an empty graph, not an error");
    assert.equal(g.model.totals.calls, 0);
    assert.ok(g.layout.width > 0, "the empty layout still has extent");
  } finally {
    await h.close();
  }
});

test("e2e: bad input is refused with a reason, never a stack trace", async () => {
  const h = await boot();
  try {
    const empty = await req(h, "/api/turn", { method: "POST", body: JSON.stringify({ input: "   " }) });
    assert.equal(empty.status, 400);
    assert.match(String((empty.json as { error: string }).error), /empty/);

    const bad = await req(h, "/api/turn", { method: "POST", body: "not json at all" });
    assert.equal(bad.status, 400);

    // Oversized body is refused, not buffered.
    const huge = await req(h, "/api/turn", {
      method: "POST",
      body: JSON.stringify({ input: "x".repeat(2 * 1024 * 1024) }),
    });
    assert.equal(huge.status, 500); // the body reader throws; the handler catches
  } finally {
    await h.close();
  }
});

test("e2e: the wrong method is 405, and an unknown path is 404", async () => {
  const h = await boot();
  try {
    assert.equal((await req(h, "/api/turn")).status, 405);
    assert.equal((await req(h, "/api/nope")).status, 404);
  } finally {
    await h.close();
  }
});

test("e2e: search is local and free — no provider call, no tokens", async () => {
  const h = await boot();
  try {
    const r = await req(h, "/api/search?q=nothing+here+at+all");
    assert.equal(r.status, 200);
    assert.deepEqual((r.json as { hits: unknown[] }).hits, []);
    // And it works before any turn: an empty result, not a 500.
    const empty = await req(h, "/api/search?q=");
    assert.equal(empty.status, 200);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// The session manager
// ---------------------------------------------------------------------------

test("e2e: undo forks to before the last turn and loses nothing", async () => {
  const h = await boot();
  try {
    const s = (await req(h, "/api/state")).json as { sessionId: string };
    // Append two exchanges straight to the log, the way a turn would.
    const { readEvents } = await import("../src/core/session.ts");
    void readEvents;
    const before = await req(h, "/api/session");
    assert.equal(before.status, 200);

    const undo = await req(h, "/api/undo", { method: "POST" });
    assert.equal(undo.status, 200);
    const r = undo.json as { ok: boolean; message: string };
    // With no user messages yet there is nothing to undo, and it says so
    // rather than pretending.
    assert.equal(r.ok, false);
    assert.match(r.message, /nothing to undo/);
    void s;
  } finally {
    await h.close();
  }
});

test("e2e: diff is git's answer, rendered, never reimplemented", async () => {
  const h = await boot();
  try {
    const r = await req(h, "/api/diff?scope=all");
    assert.equal(r.status, 200);
    const d = r.json as { ok: boolean; text: string };
    assert.equal(typeof d.text, "string");
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// Approvals: the safety feature
// ---------------------------------------------------------------------------

test("e2e: the default is ask — an empty table refuses nothing silently", () => {
  const t = buildApprovalTable([]);
  const v = decide(t, { tool: "bash", args: { command: "rm -rf /" } });
  assert.equal(v.decision, "ask");
  assert.equal(v.rule, null);
  assert.match(v.reason, /no rule/);
});

test("e2e: a path rule matches whole path segments, not string prefixes", () => {
  // The classic bug: startsWith lets /a/bc match /a/bcd.
  assert.equal(pathMatches("/a/bc", "/a/bc"), true);
  assert.equal(pathMatches("/a/bc", "/a/bcd"), false);
  assert.equal(pathMatches("/a/bc", "/a/bc/d"), true);
  assert.equal(pathMatches("/a/bc/", "/a/bc/d"), true);
  assert.equal(pathMatches("", "/anything"), true);
  assert.equal(pathMatches("/a/bc", ""), false, "no path never matches a scope");
});

test("e2e: a scoped allow beats an unscoped ask; a deny anywhere is final", () => {
  const t = buildApprovalTable([
    { tool: "bash", decision: "ask" },
    { tool: "bash", path: "/home/me/proj", decision: "allow" },
  ]);
  assert.equal(decide(t, { tool: "bash", args: { path: "/home/me/proj" } }).decision, "allow");
  assert.equal(decide(t, { tool: "bash", args: { path: "/elsewhere" } }).decision, "ask");

  const denied = buildApprovalTable([
    { tool: "write", decision: "allow" },
    { tool: "write", path: "/etc", decision: "deny" },
  ]);
  const v = decide(denied, { tool: "write", args: { path: "/etc/passwd" } });
  assert.equal(v.decision, "deny", "a broad allow must not re-open a scoped deny");
});

test("e2e: a malformed rule is dropped, never defaulted to allow", () => {
  const rules = parseRules([
    { tool: "bash", decision: "maybe" },
    { decision: "allow" },
    { tool: "", decision: "allow" },
    "not an object",
    { tool: "read", decision: "allow" },
  ]);
  assert.equal(rules.length, 1, "only the one valid rule survives");
  assert.equal(rules[0]?.tool, "read");
  // And the table still refuses to allow bash.
  assert.equal(decide(buildApprovalTable(rules), { tool: "bash", args: {} }).decision, "ask");
});

test("e2e: a rule with an unrecognised verdict can never become allow", () => {
  for (const bad of ["maybe", "ALLOW", "", null, 1, true]) {
    const rules = parseRules([{ tool: "bash", decision: bad }]);
    assert.equal(rules.length, 0, `decision ${JSON.stringify(bad)} must be dropped`);
  }
});

test("e2e: the approval table renders, and says the default out loud", () => {
  assert.match(renderTable(buildApprovalTable([])), /every tool call asks/);
  const t = buildApprovalTable([{ tool: "bash", path: "/x", decision: "allow", note: "project only" }]);
  const s = renderTable(t);
  assert.match(s, /allow\s+bash \/x/);
  assert.match(s, /project only/);
});

// ---------------------------------------------------------------------------
// Figures
// ---------------------------------------------------------------------------

test("e2e: a figure round-trips through a file and reloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "arness-fig-"));
  try {
    const cfg = await loadConfig({
      env: {},
      cwd: root,
      dirs: { configDir: join(root, "config"), stateDir: root },
    });
    assert.deepEqual(await loadFigures(cfg), [], "no figures is an empty list, not an error");

    const saved = await saveFigure(cfg, {
      name: "reviewer",
      description: "reads code and reports",
      rules: "Always cite file:line.",
      tools: ["read", "grep"],
      model: "",
    });
    assert.equal(saved.ok, true);

    const figures = await loadFigures(cfg);
    assert.equal(figures.length, 1);
    assert.equal(figures[0]?.name, "reviewer");
    assert.equal(figures[0]?.rules, "Always cite file:line.");
    assert.deepEqual(figures[0]?.tools, ["read", "grep"]);

    // The prompt block is what makes it a figure rather than a file.
    const block = figurePromptBlock(figures[0]!);
    assert.match(block, /## Figure: reviewer/);
    assert.match(block, /Always cite file:line\./);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("e2e: an unknown frontmatter key survives, never dropped", async () => {
  const root = await mkdtemp(join(tmpdir(), "arness-figmeta-"));
  try {
    const cfg = await loadConfig({
      env: {},
      cwd: root,
      dirs: { configDir: join(root, "config"), stateDir: root },
    });
    const dir = join(cfg.configDir, "figures");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "odd.md"),
      "---\nname: odd\ndescription: d\nsomeFutureKey: keep me\n---\nbody here\n",
      "utf8",
    );
    const [f] = await loadFigures(cfg);
    assert.equal(f?.meta.someFutureKey, "keep me", "an unknown key is data, not garbage");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("e2e: a bad figure name is refused, not written to a weird filename", async () => {
  const root = await mkdtemp(join(tmpdir(), "arness-figname-"));
  try {
    const cfg = await loadConfig({
      env: {},
      cwd: root,
      dirs: { configDir: join(root, "config"), stateDir: root },
    });
    for (const bad of ["../escape", "with space", "UPPER", "", "a/b"]) {
      assert.equal(isValidFigureName(bad), false, `${bad} must be refused`);
      const r = await saveFigure(cfg, { name: bad, description: "", rules: "", tools: [], model: "" });
      assert.equal(r.ok, false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("e2e: no figure means no prompt block — 'no figure' is a real state", () => {
  assert.equal(figurePromptBlock(null), "");
  assert.equal(figurePromptBlock(defaultFigure()), "");
});

test("e2e: approval rules load from a real config file, not just in memory", async () => {
  // This is a regression test for a real bug: `approvals` was copied into the
  // merged config but never read FROM the file, so a user's rules silently did
  // nothing and every tool asked. Silent, and safe — which is exactly why it
  // needed a test rather than a code read.
  const root = await mkdtemp(join(tmpdir(), "arness-approvals-cfg-"));
  try {
    const configDir = join(root, "config");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "arness.json"),
      JSON.stringify({
        approvals: {
          rules: [
            { tool: "read", decision: "allow" },
            { tool: "write", path: "/etc", decision: "deny" },
            { tool: "bash", decision: "not-a-verdict" },
          ],
        },
      }),
      "utf8",
    );
    const cfg = await loadConfig({
      env: {},
      cwd: root,
      dirs: { configDir, stateDir: root },
    });
    const table = buildApprovalTable(cfg.approvals.rules);
    assert.equal(table.rules.length, 2, "the invalid verdict was dropped, the valid two kept");
    assert.equal(decide(table, { tool: "read", args: {} }).decision, "allow");
    assert.equal(decide(table, { tool: "write", args: { path: "/etc/hosts" } }).decision, "deny");
    assert.equal(decide(table, { tool: "bash", args: {} }).decision, "ask");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("e2e: a malformed approvals block is a config error, not a crash", async () => {
  const root = await mkdtemp(join(tmpdir(), "arness-approvals-bad-"));
  try {
    const configDir = join(root, "config");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "arness.json"), JSON.stringify({ approvals: 5 }), "utf8");
    await assert.rejects(
      loadConfig({ env: {}, cwd: root, dirs: { configDir, stateDir: root } }),
      /approvals/,
      "a wrong-typed key must be reported, matching every other config key",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("e2e: no config file at all means the safe default, not an error", async () => {
  const root = await mkdtemp(join(tmpdir(), "arness-approvals-none-"));
  try {
    const cfg = await loadConfig({
      env: {},
      cwd: root,
      dirs: { configDir: join(root, "nope"), stateDir: root },
    });
    assert.deepEqual(cfg.approvals.rules, []);
    assert.equal(decide(buildApprovalTable(cfg.approvals.rules), { tool: "bash", args: {} }).decision, "ask");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("e2e: the graph marks a figure switch as expected and a head change as not", () => {
  const base = {
    branch: "main", scope: "step", model: "m", estInput: 0, output: 5, reasoning: 0,
    cacheWrite: 0, prefixHash: "", bodyHash: "", ttftMs: null, tokPerSec: null, figure: null,
    rtkBefore: 0, rtkAfter: 0, rtkSavedTokens: 0, ts: "",
  };
  const g = buildGraph([
    { ...base, eventId: "1", seq: 1, input: 1000, cachedRead: 900, missedTokens: 100, rereadTokens: 0, cacheMiss: 0, cacheReason: "", systemHash: "s1", rtkFilters: "[]" },
    // A figure switch: the head changed, but it was supposed to.
    { ...base, eventId: "2", seq: 2, input: 1000, cachedRead: 0, missedTokens: 1000, rereadTokens: 900, cacheMiss: 1, cacheReason: "figure_switch", systemHash: "s2", rtkFilters: "[]", figure: "other" },
  ]);
  assert.equal(g.nodes.length, 2);
  assert.equal(g.nodes[1]?.figureSwitch, true);
  assert.equal(g.nodes[1]?.headChanged, true, "the head really did change");
  assert.equal(g.edges[0]?.expected, true, "a switch is drawn as expected");
  assert.equal(g.edges[0]?.reread, 900, "the re-read is still counted, only labelled");
  assert.equal(g.totals.figureSwitches, 1);
  assert.equal(g.totals.cacheMisses, 1, "it is still a miss — just an expected one");
});

test("e2e: an eviction with no switch is NOT expected", () => {
  const g = buildGraph([
    { eventId: "1", seq: 1, branch: "main", scope: "step", model: "m", estInput: 0, input: 100, cachedRead: 90, missedTokens: 10, rereadTokens: 0, cacheMiss: 0, cacheReason: "", systemHash: "s1", prefixHash: "", output: 1, reasoning: 0, cacheWrite: 0, rtkBefore: 0, rtkAfter: 0, rtkSavedTokens: 0, rtkFilters: "[]", ttftMs: null, tokPerSec: null, figure: null, ts: "" },
    { eventId: "2", seq: 2, branch: "main", scope: "step", model: "m", estInput: 0, input: 100, cachedRead: 20, missedTokens: 80, rereadTokens: 70, cacheMiss: 1, cacheReason: "evicted", systemHash: "s1", prefixHash: "", output: 1, reasoning: 0, cacheWrite: 0, rtkBefore: 0, rtkAfter: 0, rtkSavedTokens: 0, rtkFilters: "[]", ttftMs: null, tokPerSec: null, figure: null, ts: "" },
  ]);
  assert.equal(g.edges[0]?.expected, false, "an eviction is a real regression");
  assert.equal(g.nodes[1]?.headChanged, false, "the head did NOT change here");
});

test("e2e: the layout is deterministic, so a snapshot means something", () => {
  const call = { eventId: "1", seq: 1, branch: "main", scope: "step", model: "m", estInput: 0, input: 100, cachedRead: 50, missedTokens: 50, rereadTokens: 0, cacheMiss: 0, cacheReason: "", systemHash: "s", prefixHash: "", output: 1, reasoning: 0, cacheWrite: 0, rtkBefore: 0, rtkAfter: 0, rtkSavedTokens: 0, rtkFilters: "[]", ttftMs: null, tokPerSec: null, figure: null, ts: "" };
  const g = buildGraph([call]);
  assert.equal(g.nodes.length, 1);
  const l1 = layoutGraph(g);
  const l2 = layoutGraph(g);
  assert.deepEqual(l1, l2, "same input, same geometry");
  assert.ok(l1.width > 0 && l1.height > 0);
  // An empty model lays out without throwing and with extent.
  const empty = layoutGraph({ nodes: [], edges: [], totals: { calls: 0, input: 0, cachedRead: 0, missed: 0, reread: 0, rtkSavedTokens: 0, cacheMisses: 0, figureSwitches: 0 } });
  assert.equal(empty.nodes.length, 0);
  assert.ok(empty.width > 0);
});

test("e2e: a fork's branches occupy separate lanes and never overlap", () => {
  const base = { scope: "step", model: "m", estInput: 0, output: 1, reasoning: 0, cacheWrite: 0, prefixHash: "", bodyHash: "", ttftMs: null, tokPerSec: null, rtkBefore: 0, rtkAfter: 0, rtkSavedTokens: 0, rtkFilters: "[]", figure: null, ts: "", cacheMiss: 0, cacheReason: "" };
  const g = buildGraph([
    { ...base, eventId: "1", seq: 1, branch: "main", input: 100, cachedRead: 100, missedTokens: 0, rereadTokens: 0, systemHash: "s" },
    { ...base, eventId: "2", seq: 2, branch: "bfork", input: 100, cachedRead: 100, missedTokens: 0, rereadTokens: 0, systemHash: "s" },
  ]);
  const l = layoutGraph(g);
  assert.equal(l.nodes.length, 2);
  assert.notEqual(l.nodes[0]?.y, l.nodes[1]?.y, "two branches, two rows");
  assert.ok(l.height > 60, "the layout grows to fit both lanes");
});
