/** Search tools: grep (content), find (paths by glob), ls (one directory). */

import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

import {
  errText,
  type Tool,
  type ToolContext,
  type ToolOutcome,
} from "./registry.ts";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".cache",
  "dist",
  "build",
  ".arness",
  "state",
  "sessions",
  "__pycache__",
  ".venv",
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;

interface WalkOptions {
  maxEntries?: number;
  signal?: AbortSignal;
}

export async function* walkFiles(
  root: string,
  opts: WalkOptions = {},
): AsyncGenerator<string> {
  const max = opts.maxEntries ?? 20_000;
  let seen = 0;
  const stack = [root];
  while (stack.length > 0) {
    if (opts.signal?.aborted) return;
    const dir = stack.pop();
    if (!dir) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable directory: skip, never fatal
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith("."))
          continue;
        stack.push(full);
      } else if (entry.isFile()) {
        seen += 1;
        if (seen > max) return;
        yield full;
      }
    }
  }
}

/** Small glob: `**` crosses path separators, `*` and `?` do not. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i] ?? "";
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") i += 1;
        out += "(?:.*/)?";
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if ("\\^$+.()|{}[]".includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  return new RegExp(`^${out}$`);
}

function rel(ctx: ToolContext, path: string): string {
  const r = relative(ctx.cwd, path);
  return r === "" ? "." : r;
}

export function grepTool(): Tool {
  return {
    name: "grep",
    description:
      "Search file contents with a regular expression. Returns path:line:text.",
    source: "core",
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "JavaScript regular expression",
        },
        path: {
          type: "string",
          description:
            "file or directory to search (default: working directory)",
        },
        glob: {
          type: "string",
          description: "only search paths matching this glob, e.g. **/*.ts",
        },
        ignoreCase: { type: "boolean" },
        maxResults: { type: "number" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    async run(args, ctx): Promise<ToolOutcome> {
      let re: RegExp;
      try {
        re = new RegExp(
          String(args.pattern),
          args.ignoreCase === true ? "i" : "",
        );
      } catch (err) {
        return {
          ok: false,
          output: `grep failed: bad pattern (${errText(err)})`,
        };
      }
      const root = resolve(
        ctx.cwd,
        typeof args.path === "string" ? args.path : ".",
      );
      const maxResults =
        typeof args.maxResults === "number"
          ? Math.max(1, Math.trunc(args.maxResults))
          : 100;
      const glob =
        typeof args.glob === "string" && args.glob !== ""
          ? globToRegExp(args.glob)
          : null;
      const hits: string[] = [];
      let files = 0;
      let truncated = false;
      for await (const file of walkFiles(root, {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })) {
        if (
          glob &&
          !glob.test(rel(ctx, file)) &&
          !glob.test(file.split("/").pop() ?? "")
        )
          continue;
        let info;
        try {
          info = await stat(file);
        } catch {
          continue;
        }
        if (info.size > MAX_FILE_BYTES) continue;
        let text: string;
        try {
          text = await readFile(file, "utf8");
        } catch {
          continue;
        }
        if (text.includes("\u0000")) continue; // binary
        files += 1;
        const lines = text.split("\n");
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? "";
          if (!re.test(line)) continue;
          hits.push(`${rel(ctx, file)}:${i + 1}:${line}`);
          if (hits.length >= maxResults) {
            truncated = true;
            break;
          }
        }
        if (truncated) break;
      }
      return {
        ok: true,
        output: hits.length === 0 ? "no matches" : hits.join("\n"),
        meta: { matches: hits.length, files, truncated },
      };
    },
  };
}

export function findTool(): Tool {
  return {
    name: "find",
    description: "Find files by glob pattern, e.g. **/*.test.ts.",
    source: "core",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "glob pattern" },
        path: {
          type: "string",
          description: "directory to search (default: working directory)",
        },
        maxResults: { type: "number" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    async run(args, ctx): Promise<ToolOutcome> {
      const glob = globToRegExp(String(args.pattern));
      const root = resolve(
        ctx.cwd,
        typeof args.path === "string" ? args.path : ".",
      );
      const maxResults =
        typeof args.maxResults === "number"
          ? Math.max(1, Math.trunc(args.maxResults))
          : 200;
      const hits: string[] = [];
      for await (const file of walkFiles(root, {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })) {
        const r = rel(ctx, file);
        if (glob.test(r) || glob.test(file.split("/").pop() ?? ""))
          hits.push(r);
        if (hits.length >= maxResults) break;
      }
      hits.sort();
      return {
        ok: true,
        output: hits.length === 0 ? "no matches" : hits.join("\n"),
        meta: { matches: hits.length, truncated: hits.length >= maxResults },
      };
    },
  };
}

export function lsTool(): Tool {
  return {
    name: "ls",
    description: "List a directory. Directories are suffixed with /.",
    source: "core",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "directory (default: working directory)",
        },
        all: { type: "boolean", description: "include dotfiles" },
      },
      additionalProperties: false,
    },
    async run(args, ctx): Promise<ToolOutcome> {
      const path = resolve(
        ctx.cwd,
        typeof args.path === "string" && args.path !== "" ? args.path : ".",
      );
      let entries;
      try {
        entries = await readdir(path, { withFileTypes: true });
      } catch (err) {
        return { ok: false, output: `ls failed: ${errText(err)}` };
      }
      const names = entries
        .filter((e) => args.all === true || !e.name.startsWith("."))
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort();
      return {
        ok: true,
        output: names.length === 0 ? "(empty)" : names.join("\n"),
        meta: { path, entries: names.length },
      };
    },
  };
}
