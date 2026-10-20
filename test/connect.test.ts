/**
 * `/connect` without touching a real endpoint.
 *
 * The three things that can go wrong are all silent ones: a key written with
 * loose permissions, a wrong key stored before it is proven, and a model the
 * operator did not pick. So the tests check the file mode, the write ordering
 * (list first, commit second), and that no failure path leaves a key behind.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { authPath, readApiKey, readAuth, writeApiKey } from "../src/core/auth.ts";
import {
  CONNECT_PRESETS,
  ConnectError,
  fetchModels,
  pickModel,
  runConnect,
} from "../src/core/connect.ts";
import { loadConfig } from "../src/core/config.ts";

async function scratch(): Promise<{ configDir: string; cwd: string }> {
  const root = await mkdtemp(join(tmpdir(), "arness-connect-"));
  return { configDir: join(root, "config"), cwd: root };
}

/** A /models endpoint, with the auth checks the tests want to observe. */
function modelsFetch(
  payload: unknown,
  opts: { status?: number; seen?: string[] } = {},
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? {});
    opts.seen?.push(String(headers.get("authorization") ?? ""));
    if (opts.status !== undefined && opts.status !== 200)
      return new Response("nope", { status: opts.status });
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

test("a key is stored 0600 and read back per provider", async () => {
  const { configDir } = await scratch();
  const path = await writeApiKey(configDir, "opencode-go", "secret-key");
  assert.equal(path, authPath(configDir));
  const mode = (await stat(path)).mode & 0o777;
  assert.equal(mode, 0o600, `auth.json is ${mode.toString(8)}, not 600`);
  assert.equal(await readApiKey(configDir, "opencode-go"), "secret-key");
  assert.equal(await readApiKey(configDir, "someone-else"), "");
});

test("a second key does not clobber the first", async () => {
  const { configDir } = await scratch();
  await writeApiKey(configDir, "opencode-go", "one");
  await writeApiKey(configDir, "other", "two");
  assert.deepEqual(await readAuth(configDir), {
    "opencode-go": "one",
    other: "two",
  });
});

test("an unwritable store is tolerated on read, never fatal", async () => {
  const root = await mkdtemp(join(tmpdir(), "arness-connect-bad-"));
  const configDir = join(root, "config");
  await writeFile(configDir, "{not json", { flag: "w" }).catch(() => undefined);
  assert.deepEqual(await readAuth(configDir), {}, "garbage reads as no keys");
  assert.deepEqual(await readAuth(join(root, "absent")), {});
});

test("model ids lose the provider prefix the gateway adds", async () => {
  const { models } = await fetchModels(
    "http://127.0.0.1:20128/v1",
    "k",
    modelsFetch({
      data: [
        { id: "opencode-go/deepseek-v4.1-flash" },
        { id: "opencode-go/glm-5.2" },
        { id: "opencode-go/glm-5.2" },
      ],
    }),
  );
  assert.deepEqual(models, ["deepseek-v4.1-flash", "glm-5.2"], "sorted, deduped");
});

test("the key travels as a bearer, and a rejection never echoes it", async () => {
  const seen: string[] = [];
  await fetchModels("http://h/v1", "sekrit", modelsFetch({ data: [{ id: "m" }] }, { seen }));
  assert.deepEqual(seen, ["Bearer sekrit"]);

  await assert.rejects(
    fetchModels("http://h/v1", "sekrit", modelsFetch({}, { status: 401 })),
    (err: Error) => {
      assert.ok(err instanceof ConnectError);
      assert.match(err.message, /rejected the key/);
      assert.ok(!err.message.includes("sekrit"), "the key must not be in the error");
      return true;
    },
  );
});

test("a model answer is an index or an exact id, and nothing else", () => {
  const models = ["a", "b", "c"];
  assert.equal(pickModel(models, "2"), "b");
  assert.equal(pickModel(models, "c"), "c");
  assert.equal(pickModel(models, "9"), null);
  assert.equal(pickModel(models, "0"), null);
  assert.equal(pickModel(models, "z"), null);
  assert.equal(pickModel(models, ""), null);
});

