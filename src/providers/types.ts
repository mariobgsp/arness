/**
 * Wire-neutral provider contract. A provider knows messages, tools and a limit;
 * it knows nothing about events, branches or the optimizer's stages.
 */

import type { Msg } from "../core/context.ts";

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema subset, hand-written by the tool registry. */
  parameters: Record<string, unknown>;
}

export interface WireToolCall {
  id: string;
  name: string;
  /** Raw JSON string; fragments are concatenated in stream order. */
  args: string;
}

/** Hybrid on the wire: openai-shaped and anthropic-shaped fields in the same
 *  object. Absent fields read as 0, never as a guess. */
export interface Usage {
  input: number;
  output: number;
  total: number;
  cachedRead: number;
  cacheWrite: number;
  reasoning: number;
}

export interface StreamDelta {
  type: "reasoning" | "text" | "tool_call";
  /** The fragment, not the accumulated text. */
  text: string;
  /** Tool-call index; 0 for text and reasoning. */
  index: number;
  id?: string;
  name?: string;
  /** Epoch ms when the fragment was seen — the token-rate clock. */
  at: number;
  /** Fragment size in characters, so callers get per-delta sizes without measuring. */
  size: number;
}

export interface StreamHooks {
  onDelta?(delta: StreamDelta): void;
}

export interface ProviderRequest {
  model: string;
  messages: Msg[];
  tools?: ToolSpec[];
  maxTokens: number;
  stream: boolean;
  /** Start-relative indices. A provider that cannot use them ignores them. */
  cacheBreakpoints?: number[];
}

export interface StreamResult {
  content: string;
  /** `delta.reasoning` — a separate field on this wire, never inside content. */
  reasoning: string;
  toolCalls: WireToolCall[];
  usage: Usage | null;
  stopReason: string;
  /** Informational only. The echoed model can change mid-stream, so it is
   *  never a cache key and never trusted for routing. */
  model: string | null;
  firstTokenAt: number | null;
  firstTokenKind: "reasoning" | "text" | null;
  deltas: number;
  chars: number;
  /** True only when the stream ended on its own terms: `[DONE]` or a
   *  `finish_reason`. EOF without either is a truncated stream, and partial
   *  content must not be mistaken for a finished turn. */
  terminated: boolean;
  aborted: boolean;
}

export interface Provider {
  id: string;
  /** Whether the wire honours cache breakpoints at all. */
  supportsCacheBreakpoints: boolean;
  stream(
    req: ProviderRequest,
    signal: AbortSignal | undefined,
    hooks: StreamHooks,
  ): Promise<StreamResult>;
}

export class ProviderError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    total: 0,
    cachedRead: 0,
    cacheWrite: 0,
    reasoning: 0,
  };
}

export function emptyStreamResult(): StreamResult {
  return {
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
}
