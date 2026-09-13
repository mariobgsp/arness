/**
 * openai-completions SSE adapter, written against the committed fixtures in
 * `test/fixtures/`. Five sharp edges, all verified live and all handled here:
 *
 * 1. `usage` is hybrid — openai fields and cache_creation_input_tokens in one object.
 * 2. Reasoning streams in `delta.reasoning`, NOT in `delta.content`.
 * 3. Reasoning tokens count against max_tokens (why the clamp has a floor).
 * 4. Tool-call `arguments` arrive as fragments to concatenate; `id`/`name` once.
 * 5. The echoed `model` changes mid-stream — recorded for display, never trusted.
 */

import type { Msg } from "../core/context.ts";
import {
  emptyUsage,
  ProviderError,
  type Provider,
  type ProviderRequest,
  type StreamDelta,
  type StreamHooks,
  type StreamResult,
  type Usage,
  type WireToolCall,
} from "./types.ts";

export interface OpenAIProviderConfig {
  baseUrl: string;
  apiKey: string;
  /** Injectable clock; the real one only ever timestamps rate accounting. */
  now?: () => number;
  fetchImpl?: typeof fetch;
}

export function toWireMessages(msgs: Msg[]): Array<Record<string, unknown>> {
  return msgs.map((m) => {
    if (m.role === "assistant") {
      const out: Record<string, unknown> = { role: "assistant" };
      // content is omitted only when a tool call carries the turn
      if (m.content !== "" || !m.toolCalls?.length) out.content = m.content;
      if (m.toolCalls?.length) {
        out.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: c.args },
        }));
      }
      return out;
    }
    if (m.role === "tool")
      return {
        role: "tool",
        tool_call_id: m.toolCallId ?? "",
        content: m.content,
      };
    return { role: m.role, content: m.content };
  });
}

export interface ParseOptions {
  signal?: AbortSignal;
  now?: () => number;
}

/**
 * Cap on a frame whose blank-line boundary has not arrived yet. This is a FRAME
 * limit, not a guarantee that identical bytes behave identically: a legitimate
 * frame larger than this fails however the bytes are chunked, because the residual
 * *is* the frame. It is deliberately generous because a whole completion can
 * arrive as one frame (the local gateway buffers and flushes in bursts, and
 * `max_tokens` can be 384k). It catches a missing boundary, and it is checked only
 * after complete frames are drained, so a large burst of complete frames cannot
 * trip it. Note `buf.length` counts UTF-16 units, not bytes.
 */
export const MAX_SSE_BUFFER = 8 * 1024 * 1024;

/** Split a byte/text stream into SSE frames. Pure: no network, no clock except `now`. */
export async function parseSSE(
  source: AsyncIterable<Uint8Array | string>,
  hooks: StreamHooks = {},
  opts: ParseOptions = {},
): Promise<StreamResult> {
  const now = opts.now ?? (() => Date.now());
  const decoder = new TextDecoder();
  const result: StreamResult = {
    content: "",
    reasoning: "",
    toolCalls: [],
    usage: null,
    stopReason: "",
    model: null,
    firstTokenAt: null,
    firstTokenKind: null,
    deltas: 0,
    chars: 0,
    terminated: false,
    aborted: false,
  };
  const byIndex = new Map<number, WireToolCall>();

  const emit = (delta: StreamDelta): void => {
    result.deltas += 1;
    result.chars += delta.size;
    if (result.firstTokenAt === null && delta.size > 0) {
      result.firstTokenAt = delta.at;
      result.firstTokenKind = delta.type === "reasoning" ? "reasoning" : "text";
    }
    hooks.onDelta?.(delta);
  };

  const handleFrame = (frame: string): boolean => {
    const payload = frame
      .split("\n")
      .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (payload === "") return false;
    if (payload === "[DONE]") return true;
    let chunk: WireChunk;
    try {
      chunk = JSON.parse(payload) as WireChunk;
    } catch {
      return false; // a malformed frame is dropped, never fatal
    }
    applyChunk(chunk, result, byIndex, emit, now);
    return false;
  };

  let buf = "";
  let done = false;
  for await (const raw of source) {
    if (opts.signal?.aborted) {
      result.aborted = true;
      break;
    }
    buf +=
      typeof raw === "string" ? raw : decoder.decode(raw, { stream: true });
    for (;;) {
      const end = nextFrameEnd(buf);
      if (!end) break;
      const frame = buf.slice(0, end.index);
      buf = buf.slice(end.index + end.length);
      if (handleFrame(frame)) {
        done = true;
        result.terminated = true; // `[DONE]`
        break;
      }
    }
    if (done) break;
    // Checked AFTER draining, so only a residual with no boundary can trip it.
    if (buf.length > MAX_SSE_BUFFER)
      throw new ProviderError(
        `SSE frame exceeded ${MAX_SSE_BUFFER} bytes without a blank-line boundary`,
      );
  }
  if (!done && buf.trim() !== "" && !result.aborted) {
    // A `[DONE]` can arrive in an unterminated tail (no trailing blank line);
    // dropping this return value silently turns a finished stream into a failure.
    if (handleFrame(buf)) result.terminated = true;
  }

  result.toolCalls = [...byIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);
  return result;
}

