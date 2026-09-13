import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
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

test("bash: success, non-zero exit, timeout, and abort", async () => {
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

  const timedOut = await bash.run({ command: "sleep 5", timeoutMs: 150 }, ctx);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.meta?.timedOut, true);
  assert.match(timedOut.output, /aborted after 150ms/);

  const controller = new AbortController();
  const aborted = bash.run(
    { command: "sleep 5" },
    { cwd: ctx.cwd, signal: controller.signal },
  );
  controller.abort();
  const result = await aborted;
  assert.equal(result.ok, false);
  assert.equal(result.meta?.aborted, true);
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
  assert.equal(validateToolName("memory.add"), null);
  assert.equal(
    validateToolName("Memory"),
    'invalid tool name "Memory": lowercase letters, digits, _ and . only',
  );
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
