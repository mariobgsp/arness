#!/usr/bin/env node
/**
 * Desktop shell smoke: the built shell, launched for real.
 *
 * `sweep.mjs` drives the CLI. This drives the thing the CLI cannot prove --
 * that the shell binary runs, starts a cockpit, creates a window, and gets a
 * page to render inside it. The shell reports its own page-load on stderr and
 * this waits for it, which is the strongest check available without a human
 * looking at pixels: reaching that line means the window exists and finished
 * loading the cockpit.
 *
 * Honest about its limits. It proves the shell, the server behind it and every
 * route the window reaches. It does not prove what the window looks like; that
 * needs eyes. And it needs a display -- on Linux a native window requires a
 * compositor, so "scripted" means no human, not no display. With no display it
 * says so instead of failing obscurely.
 *
 * Usage: node scripts/desktop-smoke.mjs [--keep]   (exit 0 all pass, 1 any fail)
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const keep = process.argv.includes("--keep");

let passed = 0;
let failed = 0;
/** @type {string[]} */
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

/** Resolve a line out of a growing buffer, without polling in a tight loop. */
try {
  console.log("Desktop shell smoke");

  section("Artefact");
  const binary = ["release", "debug"]
    .map((profile) => join(ROOT, "src-tauri", "target", profile, "arness-desktop"))
    .find((p) => existsSync(p));
  check(
    "the shell binary was built",
    binary !== undefined,
    binary ? binary.replace(ROOT, ".") : "run: cargo build --manifest-path src-tauri/Cargo.toml",
  );
  if (binary === undefined) throw new Error("nothing to launch");

  section("Display");
  const display = process.env.WAYLAND_DISPLAY ?? process.env.DISPLAY;
  check("a display is reachable", display !== undefined, display ?? "no WAYLAND_DISPLAY or DISPLAY");
  if (display === undefined)
    throw new Error("a native window needs a compositor; run this from a desktop session");

  section("Launch");
  const child = spawn(binary, [], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  const seen = [];
  const collect = (stream) => {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      for (const line of chunk.split("\n")) {
        if (line.trim() === "") continue;
        seen.push(line);
        for (const listener of listeners) listener(line);
      }
    });
  };
  /** @type {Array<(line: string) => void>} */
  const listeners = [];
  const onLine = (fn) => listeners.push(fn);

  collect(child.stdout);
  collect(child.stderr);

  let exited = null;
  child.on("exit", (code, signal) => {
    exited = { code, signal };
  });

  const url = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 40000);
    onLine((line) => {
      const found = line.match(/arness desktop: cockpit (http:\/\/\S+)/);
      if (!found) return;
      clearTimeout(timer);
      resolve(found[1]);
    });
  });

  check(
    "the shell started a cockpit and learned its URL",
    url !== null,
    url ?? "no cockpit line within 40s",
  );
  if (url === null) throw new Error("no cockpit to probe");

  check("it is bound to loopback", /^http:\/\/127\.0\.0\.1:\d+\//.test(url), url);

  // The token rides the fragment, which the server never sees. The shell
  // hands the whole URL over, so this reads it the same way a browser does.
  const token = url.split("#")[1] ?? "";
  check("the token rides the fragment", token.length > 0, `${token.length} chars`);

  section("Window");
  const loaded = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 30000);
    onLine((line) => {
      if (line !== "arness desktop: page loaded") return;
      clearTimeout(timer);
      resolve(true);
    });
  });
  check(
    "the window was created and the page finished loading",
    loaded,
    loaded ? "page-load event received" : "no page-load event within 30s",
  );

  section("Routes");
  const base = url.split("#")[0].replace(/\/$/, "");
  const auth = await fetch(`${base}/auth`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  check("the token exchanges for a cookie", auth.status === 204, `got ${auth.status}`);
  const cookie = (auth.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const jar = { cookie };

  const page = await fetch(`${base}/`, { headers: jar });
  const html = await page.text();
  check("the window's page is served", page.status === 200, `got ${page.status}`);
  const tokens = [...html.matchAll(/--a-[a-z-]+:/g)].length;
  check("all 12 theme tokens reached the page", tokens === 12, `${tokens} custom properties`);

  const csp = page.headers.get("content-security-policy") ?? "";
  check(
    "the CSP still forbids external loading",
    /default-src 'none'/.test(csp) && !/unsafe-eval/.test(csp),
  );

  check("the page knows it is in a window", /<body class="desktop">/.test(html));
  for (const button of ["minimize", "maximize", "close"]) {
    // The element, not the bare attribute: the stylesheet names data-window
    // too, and a substring check would pass on a page with no buttons at all.
    check(
      `the title strip has a ${button} button`,
      html.includes(`<button data-window="${button}"`),
    );
  }

  for (const path of ["/health", "/api/sessions", "/api/graph", "/api/search?q=x"]) {
    const res = await fetch(`${base}${path}`, { headers: jar });
    check(`GET ${path} -> 200`, res.status === 200, `got ${res.status}`);
  }

  const anonymous = await fetch(`${base}/api/state`);
  check("an unauthenticated caller still gets 404", anonymous.status === 404, `got ${anonymous.status}`);

  section("Shutdown");
  child.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 500));
  check(
    "the shell exits when told to",
    exited !== null,
    exited ? `code ${exited.code}` : "still running 500ms after SIGTERM",
  );

  const stray = await fetch(`${base}/health`).then(() => true, () => false);
  check("the cockpit it started went with it", stray === false);

  if (keep) console.log(`\nkept ${seen.length} lines of shell output`);
} catch (err) {
  failed += 1;
  failures.push("smoke crashed");
  console.error("smoke crashed:", err);
} finally {
  console.log(`\n${"-".repeat(52)}`);
  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) console.log(`failed: ${failures.join(", ")}`);
  process.exit(failed > 0 ? 1 : 0);
}