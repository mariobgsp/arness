import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashTool } from "../src/tools/bash.ts";
import { editTool, readTool, writeTool } from "../src/tools/fs.ts";
import {
  checkParams,
  ToolRegistry,
  validateToolName,
  type Tool,
  type ToolContext,
} from "../src/tools/registry.ts";
import { findTool, grepTool, lsTool } from "../src/tools/search.ts";

async function scratch(): Promise<ToolContext> {
  const cwd = await mkdtemp(join(tmpdir(), "arness-tools-"));
  await writeFile(join(cwd, "notes.txt"), "alpha\nbeta\ngamma\nbeta\n");
  await writeFile(join(cwd, "code.ts"), "export const needle = 41 + 1;\n");
  return { cwd };
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** Alive *and* not a zombie: a killed process the init below has not reaped yet
 *  is dead, and `kill(pid, 0)` alone cannot tell the difference. */
async function alive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  if (stat === "") return true;
  const close = stat.lastIndexOf(")");
  return stat.slice(close + 2, close + 3) !== "Z";
}

async function waitForFile(file: string): Promise<string> {
  for (let i = 0; i < 400; i += 1) {
    const text = await readFile(file, "utf8").catch(() => "");
    if (text.trim() !== "") return text.trim();
    await delay(25);
  }
  throw new Error(`file never appeared: ${file}`);
}

test("read: line numbers, offsets, and a clean failure on a missing file", async () => {
  const ctx = await scratch();
  const read = readTool();
  const all = await read.run({ path: "notes.txt" }, ctx);
  assert.equal(all.ok, true);
  assert.match(all.output, /^1\| alpha/);
  assert.equal(all.meta?.truncated, false);

  const slice = await read.run({ path: "notes.txt", offset: 2, limit: 2 }, ctx);
  assert.match(slice.output, /^2\| beta/);
  assert.match(slice.output, /3\| gamma/);
  assert.equal(slice.output.includes("alpha"), false);

  const missing = await read.run({ path: "nope.txt" }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.output, /read failed:/);
});

test("edit: $&, $', $`, $1 and $$ land byte-literally on both paths", async () => {
  const ctx = await scratch();
  const edit = editTool();
  const replacements = ["$&", "$'", "$`", "$1", "$$", "$'a\\nb'", "$&$`$1"];
  for (const replacement of replacements) {
    await writeFile(join(ctx.cwd, "repl.txt"), "sleep 1\n");
    const out = await edit.run(
      { path: "repl.txt", old: "sleep 1", new: `printf %s ${replacement}` },
      ctx,
    );
    assert.equal(out.ok, true);
    assert.equal(
      await readFile(join(ctx.cwd, "repl.txt"), "utf8"),
      `printf %s ${replacement}\n`,
      `replacement ${replacement} was interpreted as a pattern`,
    );
  }

  // the replaceAll path is split/join: it must stay literal too
  await writeFile(join(ctx.cwd, "all.txt"), "x x x\n");
  const all = await edit.run(
    { path: "all.txt", old: "x", new: "$&$1", replaceAll: true },
    ctx,
  );
  assert.equal(all.ok, true);
  assert.equal(
    await readFile(join(ctx.cwd, "all.txt"), "utf8"),
    "$&$1 $&$1 $&$1\n",
  );
});

test("write and edit replace the file atomically, with no temp residue", async () => {
  const ctx = await scratch();
  const write = writeTool();
  const dir = join(ctx.cwd, "a");
  await write.run({ path: "a/b.txt", content: "first\n" }, ctx);
  await write.run({ path: "a/b.txt", content: "second\n" }, ctx);
  const edit = editTool();
  const out = await edit.run(
    { path: "a/b.txt", old: "second", new: "third" },
    ctx,
  );
  assert.equal(out.ok, true);
  assert.equal(await readFile(join(dir, "b.txt"), "utf8"), "third\n");
  assert.deepEqual(
    (await readdir(dir)).filter((n) => n.includes("arness-tmp")),
    [],
    "a temp file was left behind",
  );

  // an existing file keeps its mode: rename must not widen 0600 to 0644
  await chmod(join(dir, "b.txt"), 0o600);
  await edit.run({ path: "a/b.txt", old: "third", new: "fourth" }, ctx);
  const info = await stat(join(dir, "b.txt"));
  assert.equal(info.mode & 0o777, 0o600);
  assert.equal(await readFile(join(dir, "b.txt"), "utf8"), "fourth\n");
});

