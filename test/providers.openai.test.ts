import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  chunksOf,
  createOpenAIProvider,
  MAX_SSE_BUFFER,
  parseSSE,
  parseUsage,
  readChunks,
  toWireMessages,
} from "../src/providers/openai.ts";
import type { ProviderRequest, StreamDelta } from "../src/providers/types.ts";
import { requestBodyHash } from "../src/optimizer/index.ts";

// Committed live captures. Every test here reads them from disk: no network.
const FIXTURES = join(import.meta.dirname ?? "test", "..", "test", "fixtures");
const fixture = (name: string): Promise<string> =>
  readFile(join(FIXTURES, name), "utf8");

function clock(): () => number {
  let t = 999;
  return () => (t += 1);
}

test("sse-text: content and reasoning deltas, usage, stop reason", async () => {
  const deltas: StreamDelta[] = [];
  const result = await parseSSE(
    chunksOf(await fixture("sse-text.txt"), 97),
    { onDelta: (d) => deltas.push(d) },
    { now: clock() },
  );

  assert.equal(result.content, "hello from arness");
  assert.equal(
    result.reasoning,
    'The user wants me to reply with exactly "hello from arness". This is a simple request. I should just output that exact string.',
  );
  // reasoning arrives in its own field: an adapter reading only `content` emits nothing
  assert.equal(deltas[0]?.type, "reasoning");
  assert.equal(result.firstTokenKind, "reasoning");
  assert.equal(result.firstTokenAt, 1000);
  assert.deepEqual(result.toolCalls, []);
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(result.usage, {
    input: 38,
    output: 33,
    total: 71,
    cachedRead: 0,
    cacheWrite: 0,
    reasoning: 28,
  });
  assert.equal(result.aborted, false);
  assert.equal(
    result.chars,
    deltas.reduce((n, d) => n + d.size, 0),
  );
});

test("sse-toolcall: fragmented arguments concatenate, id and name appear once", async () => {
  const deltas: StreamDelta[] = [];
  const result = await parseSSE(
    chunksOf(await fixture("sse-toolcall.txt"), 7),
    { onDelta: (d) => deltas.push(d) },
    { now: clock() },
  );

  assert.equal(result.content, "");
  assert.equal(result.stopReason, "tool_calls");
  assert.equal(result.toolCalls.length, 1);
  const call = result.toolCalls[0];
  assert.ok(call);
  assert.equal(call.name, "read_file");
  assert.equal(call.id, "call_00_NSWpjqu7nBruSK1iMZOm7057");
  assert.deepEqual(JSON.parse(call.args), { path: "package.json" }); // fragments joined
  const fragments = deltas.filter((d) => d.type === "tool_call");
  assert.ok(fragments.length > 3, "arguments really did stream in pieces");
  assert.equal(fragments[0]?.name, "read_file");
  assert.equal(fragments[0]?.id, call.id);
  assert.equal(
    fragments.slice(1).every((d) => d.name === undefined),
    true,
  );
  assert.equal(fragments.map((d) => d.text).join(""), call.args);
  assert.deepEqual(result.usage, {
    input: 304,
    output: 54,
    total: 358,
    cachedRead: 0,
    cacheWrite: 0,
    reasoning: 15,
  });
});

test("the echoed model changes mid-stream: last wins, and it never enters the cache key", async () => {
  const whole = await parseSSE(chunksOf(await fixture("sse-text.txt")));
  const text = await fixture("sse-text.txt");
  const first = /"model":"([^"]+)"/.exec(text)?.[1];
  const last = [...text.matchAll(/"model":"([^"]+)"/g)].pop()?.[1];
  assert.notEqual(first, last); // the capture really does flip
  assert.equal(whole.model, last);

  // the cache key is the request, so an echoed model cannot move it. A request
  // whose *asked-for* model differs does move it.
  const req: ProviderRequest = {
    model: "deepseek/deepseek-v4-flash",
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 4096,
    stream: true,
  };
  const hash = requestBodyHash(req);
  assert.equal(requestBodyHash({ ...req }), hash);
  assert.notEqual(
    requestBodyHash({ ...req, model: String(first) }),
    hash,
    "keying on the echoed model would have moved the key mid-conversation",
  );
  assert.notEqual(first, req.model, "the echo is not what we asked for");
});

