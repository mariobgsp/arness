/**
 * token-rate — live tokens/s plus time-to-first-token.
 *
 * No tools. Stream and lifecycle events map onto the seven hooks; output is a
 * host.log line (a footer upgrade is deferred). The chars/4 figure comes from
 * the one shared constant in core/tokens, so this can never disagree with the
 * loop's own estimate. Status writes throttle to ~100ms.
 */

/**
 * Pinned blessed import: this is the ONE sanctioned core import outside the
 * host surface, because the plan requires a single chars/4 estimator everywhere
 * and a copy here would let the two numbers disagree. If core/tokens renames
 * this export, this extension fails closed at import (skipped with a warning),
 * never silently. Do not add further core imports.
 */
import { CHARS_PER_TOKEN } from "../../src/core/tokens.ts";

import type { ArnessHost } from "../../src/ext/types.ts";

const THROTTLE_MS = 100;

export default function setup(host: ArnessHost): void {
  let chars = 0;
  let startMs = 0;
  let firstMs: number | null = null;
  let lastLogMs = 0;

  function rate(atMs: number): string {
    const secs = Math.max(0.001, (atMs - startMs) / 1000);
    return `~${Math.round(chars / CHARS_PER_TOKEN / secs)} tok/s`;
  }

  host.on("turn_start", () => {
    chars = 0;
    startMs = Date.now();
    firstMs = null;
    lastLogMs = 0;
  });
  host.on("stream_delta", (p) => {
    const n = typeof p.chars === "number" ? p.chars : 0;
    const at = typeof p.atMs === "number" ? p.atMs : Date.now();
    chars += n;
    if (firstMs === null) firstMs = at;
    if (at - lastLogMs >= THROTTLE_MS) {
      lastLogMs = at;
      host.log(`token-rate: ${rate(at)} · ${chars} chars`);
    }
  });
  host.on("turn_end", () => {
    const now = Date.now();
    const ttft =
      firstMs === null ? "n/a" : `${Math.round(firstMs - startMs)}ms`;
    host.log(
      `token-rate: ~${Math.round(chars / CHARS_PER_TOKEN)} tok · ${rate(now)} · ttft ${ttft}`,
    );
  });
}