test("read: one multi-byte line past the byte cap is sliced by BYTES, at a char boundary", async () => {
  const ctx = await scratch();
  const big = join(ctx.cwd, "oneline.log");
  // THREE-byte characters, one line, no newline. The cap (8 MiB) is not a multiple
  // of 3, so a naive byte slice lands mid-character and emits U+FFFD into content
  // the model reads. The previous version of this test used a 4-byte emoji, which
  // divides the cap exactly — calibrated to miss the bug it was written for.
  await writeFile(big, "€".repeat(3 * 1024 * 1024)); // ~9 MB
  assert.ok((await stat(big)).size > 8 * 1024 * 1024);

  const r = await readTool().run({ path: "oneline.log", limit: 5 }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.meta?.truncated, true);
  const text = String(r.output);
  assert.equal(
    text.includes("\uFFFD"),
    false,
    "the slice must not emit a replacement character",
  );
  // A char-count slice would return ~24 MB here; the window is byte-bounded.
  const bytes = Buffer.byteLength(text);
  assert.ok(
    bytes <= 8 * 1024 * 1024 + 1024,
    `window must stay inside the byte cap, got ${bytes}`,
  );
});

test("edit preserves a mode that umask would strip", async () => {
  const ctx = await scratch();
  await writeTool().run({ path: "mode.txt", content: "x\n" }, ctx);
  const target = join(ctx.cwd, "mode.txt");
  // 0664 is the discriminating case: umask 022 masks it to 0644, so this fails
  // unless writeAtomic chmods after the write. (0600 and 0604 survive umask
  // untouched — the earlier version asserted 0604 and could not fail.)
  await chmod(target, 0o664);
  const edited = await editTool().run(
    { path: "mode.txt", old: "x", new: "y" },
    ctx,
  );
  assert.equal(edited.ok, true);
  assert.equal((await stat(target)).mode & 0o777, 0o664);
});

test("read: a file past the byte cap is sliced by streaming, not loaded whole", async () => {
  const ctx = await scratch();
  const big = join(ctx.cwd, "big.log");
  const line = "x".repeat(1023);
  await writeFile(big, Array.from({ length: 9_000 }, () => line).join("\n"));
  assert.ok((await stat(big)).size > 8 * 1024 * 1024);

  const read = readTool();
  const window = await read.run({ path: "big.log", limit: 3 }, ctx);
  assert.equal(window.ok, true);
  assert.equal(window.meta?.lines, 3);
  assert.equal(window.meta?.truncated, true);
  assert.match(window.output, /^1\| x/);
  assert.match(window.output, /more lines follow/);

  const offset = await read.run({ path: "big.log", offset: 2, limit: 1 }, ctx);
  assert.equal(offset.meta?.lines, 1);
  assert.match(offset.output, /^2\| x/);
});

test("write creates parents, edit is exact-string and refuses ambiguity", async () => {
  const ctx = await scratch();
  const write = writeTool();
  const wrote = await write.run(
    { path: "deep/dir/new.txt", content: "hello\n" },
    ctx,
  );
  assert.equal(wrote.ok, true);
  assert.equal(
    await readFile(join(ctx.cwd, "deep/dir/new.txt"), "utf8"),
    "hello\n",
  );

  const edit = editTool();
  const unique = await edit.run(
    { path: "notes.txt", old: "gamma", new: "GAMMA" },
    ctx,
  );
  assert.equal(unique.ok, true);
  assert.equal(
    await readFile(join(ctx.cwd, "notes.txt"), "utf8"),
    "alpha\nbeta\nGAMMA\nbeta\n",
  );

  const ambiguous = await edit.run(
    { path: "notes.txt", old: "beta", new: "B" },
    ctx,
  );
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.output, /not unique \(2 matches\)/);
  assert.equal(
    await readFile(join(ctx.cwd, "notes.txt"), "utf8"),
    "alpha\nbeta\nGAMMA\nbeta\n",
  );

  const replacedAll = await edit.run(
    { path: "notes.txt", old: "beta", new: "B", replaceAll: true },
    ctx,
  );
  assert.equal(replacedAll.ok, true);
  assert.equal(
    await readFile(join(ctx.cwd, "notes.txt"), "utf8"),
    "alpha\nB\nGAMMA\nB\n",
  );

  const absent = await edit.run(
    { path: "notes.txt", old: "zzz", new: "y" },
    ctx,
  );
  assert.equal(absent.ok, false);
  assert.match(absent.output, /not found/);
});

