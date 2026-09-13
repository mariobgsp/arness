/** File tools: read, write, edit (exact-string replace). */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  errText,
  type Tool,
  type ToolContext,
  type ToolOutcome,
} from "./registry.ts";

const MAX_READ_LINES = 2000;

function resolvePath(ctx: ToolContext, p: string): string {
  return resolve(ctx.cwd, p);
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
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (err) {
        return { ok: false, output: `read failed: ${errText(err)}` };
      }
      const all = text.split("\n");
      const slice = all.slice(offset - 1, offset - 1 + limit);
      const width = String(offset + slice.length).length;
      const body = slice
        .map((line, i) => `${String(offset + i).padStart(width, " ")}| ${line}`)
        .join("\n");
      const truncated = slice.length < all.length - (offset - 1);
      return {
        ok: true,
        output: truncated
          ? `${body}\n... (${all.length - (offset - 1 + slice.length)} more lines)`
          : body,
        meta: { lines: slice.length, totalLines: all.length, truncated },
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
        await writeFile(path, content);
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
      const next = replaceAll
        ? text.split(old).join(replacement)
        : text.replace(old, replacement);
      try {
        await writeFile(path, next);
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
