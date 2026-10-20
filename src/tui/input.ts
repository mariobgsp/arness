/**
 * Single-line input buffer + keypress mapping. History is in-memory only.
 * Multiline: `Ctrl+J` or `\`+Enter inserts `\n`, sent as one prompt.
 */

export type KeyAction =
  | { kind: "insert"; text: string }
  | { kind: "submit" }
  | { kind: "newline" }
  | { kind: "abort" }
  | { kind: "quit" }
  | { kind: "eof" }
  | { kind: "spacing" }
  | { kind: "togglePanel" }
  | { kind: "history"; dir: 1 | -1 }
  | { kind: "move"; dir: 1 | -1 }
  | { kind: "home" }
  | { kind: "end" }
  | { kind: "backspace" }
  | { kind: "killToEnd" }
  | { kind: "killToStart" }
  | { kind: "killWord" }
  | { kind: "noop" };

export interface Keypress {
  name?: string;
  ctrl?: boolean;
  sequence?: string;
}

export function keyToAction(key: Keypress): KeyAction {
  if (key.ctrl) {
    switch (key.name) {
      case "c":
        return { kind: "quit" }; // first press aborts, second within 800ms quits (tui.ts)
      case "d":
        return { kind: "eof" };
      case "l":
        return { kind: "spacing" };
      case "t":
        return { kind: "togglePanel" };
      case "a":
        return { kind: "home" };
      case "e":
        return { kind: "end" };
      case "k":
        return { kind: "killToEnd" };
      case "u":
        return { kind: "killToStart" };
      case "w":
        return { kind: "killWord" };
      case "j":
        return { kind: "newline" };
      default:
        return { kind: "noop" };
    }
  }
  switch (key.name) {
    case "return":
    case "enter":
      // Real terminals send \r (named "return") in raw mode; pipes and cooked
      // input deliver \n (named "enter"). Both submit.
      return { kind: "submit" };
    case "escape":
      return { kind: "abort" };
    case "up":
      return { kind: "history", dir: -1 };
    case "down":
      return { kind: "history", dir: 1 };
    case "left":
      return { kind: "move", dir: -1 };
    case "right":
      return { kind: "move", dir: 1 };
    case "home":
      return { kind: "home" };
    case "end":
      return { kind: "end" };
    case "backspace":
      return { kind: "backspace" };
    case "pageup":
    case "pagedown":
      return { kind: "noop" }; // native scrollback owns scroll
    default:
      break;
  }
  if (typeof key.sequence === "string" && key.sequence.length > 0)
    return { kind: "insert", text: key.sequence };
  return { kind: "noop" };
}

export class LineBuffer {
  #chars: string[] = [];
  #cursor = 0;
  #history: string[] = [];
  #histIndex = -1; // -1: current draft
  #draft = "";

  get value(): string {
    return this.#chars.join("");
  }

  get cursor(): number {
    return this.#cursor;
  }

  apply(action: KeyAction): "submit" | "newline" | null {
    switch (action.kind) {
      case "insert":
        this.#chars.splice(this.#cursor, 0, ...action.text);
        this.#cursor += action.text.length;
        this.#histIndex = -1;
        return null;
      case "newline":
        this.#chars.splice(this.#cursor, 0, "\n");
        this.#cursor += 1;
        return null;
      case "backspace":
        if (this.#cursor > 0) {
          this.#chars.splice(this.#cursor - 1, 1);
          this.#cursor -= 1;
        }
        return null;
      case "move":
        this.#cursor = Math.min(
          this.#chars.length,
          Math.max(0, this.#cursor + action.dir),
        );
        return null;
      case "home":
        this.#cursor = 0;
        return null;
      case "end":
        this.#cursor = this.#chars.length;
        return null;
      case "killToEnd":
        this.#chars.splice(this.#cursor);
        return null;
      case "killToStart":
        this.#chars.splice(0, this.#cursor);
        this.#cursor = 0;
        return null;
      case "killWord": {
        let i = this.#cursor;
        while (i > 0 && this.#chars[i - 1] === " ") i -= 1;
        while (i > 0 && this.#chars[i - 1] !== " ") i -= 1;
        this.#chars.splice(i, this.#cursor - i);
        this.#cursor = i;
        return null;
      }
      case "history": {
        if (this.#history.length === 0) return null;
        if (this.#histIndex === -1) this.#draft = this.value;
        const next =
          this.#histIndex === -1
            ? action.dir === -1
              ? this.#history.length - 1
              : -1
            : this.#histIndex + action.dir;
        if (next < -1 || next >= this.#history.length) return null;
        this.#histIndex = next;
        const text = next === -1 ? this.#draft : (this.#history[next] ?? "");
        this.#chars = [...text];
        this.#cursor = this.#chars.length;
        return null;
      }
      case "submit":
        return "submit";
      default:
        return null;
    }
  }

  /** Backslash-Enter: a trailing `\` turns submit into a newline insert. */
  submitOrNewline(): "submit" | "newline" {
    if (this.#chars[this.#cursor - 1] === "\\") {
      this.#chars.splice(this.#cursor - 1, 1);
      this.#cursor -= 1;
      this.apply({ kind: "newline" });
      return "newline";
    }
    return "submit";
  }

  commit(): string {
    const text = this.value;
    if (text !== "" && this.#history[this.#history.length - 1] !== text)
      this.#history.push(text);
    this.#chars = [];
    this.#cursor = 0;
    this.#histIndex = -1;
    this.#draft = "";
    return text;
  }

  clear(): void {
    this.#chars = [];
    this.#cursor = 0;
    this.#histIndex = -1;
    this.#draft = "";
  }
}