test("grep, find and ls work against a temp dir", async () => {
  const ctx = await scratch();
  const grep = grepTool();
  const hits = await grep.run({ pattern: "needle" }, ctx);
  assert.equal(hits.ok, true);
  assert.match(hits.output, /^code\.ts:1:/);
  assert.equal(hits.meta?.matches, 1);

  const missing = await grep.run({ pattern: "nothing-here-" }, ctx);
  assert.equal(missing.output, "no matches");

  const byGlob = await grep.run({ pattern: "gamma", glob: "*.txt" }, ctx);
  assert.equal(byGlob.meta?.matches, 1);

  const badRe = await grep.run({ pattern: "([" }, ctx);
  assert.equal(badRe.ok, false);

  const found = await findTool().run({ pattern: "**/*.ts" }, ctx);
  assert.equal(found.ok, true);
  assert.match(found.output, /code\.ts/);
  assert.equal(found.output.includes("notes.txt"), false);

  const ls = await lsTool().run({}, ctx);
  assert.match(ls.output, /code\.ts/);
  assert.equal(ls.ok, true);
});

test("bash: success and non-zero exit", async () => {
  const ctx = await scratch();
  const bash = bashTool({ defaultTimeoutMs: 5_000 });

  const ok = await bash.run({ command: "echo hi from bash" }, ctx);
  assert.equal(ok.ok, true);
  assert.match(ok.output, /hi from bash/);
  assert.equal(ok.meta?.code, 0);

  const failed = await bash.run({ command: "exit 3" }, ctx);
  assert.equal(failed.ok, false);
  assert.equal(failed.meta?.code, 3);

  const cwd = await bash.run({ command: "pwd" }, ctx);
  assert.equal(cwd.output.trim(), ctx.cwd);
});

// The tool used to hang until the grandchild died: it resolved on `close`, and
// a backgrounded process holds the inherited stdout/stderr pipes open forever.
test("bash: a backgrounded grandchild cannot hang the call", async () => {
  const ctx = await scratch();
  const bash = bashTool({ defaultTimeoutMs: 5_000 });

  const t0 = Date.now();
  const started = await bash.run({ command: "sleep 30 & echo started" }, ctx);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3_000, `returned after ${elapsed}ms`);
  assert.equal(started.ok, true);
  assert.match(started.output, /started/);

  // the timeout still fires on schedule, and says so
  const t1 = Date.now();
  const timedOut = await bash.run(
    { command: "sleep 30 & wait", timeoutMs: 300 },
    ctx,
  );
  const waited = Date.now() - t1;
  assert.ok(waited < 3_000, `timed out call returned after ${waited}ms`);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.meta?.timedOut, true);
  assert.match(timedOut.output, /aborted after 300ms/);
});

test("bash: `tail -f` in the background returns instead of hanging", async () => {
  const ctx = await scratch();
  const bash = bashTool({ defaultTimeoutMs: 5_000 });
  const t0 = Date.now();
  const res = await bash.run(
    { command: "tail -f notes.txt & echo tailing" },
    ctx,
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3_000, `returned after ${elapsed}ms`);
  assert.equal(res.ok, true);
  assert.match(res.output, /tailing/);
});