test("chunk boundaries never split a frame wrongly", async () => {
  const text = await fixture("sse-toolcall.txt");
  const sizes = [1, 2, 3, 17, 512, 100000];
  const results = await Promise.all(
    sizes.map((size) => parseSSE(chunksOf(text, size), {}, { now: clock() })),
  );
  for (const r of results) assert.deepEqual(r, results[0]);
});

test("usage reads both dialects and tolerates absence", () => {
  assert.deepEqual(parseUsage({ prompt_tokens: 10, completion_tokens: 2 }), {
    input: 10,
    output: 2,
    total: 12,
    cachedRead: 0,
    cacheWrite: 0,
    reasoning: 0,
  });
  assert.deepEqual(
    parseUsage({
      prompt_tokens: 10,
      prompt_tokens_details: { cached_tokens: 8 },
      cache_creation_input_tokens: 4,
    }),
    {
      input: 10,
      output: 0,
      total: 10,
      cachedRead: 8,
      cacheWrite: 4,
      reasoning: 0,
    },
  );
  assert.deepEqual(
    parseUsage({
      prompt_tokens: 10,
      cache_read_input_tokens: 6,
      completion_tokens_details: { reasoning_tokens: 3 },
    }),
    {
      input: 10,
      output: 0,
      total: 10,
      cachedRead: 6,
      cacheWrite: 0,
      reasoning: 3,
    },
  );
});

test("garbage frames are dropped and [DONE] ends the stream", async () => {
  async function* frames(): AsyncGenerator<string> {
    yield 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n';
    yield "data: not json\n\n";
    yield ": keep-alive comment\n\n";
    yield 'data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}]}\n\n';
    yield "data: [DONE]\n\n";
    yield 'data: {"choices":[{"delta":{"content":"never"}}]}\n\n';
  }
  const result = await parseSSE(frames());
  assert.equal(result.content, "ab");
  assert.equal(result.stopReason, "stop");
});

test("an aborted signal stops parsing without throwing", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await parseSSE(
    chunksOf(await fixture("sse-text.txt")),
    {},
    { signal: controller.signal },
  );
  assert.equal(result.aborted, true);
  assert.equal(result.content, "");
});

test("toWireMessages: assistant tool calls and tool results in openai shape", () => {
  const wire = toWireMessages([
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "ls", args: '{"path":"."}' }],
    },
    { role: "tool", content: "src", toolCallId: "c1", name: "ls" },
    { role: "assistant", content: "done" },
  ]);
  assert.deepEqual(wire[2], {
    role: "assistant",
    tool_calls: [
      {
        id: "c1",
        type: "function",
        function: { name: "ls", arguments: '{"path":"."}' },
      },
    ],
  });
  assert.deepEqual(wire[3], {
    role: "tool",
    tool_call_id: "c1",
    content: "src",
  });
  assert.deepEqual(wire[4], { role: "assistant", content: "done" });
});

test("stream() sends one POST with the tools and max_tokens, and parses offline", async () => {
  const fixtureText = await fixture("sse-toolcall.txt");
  const seen: { url?: string; init?: RequestInit } = {};
  const provider = createOpenAIProvider({
    baseUrl: "http://127.0.0.1:20128/v1/",
    apiKey: "test-key",
    now: clock(),
    fetchImpl: async (url, init) => {
      seen.url =
        url instanceof URL ? url.href : typeof url === "string" ? url : url.url;
      seen.init = init;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(fixtureText));
          controller.close();
        },
      });
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        body,
        text: async () => "",
        json: async () => ({}),
      } as Response;
    },
  });

  const result = await provider.stream(
    {
      model: "deepseek/deepseek-v4-flash",
      messages: [{ role: "user", content: "read package.json" }],
      tools: [
        {
          name: "read_file",
          description: "read a file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
          },
        },
      ],
      maxTokens: 4096,
      stream: true,
    },
    undefined,
    {},
  );

  assert.equal(seen.url, "http://127.0.0.1:20128/v1/chat/completions");
  assert.equal(seen.init?.method, "POST");
  assert.equal(
    (seen.init?.headers as Record<string, string>).authorization,
    "Bearer test-key",
  );
  const body = JSON.parse(String(seen.init?.body)) as Record<string, unknown>;
  assert.equal(body.stream, true);
  assert.equal(body.max_tokens, 4096);
  assert.deepEqual(body.tools, [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "read a file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
        },
      },
    },
  ]);
  assert.equal((body.messages as unknown[]).length, 1);
  assert.equal(result.toolCalls[0]?.name, "read_file");
});

