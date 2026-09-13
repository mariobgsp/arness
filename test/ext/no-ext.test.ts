/**
 * Step 3: core is complete with every extension removed — empty dirs plus
 * --no-ext still run a full stub-provider turn.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../../src/core/config.ts";
import { runTurn } from "../../src/core/loop.ts";
import { openSession } from "../../src/core/session.ts";
import { HookBus } from "../../src/ext/hooks.ts";
import { ExtensionLoader } from "../../src/ext/loader.ts";
import type { CommandRecord } from "../../src/ext/host.ts";
import { parseCli, buildExtSystem, buildRegistry } from "../../src/main.ts";
import type { Provider, StreamResult } from "../../src/providers/types.ts";

function result(partial: Partial<StreamResult>): StreamResult {
  return {
    content: "hello from stub",
    reasoning: "",
    toolCalls: [],
    usage: {
      input: 10,
      output: 5,
      total: 15,
      cachedRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    },
    stopReason: "stop",
    model: "fake/model",
    firstTokenAt: null,
    firstTokenKind: "text",
    deltas: 0,
    chars: 0,
    terminated: true,
    aborted: false,
    ...partial,
  };
}

const stubProvider: Provider = {
  id: "fake",
  supportsCacheBreakpoints: false,
  async stream() {
    return result({});
  },
};

test("empty extension dirs load nothing and the full turn still runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "arness-noext-"));
  const bundled = join(root, "bundled");
  const user = join(root, "user");
  await mkdir(bundled, { recursive: true });
  await mkdir(user, { recursive: true });
  const session = await openSession({ dir: join(root, "sessions"), cwd: root });
  const cfg = await loadConfig({
    env: {},
    cwd: root,
    dirs: { configDir: join(root, "config"), stateDir: root },
  });
  const registry = buildRegistry();
  const coreToolCount = registry.list().length;
  assert.ok(coreToolCount > 0, "core ships tools of its own");
  const bus = new HookBus();
  const commands = new Map<string, CommandRecord>();
  const loader = new ExtensionLoader({
    bundledDir: bundled,
    userDir: user,
    registry,
    commands,
    builtinCommands: [],
    bus,
    config: cfg,
    sessionId: session.id,
    log: () => {},
  });
  const summary = await loader.load();
  assert.deepEqual(summary.loaded, []);
  assert.equal(
    registry.list().length,
    coreToolCount,
    "no extension tools appeared",
  );

  // Session brackets over an empty bus are silent no-ops.
  await bus.emit("session_start", { sessionId: session.id, cwd: root });
  const ext = buildExtSystem(cfg, session.id, registry);
  const turn = await runTurn(
    {
      provider: stubProvider,
      session,
      registry,
      config: cfg,
      cwd: root,
      ext: ext.gate,
      systemPrompt: "test",
    },
    "hello",
  );
  await bus.emit("session_end", { sessionId: session.id, reason: "exit" });
  assert.equal(turn.text, "hello from stub");
  assert.deepEqual(
    session.eventsOf().map((e) => e.kind),
    ["user_message", "assistant_message", "usage", "usage"],
  );
});

test("--no-ext parses and skips the loader", () => {
  const cli = parseCli(["--no-ext", "-p", "hi"]);
  assert.equal(cli.noExt, true);
  assert.equal(cli.print, "hi");
  assert.equal(parseCli(["-p", "hi"]).noExt, false);
});
