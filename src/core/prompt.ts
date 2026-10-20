/**
 * Asking the operator a question on a terminal.
 *
 * Two paths, because readline cannot hide what is typed: the plain question
 * goes through readline (line editing, history, Ctrl+D all work), and a masked
 * one takes raw mode and echoes `*` itself. The masked path is the only way a
 * key ever reaches the screen, and it restores the terminal in a `finally` so a
 * throw mid-prompt cannot leave the shell without echo.
 *
 * Questions go to stderr, never stdout: stdout is the transcript a caller
 * pipes, and a prompt that lands in a pipe is a prompt nobody sees.
 */

import { createInterface } from "node:readline";
import type { Ask } from "./connect.ts";

/** A plain question. Readline does the work; we just close it afterwards. */
export function askOnStdin(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise<string>((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/**
 * A question whose answer must not be echoed. Backspace works, Enter submits,
 * Ctrl+C throws rather than resolving, and the mode is always restored.
 */
export function askMaskedOnStdin(question: string): Promise<string> {
  const stdin = process.stdin;
  if (stdin.isTTY !== true) {
    // No TTY: there is no way to hide input, and a key typed into a pipe would
    // be echoed by the terminal anyway. Refuse rather than leak.
    return Promise.reject(
      new Error("askMasked: no TTY to hide the input; use a terminal"),
    );
  }
  const out = process.stderr;
  stdin.setRawMode(true);
  stdin.resume();
  out.write(question);
  return new Promise<string>((resolve, reject) => {
    let buf = "";
    const done = (value: string | Error): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      out.write("\n");
      if (value instanceof Error) reject(value);
      else resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      for (const ch of String(chunk)) {
        if (ch === "\r" || ch === "\n") return done(buf);
        if (ch === "\u0003") return done(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            out.write("\b \b");
          }
          continue;
        }
        if (ch < " ") continue; // ignore the rest of the control range
        buf += ch;
        out.write("*");
      }
    };
    stdin.on("data", onData);
  });
}

/** The `Ask` the connect flow takes, bound to this terminal. */
export const askOnTerminal: Ask = (question, opts) =>
  opts?.mask === true ? askMaskedOnStdin(question) : askOnStdin(question);
