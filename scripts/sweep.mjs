#!/usr/bin/env node
/**
 * Feature sweep: every shipped surface, exercised through the real CLI.
 *
 * This complements the automated suites. Those assert behaviour in-process;
 * this one asserts that the *commands a person types* work, that the on-disk
 * artefacts appear where they should, and that nothing regressed between the
 * modules. It is a smoke test with a summary, not a substitute for the tests.
 *
 * Offline by construction: nothing here sends a request. `--dry-run` proves the
 * request path without taking it, and the loop's provider seam is stubbed where
 * a real turn is needed.
 *
 * Usage: node scripts/sweep.mjs [--keep]   (exit 0 all pass, 1 any fail)
 */

import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const keep = process.argv.includes("--keep");

let passed = 0;
let failed = 0;
const failures = [];

function check(name, ok, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`  ok    ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

/** Run the real CLI with an isolated state and config dir. */
function arness(args, stateDir, configDir, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, "src", "main.ts"), ...args], {
      cwd: ROOT,
      env: {
        ...process.env,
        ARNESS_STATE_DIR: stateDir,
        ARNESS_CONFIG_DIR: configDir,
        ...env,
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

const root = await mkdtemp(join(tmpdir(), "arness-sweep-"));
const state = join(root, "state");
const config = join(root, "config");
await mkdir(state, { recursive: true });
await mkdir(config, { recursive: true });

try {
  // ---------------------------------------------------------------- CLI shape
  section("CLI surface");
  {
    const h = await arness(["--help"], state, config);
    check("--help exits 0", h.code === 0);
    for (const token of ["gui", "reindex", "--figure", "arness gui"]) {
      check(`--help documents ${token}`, h.out.includes(token));
    }
    const v = await arness(["--version"], state, config);
    check("--version exits 0", v.code === 0);
    const bad = await arness(["--nonsense"], state, config);
    // A stack trace has file paths and `at ` frames. Node's own hint text happens
    // to contain the substring "at ", so match the shape of a trace instead.
    const looksLikeAStackTrace = /\n\s+at\s+\S+\s+\(/.test(bad.err) || /:\d+:\d+/.test(bad.err);
    check(
      "an unknown flag is a clean error, not a stack trace",
      bad.code === 2 && !looksLikeAStackTrace,
      `exit ${bad.code}`,
    );
    check("an unknown flag names the option", bad.err.includes("--nonsense"));
  }

  // ---------------------------------------------------------------- figures
  section("Figures");
  await mkdir(join(config, "figures"), { recursive: true });
  await writeFile(
    join(config, "figures", "reviewer.md"),
    "---\nname: reviewer\ndescription: reviews code\ntools: [read, grep]\nmodel: \n---\nAlways cite file:line.\n",
    "utf8",
  );
  {
    const withFigure = await arness(["--figure", "reviewer", "--dry-run", "-p", "hi"], state, config);
    const without = await arness(["--dry-run", "-p", "hi"], state, config);
    const num = (s) => Number(/est input\s+(\d+)/.exec(s)?.[1] ?? 0);
    check(
      "a figure's rules join the prompt",
      num(withFigure.out) > num(without.out),
      `${num(without.out)} -> ${num(withFigure.out)} est tokens`,
    );
    check("an unknown figure errors with the list of known ones",
      (await arness(["--figure", "nope", "--dry-run", "-p", "x"], state, config)).err.includes("reviewer"));
  }

  // ---------------------------------------------------------------- approvals
  section("Approvals");
  await writeFile(
    join(config, "arness.json"),
    JSON.stringify({
      approvals: { rules: [
        { tool: "read", decision: "allow" },
        { tool: "write", path: "/etc", decision: "deny" },
        { tool: "bash", decision: "bogus-verdict" },
      ] },
    }),
    "utf8",
  );
  {
    const { loadConfig } = await import(join(ROOT, "src/core/config.ts"));
    const { buildApprovalTable, renderTable, decide } = await import(join(ROOT, "src/core/approvals.ts"));
    const cfg = await loadConfig({ env: {}, cwd: root, dirs: { configDir: config, stateDir: state } });
    const t = buildApprovalTable(cfg.approvals.rules);
    const text = renderTable(t);
    check("rules load from the config file", text.includes("2 rule(s)"), text.split("\n")[0]);
    check("an unscoped allow applies", decide(t, { tool: "read", args: {} }).decision === "allow");
    check("a scoped deny applies", decide(t, { tool: "write", args: { path: "/etc/hosts" } }).decision === "deny");
    check("a bogus verdict is dropped, not allowed", decide(t, { tool: "bash", args: {} }).decision === "ask");
    check("an unmatched tool asks", decide(t, { tool: "ls", args: {} }).decision === "ask");
  }

  // ---------------------------------------------------------------- index
  section("Derived index");
  {
    const dry = await arness(["--dry-run", "-p", "seed the index"], state, config);
    check("--dry-run exits 0 and sends nothing", dry.code === 0 && dry.out.includes("no request sent"));
    const r = await arness(["reindex"], state, config);
    check("reindex exits 0", r.code === 0);
    check("reindex reports a schema version", /schema v\d+/.test(r.out), r.out.trim().split("\n").at(-1));
    const { openIndex } = await import(join(ROOT, "src/gui/index-store.ts"));
    const db = openIndex(state);
    const stats = db.stats();
    check("the index has the session's events", stats.sessions > 0 && stats.events > 0,
      `${stats.sessions} sessions, ${stats.events} events`);
    check("the index is current", db.isCurrent());
    // Disposability: delete it and rebuild, rows must match.
    db.close();
    await rm(join(state, "index.sqlite"), { force: true });
    await arness(["reindex"], state, config);
    const db2 = openIndex(state);
    check("reindexing after deletion reproduces the index", db2.stats().events === stats.events,
      `${stats.events} -> ${db2.stats().events} events`);
    db2.close();
  }

  // ---------------------------------------------------------------- cockpit
  section("Cockpit server");
  {
    const { loadConfig } = await import(join(ROOT, "src/core/config.ts"));
    const { startGui } = await import(join(ROOT, "src/gui/run.ts"));
    const cfg = await loadConfig({ env: {}, cwd: root, dirs: { configDir: config, stateDir: state } });
    const handle = await startGui({ cfg, noOpen: true, figure: "reviewer" });
    try {
      check("binds loopback", handle.url.startsWith("http://127.0.0.1:"), handle.url);
      check("the token rides the fragment", handle.openUrl.includes("#") && !handle.openUrl.includes("?"));
      const token = handle.openUrl.split("#")[1];
      // `url` ends in a slash; concatenating a path onto it would request
      // `//auth`, which matches no route. Strip it once, here.
      const base = handle.url.replace(/\/+$/, "");

      const anon = await fetch(`${base}/api/state`);
      check("an unauthenticated caller gets 404, not data", anon.status === 404);

      const auth = await fetch(`${base}/auth`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      check("the token exchanges for a cookie", auth.status === 204);
      const cookie = auth.headers.get("set-cookie") ?? "";
      check("the cookie is HttpOnly + SameSite=Strict", /HttpOnly/.test(cookie) && /SameSite=Strict/.test(cookie));

      const jar = `arness=${token}`;
      const stateRes = await fetch(`${base}/api/state`, { headers: { cookie: jar } });
      const st = await stateRes.json();
      check("state reports the figure", st.figure === "reviewer", `figure=${st.figure}`);

      const page = await (await fetch(`${base}/`, { headers: { cookie: jar } })).text();
      const tokens = [...page.matchAll(/--a-[a-z-]+:/g)].length;
      check("all 12 theme tokens are in the page", tokens === 12, `${tokens} custom properties`);

      const csp = (await fetch(`${base}/`, { headers: { cookie: jar } })).headers.get("content-security-policy") ?? "";
      check("the CSP forbids external loading", /default-src 'none'/.test(csp) && !/unsafe-eval/.test(csp));

      for (const [path, want] of [["/api/graph", 200], ["/api/sessions", 200], ["/api/status", 200], ["/api/search?q=x", 200], ["/api/memory", 200], ["/health", 200], ["/api/nope", 404]]) {
        const r = await fetch(`${base}${path}`, { headers: { cookie: jar } });
        check(`GET ${path} -> ${want}`, r.status === want, `got ${r.status}`);
      }
      const wrongMethod = await fetch(`${base}/api/turn`, { headers: { cookie: jar } });
      check("GET /api/turn -> 405", wrongMethod.status === 405, `got ${wrongMethod.status}`);
    } finally {
      await handle.close();
    }
  }

  // ---------------------------------------------------------------- client
  section("Client (the shipped string, executed)");
  {
    const { CLIENT_JS } = await import(join(ROOT, "src/gui/client-app.ts"));
    const code = CLIENT_JS.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    check("no eval", !/\beval\s*\(/.test(code));
    check("no Function constructor", !/new\s+Function/.test(code));
    check("no HTML injection", !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code));
    const urls = CLIENT_JS.match(/https?:\/\/[^"'\s)]+/g) ?? [];
    check("the only absolute URL is the SVG namespace",
      urls.every((u) => u === "http://www.w3.org/2000/svg"), urls.join(", ") || "(none)");
    const { STYLES } = await import(join(ROOT, "src/gui/client.ts"));
    check("no colour literals in the CSS", !/#[0-9a-fA-F]{3,8}\b/.test(STYLES) && !/rgba?\(/.test(STYLES));
    check("colour comes from the theme variables", /var\(--a-/.test(STYLES));
  }

  // ---------------------------------------------------------------- graph
  section("Graph");
  {
    const { buildGraph, layoutGraph } = await import(join(ROOT, "src/gui/graph.ts"));
    const call = (over) => ({ eventId: "1", seq: 1, branch: "main", scope: "step", model: "m", estInput: 0, input: 100, cachedRead: 50, missedTokens: 50, rereadTokens: 0, cacheMiss: 0, cacheReason: "", systemHash: "s", prefixHash: "", output: 1, reasoning: 0, cacheWrite: 0, rtkBefore: 0, rtkAfter: 0, rtkSavedTokens: 0, rtkFilters: "[]", ttftMs: null, tokPerSec: null, figure: null, ts: "", ...over });
    const g1 = buildGraph([call({})]);
    check("a graph is built from ledger rows", g1.nodes.length === 1);
    check("the layout is deterministic", JSON.stringify(layoutGraph(g1)) === JSON.stringify(layoutGraph(buildGraph([call({})]))));
    const empty = layoutGraph({ nodes: [], edges: [], totals: { calls: 0, input: 0, cachedRead: 0, missed: 0, reread: 0, rtkSavedTokens: 0, cacheMisses: 0, figureSwitches: 0 } });
    check("an empty graph still has extent", empty.nodes.length === 0 && empty.width > 0);
  }

  // ---------------------------------------------------------------- summary
  console.log(`\n${"-".repeat(52)}`);
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) console.log(`failed: ${failures.join(", ")}`);
  if (!keep) await rm(root, { recursive: true, force: true });
  else console.log(`kept: ${root}`);
  process.exit(failed > 0 ? 1 : 0);
} catch (err) {
  console.error("sweep crashed:", err);
  if (!keep) await rm(root, { recursive: true, force: true });
  process.exit(1);
}
