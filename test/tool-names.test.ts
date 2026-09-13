/**
 * A tool name is transmitted as a provider function name, and the provider
 * accepts only `^[a-zA-Z0-9_-]+$`. Nothing local enforces that on the wire: the
 * fixture provider accepts any name and `--dry-run` sends no request at all, so
 * a dotted name (`lsp.diagnostics`) ran green through every test and then 400'd
 * the first real turn — the WHOLE request, every other tool included.
 *
 * So the assertion is made over the registry `src/main.ts` actually assembles,
 * with every capability attached, and against the provider's charset rather
 * than the fixture's tolerance.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import { loadConfig } from "../src/core/config.ts";
import { openSession } from "../src/core/session.ts";
import { HookBus } from "../src/ext/hooks.ts";
import {
  startAgentCapability,
  stopAgentCapability,
} from "../src/capabilities/agents.ts";
import { startLspServers, stopLspServers } from "../src/capabilities/lsp.ts";
import { startMcpServers, stopMcpServers } from "../src/capabilities/mcp.ts";
import { startMemoryCapability } from "../src/capabilities/memory.ts";
import {
  startSearchCapability,
  stopSearchCapability,
} from "../src/capabilities/search.ts";
import { startTodoCapability } from "../src/capabilities/todo.ts";
import { startTodoGuard } from "../src/capabilities/todo-guard.ts";
import { buildRegistry, memoryDir } from "../src/main.ts";
import { createOpenAIProvider } from "../src/providers/openai.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

/** The provider's function-name charset. Hardcoded on purpose: it is the far
 *  side's rule, not ours, and it is what no local fixture can check. */
const PROVIDER_FUNCTION_NAME = /^[A-Za-z0-9_-]+$/;

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "mcp-fake-server.mjs",
);

const tmpDirs: string[] = [];
after(async () => {
  for (const dir of tmpDirs) await rm(dir, { recursive: true, force: true });
});

function server(args: string[] = []): {
  command: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number | null;
  disabled: boolean;
} {
  return {
    command: process.execPath,
    args: [FIXTURE, ...args],
    env: {},
    timeoutMs: null,
    disabled: false,
  };
}

/**
 * The real assembly, in `main.ts`'s order: core tools, memory and todo, then
 * MCP, LSP, search, agents, and finally the guard. Nothing is stubbed — a stub
 * registry is exactly what let a dotted name ship.
 */
async function buildFullRegistry(): Promise<{
  registry: ToolRegistry;
  stop: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "arness-tool-names-"));
  tmpDirs.push(root);
  const dirs = {
    configDir: join(root, "config"),
    stateDir: join(root, "state"),
  };
  const cfg = await loadConfig({ env: {}, cwd: root, dirs });
  cfg.mcp = {
    servers: {
      fake: server(),
      // A server on the far side of a wire may legitimately send `foo.bar`;
      // it must lose at most its own name, never the turn.
      hostile: server(["--hostile-names"]),
    },
  };
  const registry = buildRegistry();
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  const todo = startTodoCapability(session, registry);
  const memory = await startMemoryCapability(cfg.memory, registry, {
    session,
    dir: memoryDir(cfg),
  });
  const mcp = await startMcpServers(cfg.mcp, registry);
  const lsp = await startLspServers(cfg.lsp, registry);
  const search = await startSearchCapability(cfg.search, registry);
  const agents = await startAgentCapability(cfg.agents, registry, {
    session,
    provider: createOpenAIProvider({ baseUrl: cfg.baseUrl, apiKey: "x" }),
    config: cfg,
    cwd: root,
  });
  const guard = startTodoGuard(true, todo, registry, new HookBus());
  return {
    registry,
    stop: async () => {
      guard.stop();
      await stopAgentCapability(agents);
      await stopSearchCapability(search);
      await stopLspServers(lsp);
      await stopMcpServers(mcp);
      todo.stop();
      memory.stop();
    },
  };
}

describe("tool names on the wire", () => {
  it("every attached capability registers a provider-safe, unique name", async () => {
    const { registry, stop } = await buildFullRegistry();
    try {
      const names = registry.list().map((t) => t.name);
      // Guard the guard: a half-assembled registry would pass the charset
      // check trivially and prove nothing.
      assert.ok(names.length >= 25, `only ${names.length} tools attached`);
      for (const expected of [
        "read",
        "lsp_diagnostics",
        "lsp_diagnostics_all",
        "lsp_definition",
        "lsp_hover",
        "memory_add",
        "web_search",
        "todo_list",
        "task",
        "crew_open",
        "fake_add",
      ])
        assert.ok(registry.has(expected), `${expected} is not registered`);
      for (const name of names)
        assert.match(
          name,
          PROVIDER_FUNCTION_NAME,
          `"${name}" 400s the entire request as a provider function name`,
        );
      const dupes = names.filter((n, i) => names.indexOf(n) !== i);
      assert.equal(
        dupes.length,
        0,
        `duplicate tool names: ${dupes.join(", ")}`,
      );
    } finally {
      await stop();
    }
  });

  it("a server's unusable tool name is sanitized, never passed through", async () => {
    const { registry, stop } = await buildFullRegistry();
    try {
      // `a.b` and `a/b c` come from the hostile fixture; `sane` needs no edit.
      assert.ok(registry.has("hostile_a_b"));
      assert.ok(registry.has("hostile_a_b_c"));
      assert.ok(registry.has("hostile_sane"));
      assert.ok(!registry.has("hostile_a.b"));
    } finally {
      await stop();
    }
  });

  it("a dotted name is refused at registration, not at the wire", () => {
    const registry = new ToolRegistry();
    assert.throws(
      () =>
        registry.register({
          name: "lsp.diagnostics",
          description: "d",
          source: "capability",
          parameters: { type: "object", properties: {} },
          run: async () => ({ ok: true, output: "" }),
        }),
      /invalid tool name/,
    );
    assert.equal(registry.list().length, 0);
  });
});