test("/connect stores nothing until a model is chosen", async () => {
  const { configDir } = await scratch();
  const asked: string[] = [];
  const out = await runConnect(["opencode-go"], {
    configDir,
    current: { provider: "opencode-go", baseUrl: "", model: "" },
    ask: async (q) => {
      asked.push(q);
      return asked.length === 1 ? "the-key" : "1";
    },
    fetchImpl: modelsFetch({
      data: [{ id: "opencode-go/deepseek-v4-flash" }, { id: "opencode-go/glm-5.2" }],
    }),
  });
  assert.match(asked[0] ?? "", /API key for opencode-go/);
  assert.match(out, /connected opencode-go/);
  assert.equal(await readApiKey(configDir, "opencode-go"), "the-key");
  const cfg = JSON.parse(
    await readFile(join(configDir, "arness.json"), "utf8"),
  ) as Record<string, string>;
  assert.equal(cfg.model, "deepseek-v4-flash", "picked by index");
  assert.equal(cfg.provider, "opencode-go");
  assert.match(out, /0600/);
});

test("a bad pick leaves no key and no config behind", async () => {
  const { configDir } = await scratch();
  await assert.rejects(
    runConnect(["opencode-go"], {
      configDir,
      current: { provider: "opencode-go", baseUrl: "", model: "" },
      ask: async (_q, opts) => (opts?.mask === true ? "the-key" : "nope"),
      fetchImpl: modelsFetch({ data: [{ id: "opencode-go/glm-5.2" }] }),
    }),
    /not one of the 1 models listed/,
  );
  assert.deepEqual(await readAuth(configDir), {}, "no key stored");
  await assert.rejects(
    readFile(join(configDir, "arness.json"), "utf8"),
    /ENOENT/,
    "no config written",
  );
});

test("a key the endpoint rejects stores nothing either", async () => {
  const { configDir } = await scratch();
  await assert.rejects(
    runConnect(["opencode-go"], {
      configDir,
      current: { provider: "opencode-go", baseUrl: "", model: "" },
      ask: async () => "bad-key",
      fetchImpl: modelsFetch({}, { status: 403 }),
    }),
    /rejected the key/,
  );
  assert.deepEqual(await readAuth(configDir), {});
});

test("an unknown provider with no URL lists the presets instead of guessing", async () => {
  const { configDir } = await scratch();
  await assert.rejects(
    runConnect(["not-a-provider"], {
      configDir,
      current: { provider: "", baseUrl: "", model: "" },
      ask: async () => "k",
    }),
    /unknown provider "not-a-provider"/,
  );
});

test("any OpenAI-compatible endpoint works with an explicit URL", async () => {
  const { configDir } = await scratch();
  const out = await runConnect(["my-gateway", "https://gw.example/v1"], {
    configDir,
    current: { provider: "", baseUrl: "", model: "" },
    ask: async (_q, opts) => (opts?.mask === true ? "k" : "glm-5.2"),
    fetchImpl: modelsFetch({ data: [{ id: "my-gateway/glm-5.2" }] }),
  });
  assert.match(out, /https:\/\/gw\.example\/v1/);
  assert.equal(await readApiKey(configDir, "my-gateway"), "k");
});

test("bare /connect reports what is connected and what can be", async () => {
  const { configDir } = await scratch();
  const out = await runConnect([], {
    configDir,
    current: { provider: "opencode-go", baseUrl: "", model: "glm-5.2" },
    ask: async () => "",
  });
  assert.match(out, /connected: opencode-go \/ glm-5\.2/);
  for (const name of Object.keys(CONNECT_PRESETS))
    assert.ok(out.includes(name), `${name} is listed as a preset`);
});

test("a stored key is picked up by loadConfig, and the env still wins", async () => {
  const { configDir, cwd } = await scratch();
  const base = { cwd, dirs: { configDir, stateDir: join(cwd, "state") } };
  const first = await loadConfig({ env: {}, ...base });
  // The lookup is by the CONFIGURED provider, so this is the contract: the
  // name /connect writes under is the name arness reads back.
  await writeApiKey(configDir, first.provider, "stored-key");

  const fromStore = await loadConfig({ env: {}, ...base });
  assert.equal(fromStore.apiKey, "stored-key", "the store fills the gap");

  const fromEnv = await loadConfig({
    env: { ARNESS_API_KEY: "env-key" },
    ...base,
  });
  assert.equal(fromEnv.apiKey, "env-key", "env beats the store");

  const otherProvider = await loadConfig({
    env: { ARNESS_PROVIDER: "someone-else" },
    ...base,
  });
  assert.equal(
    otherProvider.apiKey,
    "",
    "a key stored for one provider is not handed to another",
  );
});