test("EOF with no [DONE] and no finish_reason is a truncated stream", async () => {
  const text = await fixture("sse-text.txt");
  const whole = await parseSSE(chunksOf(text, 23), {}, { now: clock() });
  assert.equal(whole.terminated, true);
  assert.equal(whole.content, "hello from arness");
  assert.equal(whole.stopReason, "stop");

  for (const fraction of [0.35, 0.6, 0.9]) {
    const cut = text.slice(0, Math.floor(text.length * fraction));
    const result = await parseSSE(chunksOf(cut, 23), {}, { now: clock() });
    assert.equal(
      result.terminated,
      false,
      `${fraction * 100}% of the fixture must not look finished`,
    );
    assert.equal(result.stopReason, "");
    assert.equal(result.aborted, false);
    assert.equal(
      whole.content.startsWith(result.content),
      true,
      "whatever arrived is a prefix, and a prefix is not an answer",
    );
    assert.notEqual(result.content, whole.content);
  }
});

test("an SSE frame that never ends fails loudly instead of buffering forever", async () => {
  async function* flood(): AsyncGenerator<string> {
    // Comfortably past the cap, still with no blank-line boundary anywhere.
    const frames = Math.ceil(MAX_SSE_BUFFER / 200_000) + 2;
    for (let i = 0; i < frames; i += 1)
      yield `data: {"choices":[{"delta":{"content":"${"y".repeat(200_000)}"`;
  }
  await assert.rejects(() => parseSSE(flood()), /SSE frame exceeded/);
});

test("a large burst of COMPLETE frames parses whatever the chunk size", async () => {
  // Regression: the cap used to be checked on the raw buffer before complete
  // frames were drained, so 1.17 MB of valid frames threw in one chunk and
  // parsed in 64 KB chunks. A turn must not depend on TCP read sizes.
  const count = 25_000;
  const body =
    Array.from(
      { length: count },
      () => 'data: {"choices":[{"delta":{"content":"x"}}]}\n\n',
    ).join("") + "data: [DONE]\n\n";
  assert.ok(
    body.length > 1024 * 1024,
    "the burst must exceed the old 1 MB cap",
  );

  for (const size of [body.length, 64 * 1024]) {
    const source = (async function* () {
      for (let i = 0; i < body.length; i += size) yield body.slice(i, i + size);
    })();
    const result = await parseSSE(source);
    assert.equal(result.terminated, true, `chunk size ${size}`);
    assert.equal(result.content.length, count, `chunk size ${size}`);
  }
});

test("a [DONE] in an unterminated tail still ends the stream", async () => {
  // Regression: the tail frame's return value was dropped, so a wire that omits
  // the trailing blank line reported terminated:false and failed the turn.
  const source = (async function* () {
    yield 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n';
    yield "data: [DONE]"; // no trailing blank line
  })();
  const result = await parseSSE(source);
  assert.equal(result.terminated, true);
  assert.equal(result.content, "hi");
});

test("an abandoned body is cancelled, not left un-drained", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
    },
    cancel() {
      cancelled = true;
    },
  });
  const chunks = readChunks(stream);
  const first = await chunks.next();
  assert.equal(first.done, false);
  await chunks.return(undefined); // the consumer walks away early
  assert.equal(cancelled, true);
});

test("a non-2xx response becomes a ProviderError with the status", async () => {
  const provider = createOpenAIProvider({
    baseUrl: "http://127.0.0.1:20128/v1",
    apiKey: "k",
    fetchImpl: async () =>
      ({
        ok: false,
        status: 400,
        statusText: "Bad Request",
        body: null,
        text: async () => "max_tokens too small",
        json: async () => ({}),
      }) as Response,
  });
  await assert.rejects(
    () =>
      provider.stream(
        { model: "m", messages: [], maxTokens: 1, stream: true },
        undefined,
        {},
      ),
    (err: unknown) => {
      assert.match((err as Error).message, /^provider 400/);
      assert.match((err as Error).message, /max_tokens too small/);
      return true;
    },
  );
});
