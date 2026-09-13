/**
 * Render coalescing. Terminals are slow and a token stream is fast: no write
 * happens more often than the interval asked for, and a burst of deltas becomes
 * one write. The pending chunk always survives until it is written.
 */

export interface Coalescer {
  push(chunk: string): void;
  flush(): void;
  /** Flush and stop scheduling. */
  stop(): void;
  pending(): number;
}

export interface CoalescerOptions {
  minIntervalMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export function createCoalescer(
  write: (text: string) => void,
  options: CoalescerOptions = {},
): Coalescer {
  const interval = Math.max(0, options.minIntervalMs ?? 16);
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    options.clearTimer ??
    ((handle: unknown) =>
      clearTimeout(handle as Parameters<typeof clearTimeout>[0]));

  let buffer = "";
  let lastFlush = now();
  let timer: unknown = null;

  const flush = (): void => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    lastFlush = now();
    if (buffer === "") return;
    const text = buffer;
    buffer = "";
    write(text);
  };

  return {
    push(chunk: string): void {
      buffer += chunk;
      const elapsed = now() - lastFlush;
      if (elapsed >= interval) {
        flush();
        return;
      }
      if (timer === null) timer = setTimer(flush, interval - elapsed);
    },
    flush,
    stop(): void {
      flush();
    },
    pending(): number {
      return buffer.length;
    },
  };
}