interface WireChunk {
  model?: unknown;
  usage?: unknown;
  choices?: Array<{
    delta?: {
      content?: unknown;
      reasoning?: unknown;
      reasoning_details?: Array<{ text?: unknown }>;
      tool_calls?: Array<{
        index?: unknown;
        id?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      }>;
    };
    finish_reason?: unknown;
  }>;
}

function applyChunk(
  chunk: WireChunk,
  result: StreamResult,
  byIndex: Map<number, WireToolCall>,
  emit: (d: StreamDelta) => void,
  now: () => number,
): void {
  if (typeof chunk.model === "string" && chunk.model !== "")
    result.model = chunk.model;
  if (chunk.usage) result.usage = parseUsage(chunk.usage);
  const choice = chunk.choices?.[0];
  if (!choice) return;
  const delta = choice.delta;
  if (delta) {
    if (typeof delta.content === "string" && delta.content !== "") {
      result.content += delta.content;
      emit({
        type: "text",
        text: delta.content,
        index: 0,
        at: now(),
        size: delta.content.length,
      });
    }
    const reasoning =
      typeof delta.reasoning === "string" && delta.reasoning !== ""
        ? delta.reasoning
        : (delta.reasoning_details ?? [])
            .map((d) => (typeof d.text === "string" ? d.text : ""))
            .join("");
    if (reasoning !== "") {
      result.reasoning += reasoning;
      emit({
        type: "reasoning",
        text: reasoning,
        index: 0,
        at: now(),
        size: reasoning.length,
      });
    }
    for (const tc of delta.tool_calls ?? []) {
      const index = typeof tc.index === "number" ? tc.index : 0;
      let entry = byIndex.get(index);
      if (!entry) {
        entry = { id: "", name: "", args: "" };
        byIndex.set(index, entry);
      }
      if (typeof tc.id === "string" && tc.id !== "") entry.id = tc.id;
      if (typeof tc.function?.name === "string" && tc.function.name !== "")
        entry.name = tc.function.name;
      const fragment =
        typeof tc.function?.arguments === "string" ? tc.function.arguments : "";
      entry.args += fragment;
      emit({
        type: "tool_call",
        text: fragment,
        index,
        at: now(),
        size: fragment.length,
        ...(entry.id ? { id: entry.id } : {}),
        ...(entry.name && tc.function?.name === entry.name
          ? { name: entry.name }
          : {}),
      });
    }
  }
  if (typeof choice.finish_reason === "string" && choice.finish_reason !== "") {
    result.stopReason = choice.finish_reason;
    result.terminated = true;
  }
}

/** Reads both dialects and tolerates absence. */
export function parseUsage(raw: unknown): Usage {
  const u = (typeof raw === "object" && raw !== null ? raw : {}) as Record<
    string,
    unknown
  >;
  const details = asRecord(u.prompt_tokens_details);
  const completionDetails = asRecord(u.completion_tokens_details);
  const input = num(u.prompt_tokens);
  const output = num(u.completion_tokens);
  return {
    input,
    output,
    total: u.total_tokens === undefined ? input + output : num(u.total_tokens),
    cachedRead:
      details.cached_tokens === undefined
        ? num(u.cache_read_input_tokens)
        : num(details.cached_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
    reasoning: num(completionDetails.reasoning_tokens),
  };
}

function asRecord(x: unknown): Record<string, unknown> {
  return typeof x === "object" && x !== null
    ? (x as Record<string, unknown>)
    : {};
}
function num(x: unknown): number {
  return typeof x === "number" && Number.isFinite(x) ? x : 0;
}

function nextFrameEnd(buf: string): { index: number; length: number } | null {
  const lf = buf.indexOf("\n\n");
  const crlf = buf.indexOf("\r\n\r\n");
  if (lf < 0 && crlf < 0) return null;
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

export function createOpenAIProvider(cfg: OpenAIProviderConfig): Provider {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const base = cfg.baseUrl.replace(/\/+$/, "");
  return {
    id: "openai",
    // openai-completions has no breakpoint concept; the indices are computed and
    // reported anyway so the report is comparable across providers.
    supportsCacheBreakpoints: false,
    async stream(req: ProviderRequest, signal, hooks): Promise<StreamResult> {
      const body: Record<string, unknown> = {
        model: req.model,
        messages: toWireMessages(req.messages),
        max_tokens: req.maxTokens,
        stream: true,
      };
      if (req.tools?.length) {
        body.tools = req.tools.map((t) => ({ type: "function", function: t }));
      }
      const res = await fetchImpl(`${base}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new ProviderError(
          `provider ${res.status} ${res.statusText}: ${text.slice(0, 400)}`,
          res.status,
        );
      }
      if (!res.body) throw new ProviderError("provider returned no body");
      return parseSSE(readChunks(res.body), hooks, {
        ...(cfg.now ? { now: cfg.now } : {}),
        ...(signal ? { signal } : {}),
      });
    },
  };
}

export async function* readChunks(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    // Every early exit (abort, truncation, a throw downstream) leaves the body
    // un-drained otherwise, which leaks the connection until it times out.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Fixture-friendly helper: feed a whole SSE document as N-byte chunks. */
export async function* chunksOf(
  text: string,
  size = 64,
): AsyncGenerator<string> {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  for (let i = 0; i < bytes.length; i += size) {
    yield new TextDecoder().decode(bytes.slice(i, i + size));
  }
}