test("bash: abort kills the whole process group, grandchild included", async () => {
  const ctx = await scratch();
  const bash = bashTool({ defaultTimeoutMs: 30_000 });
  const controller = new AbortController();
  const running = bash.run(
    { command: "sleep 30 & echo $! > grandchild.pid; wait" },
    { cwd: ctx.cwd, signal: controller.signal },
  );
  const pid = Number(await waitForFile(join(ctx.cwd, "grandchild.pid")));
  assert.ok(Number.isInteger(pid) && pid > 0, `bad pid ${pid}`);
  assert.equal(await alive(pid), true, "the grandchild should be running");

  controller.abort();
  const res = await running;
  assert.equal(res.ok, false);
  assert.equal(res.meta?.aborted, true);

  for (let i = 0; i < 200 && (await alive(pid)); i += 1) await delay(25);
  assert.equal(await alive(pid), false, `pid ${pid} survived the abort`);
});

test("registry: duplicate names are rejected, bad names are rejected", () => {
  const registry = new ToolRegistry();
  const tool: Tool = {
    name: "sample",
    description: "d",
    source: "core",
    parameters: {
      type: "object",
      properties: { n: { type: "number" } },
      required: ["n"],
    },
    run: async () => ({ ok: true, output: "ok" }),
  };
  registry.register(tool);
  assert.throws(() => registry.register(tool), /duplicate tool name: sample/);
  assert.throws(
    () => registry.register({ ...tool, name: "Bad Name" }),
    /invalid tool name/,
  );
  assert.equal(validateToolName("memory_add"), null);
  assert.equal(validateToolName("lsp-diagnostics"), null);
  // A dot is transmitted as a provider function name and 400s the whole
  // request, so it must be refused here, at registration, not at the wire.
  for (const bad of ["memory.add", "lsp.diagnostics", "a/b", "a:b", "a b"])
    assert.match(String(validateToolName(bad)), /invalid tool name/);
  assert.equal(registry.specs().length, 1);
  assert.equal(registry.specs()[0]?.name, "sample");
});

test("checkParams rejects a wrong type and a missing required key", () => {
  const schema = {
    type: "object" as const,
    properties: {
      n: { type: "number" as const },
      tags: { type: "array" as const, items: { type: "string" as const } },
    },
    required: ["n"],
  };
  assert.equal(checkParams(schema, { n: 1, tags: ["a"] }), null);
  assert.match(
    String(checkParams(schema, { n: "1" })),
    /must be number, got string/,
  );
  assert.match(
    String(checkParams(schema, {})),
    /missing required parameter "n"/,
  );
  assert.match(
    String(checkParams(schema, { n: 1, tags: [2] })),
    /parameter "tags\[\]" must be string, got number/,
  );
  assert.match(
    String(checkParams(schema, "not an object")),
    /must be an object/,
  );
  assert.match(String(checkParams(schema, null)), /must be an object/);
});

test("registry.run never throws: unknown tool, bad JSON, failing tool", async () => {
  const ctx = await scratch();
  const registry = new ToolRegistry();
  const seen: unknown[] = [];
  registry.register({
    name: "sample",
    description: "d",
    source: "core",
    parameters: {
      type: "object",
      properties: { n: { type: "number" } },
      required: ["n"],
    },
    run: async (args) => {
      seen.push(args.n);
      if (args.n === 0) throw new Error("boomed");
      return { ok: true, output: `n=${String(args.n)}` };
    },
  });

  const unknown = await registry.run("nope", {}, ctx);
  assert.equal(unknown.ok, false);
  assert.match(unknown.output, /unknown tool: nope/);

  const badJson = await registry.run("sample", "{not json", ctx);
  assert.equal(badJson.ok, false);
  assert.match(badJson.output, /not JSON/);

  const stringArgs = await registry.run("sample", '{"n": 2}', ctx);
  assert.equal(stringArgs.ok, true);
  assert.equal(stringArgs.output, "n=2");
  assert.deepEqual(seen, [2]);

  const wrongType = await registry.run("sample", { n: "2" }, ctx);
  assert.equal(wrongType.ok, false);
  assert.match(wrongType.output, /invalid arguments for sample/);

  const threw = await registry.run("sample", { n: 0 }, ctx);
  assert.equal(threw.ok, false);
  assert.match(threw.output, /sample failed: boomed/);
});
