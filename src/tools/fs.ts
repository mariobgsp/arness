/** File tools: read, write, edit (exact-string replace). */

import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

import {
  errText,
  type Tool,
  type ToolContext,
  type ToolOutcome,
} from "./registry.ts";

const MAX_READ_LINES = 2000;
/** Past this, `read` streams a line window instead of loading the whole file. */
const MAX_READ_BYTES = 8 * 1024 * 1024;

function resolvePath(ctx: ToolContext, p: string): string {
  return resolve(ctx.cwd, p);
}

/** Atomic replace: a sibling temp file then `rename`. A reader never sees a
 *  half-written file, and a failure leaves the original untouched. */
async function writeAtomic(path: string, content: string): Promise<void> {
  const mode = await stat(path)
    .then((s) => s.mode & 0o7777)
    .catch(() => null); // absent: normal umask default
  const tmp = `${path}.arness-tmp-${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tmp, content, mode === null ? {} : { mode });
    // `mode` at write time is masked by umask, so a 664 file would silently
    // become 644 on every edit. chmod after the write applies it as given.
    if (mode !== null) await chmod(tmp, mode);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Line window read by streaming. The RETURNED window is bounded in bytes; peak
 * memory is still one line, because splitting a line requires materializing it.
 */
async function readLineWindow(
  path: string,
  offset: number,
  limit: number,
): Promise<{ lines: string[]; total: number | null }> {
  const lines: string[] = [];
  let seen = 0;
  let bytes = 0;
  const stream = createReadStream(path, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      seen += 1;
      if (seen < offset) continue;
      // The window is bounded in BYTES as well as lines: a limit of 2000 lines
      // bounds nothing when the file is one 24 MB line. (readline must still
      // materialize that line once — inherent to line splitting — but the
      // returned window stays inside the cap.)
      const size = Buffer.byteLength(line) + 1;
      if (bytes + size > MAX_READ_BYTES && lines.length > 0)
        return { lines, total: null };
      bytes += size;
      // Slice by BYTES, then back off to a character boundary: cutting a buffer
      // mid-sequence decodes to U+FFFD, which the model can then copy back into an
      // edit and write corruption into the real file.
      if (size > MAX_READ_BYTES) {
        const raw = Buffer.from(line);
        let end = MAX_READ_BYTES;
        // 10xxxxxx marks a continuation byte, so its sequence began before `end`.
        while (end > 0 && ((raw[end] ?? 0) & 0xc0) === 0x80) end -= 1;
        lines.push(raw.subarray(0, end).toString("utf8"));
      } else {
        lines.push(line);
      }
      if (lines.length >= limit || bytes >= MAX_READ_BYTES)
        return { lines, total: null }; // no full scan
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { lines, total: seen };
}

export function readTool(): Tool {
  return {
    name: "read",
    description:
      "Read a text file, with line numbers. Use offset/limit for large files.",
    source: "core",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "file path, relative to the working directory",
        },
        offset: { type: "number", description: "1-based first line to read" },
        limit: {
          type: "number",
          description: "maximum number of lines to read",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async run(args, ctx): Promise<ToolOutcome> {
      const path = resolvePath(ctx, String(args.path));
      const offset =
        typeof args.offset === "number"
          ? Math.max(1, Math.trunc(args.offset))
          : 1;
      const limit =
        typeof args.limit === "number"
          ? Math.max(1, Math.trunc(args.limit))
          : MAX_READ_LINES;
      let slice: string[];
      let total: number | null;
      let truncated: boolean;
      const size = await stat(path)
        .then((s) => s.size)
        .catch(() => null);
      if (size !== null && size > MAX_READ_BYTES) {
        const window = await readLineWindow(path, offset, limit);
        slice = window.lines;
        total = window.total;
        truncated = total === null || total > offset - 1 + slice.length;
      } else {
        let text: string;
        try {
          text = await readFile(path, "utf8");
        } catch (err) {
          return { ok: false, output: `read failed: ${errText(err)}` };
        }
        const all = text.split("\n");
        slice = all.slice(offset - 1, offset - 1 + limit);
        total = all.length;
        truncated = slice.length < all.length - (offset - 1);
      }
      const width = String(offset + slice.length).length;
      const body = slice
        .map((line, i) => `${String(offset + i).padStart(width, " ")}| ${line}`)
        .join("\n");
      const more =
        total === null
          ? "more lines follow"
          : `${total - (offset - 1 + slice.length)} more lines`;
      return {
        ok: true,
        output: truncated ? `${body}\n... (${more})` : body,
        meta: { lines: slice.length, totalLines: total, truncated },
      };
    },
  };
}

export function writeTool(): Tool {
  return {
    name: "write",
    description:
      "Write a file, creating parent directories. Overwrites the whole file.",
    source: "core",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "file path, relative to the working directory",
        },
        content: { type: "string", description: "full file content" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    async run(args, ctx): Promise<ToolOutcome> {
      const path = resolvePath(ctx, String(args.path));
      const content = String(args.content ?? "");
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeAtomic(path, content);
      } catch (err) {
        return { ok: false, output: `write failed: ${errText(err)}` };
      }
      return {
        ok: true,
        output: `wrote ${content.length} chars to ${path}`,
        meta: { path, chars: content.length },
      };
    },
  };
}

export function editTool(): Tool {
  return {
    name: "edit",
    description:
      "Replace an exact string in a file. Fails when the string is missing or not unique.",
    source: "core",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "file path, relative to the working directory",
        },
        old: { type: "string", description: "exact text to replace" },
        new: { type: "string", description: "replacement text" },
        replaceAll: {
          type: "boolean",
          description:
            "replace every occurrence (default: first only, and it must be unique)",
        },
      },
      required: ["path", "old", "new"],
      additionalProperties: false,
    },
    async run(args, ctx): Promise<ToolOutcome> {
      const path = resolvePath(ctx, String(args.path));
      const old = String(args.old);
      const replacement = String(args.new);
      const replaceAll = args.replaceAll === true;
      if (old === "")
        return { ok: false, output: "edit failed: old string is empty" };
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (err) {
        return { ok: false, output: `edit failed: ${errText(err)}` };
      }
      const count = text.split(old).length - 1;
      if (count === 0)
        return {
          ok: false,
          output: "edit failed: old string not found in file",
        };
      if (count > 1 && !replaceAll) {
        return {
          ok: false,
          output: `edit failed: old string is not unique (${count} matches); pass replaceAll or add context`,
        };
      }
      // A replacement string is data, not a pattern: `$&`, `$'`, `` $` `` and
      // `$1` must land byte-literally, so the replacer is a function.
      const next = replaceAll
        ? text.split(old).join(replacement)
        : text.replace(old, () => replacement);
      try {
        await writeAtomic(path, next);
      } catch (err) {
        return { ok: false, output: `edit failed: ${errText(err)}` };
      }
      return {
        ok: true,
        output: `edited ${path} (${replaceAll ? count : 1} replacement${count === 1 ? "" : "s"})`,
        meta: { path, replaced: replaceAll ? count : 1 },
      };
    },
  };
}
