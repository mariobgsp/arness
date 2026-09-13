/**
 * vision-handoff — image description requests plus a model pick.
 *
 * Two tools (vision_describe, vision_model) and two commands (describe-image,
 * vision-model). Flags became config plus argv. File validation stays (10MB,
 * image types). The second-model call degrades honestly to an explicit
 * ok:false: v1 has no model-registry access, so analysis is deferred to v2
 * rather than faked. No foreign AI imports remain — node:fs only.
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

import type { ArnessHost } from "../../src/ext/types.ts";

const MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"];

function stateFile(cwd: string): string {
  return join(cwd, ".arness", "vision-model.json");
}

async function readPick(cwd: string): Promise<string | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(stateFile(cwd), "utf8"));
    const model = (raw as { model?: unknown }).model;
    return typeof model === "string" ? model : null;
  } catch {
    return null;
  }
}

async function writePick(cwd: string, model: string): Promise<void> {
  await mkdir(join(cwd, ".arness"), { recursive: true });
  await writeFile(
    stateFile(cwd),
    JSON.stringify({ model, at: new Date().toISOString() }),
  );
}

async function checkImage(path: string): Promise<string | null> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return `no such file: ${path}`;
  }
  if (size > MAX_BYTES)
    return `${path} is too large (${size} bytes, max ${MAX_BYTES})`;
  if (!IMAGE_EXTS.includes(extname(path).toLowerCase())) {
    return `${path} is not an image (${IMAGE_EXTS.join(", ")})`;
  }
  return null;
}

export default async function setup(host: ArnessHost): Promise<void> {
  const cwd = host.cwd;
  const cfg = host.config.get("vision");
  const cfgModel =
    typeof cfg === "object" &&
    cfg !== null &&
    !Array.isArray(cfg) &&
    typeof (cfg as Record<string, unknown>).model === "string"
      ? String((cfg as Record<string, unknown>).model)
      : null;

  async function describe(
    path: string,
  ): Promise<{ ok: boolean; text: string }> {
    const problem = await checkImage(path);
    if (problem) return { ok: false, text: problem };
    return {
      ok: false,
      text: "second-model deferred to v2: file is valid, analysis unavailable",
    };
  }

  host.registerTool({
    name: "vision_describe",
    description: "Validate an image file for later description.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    run: async (args) => {
      const r = await describe(String(args.path ?? ""));
      return { ok: r.ok, output: r.text };
    },
  });

  host.registerTool({
    name: "vision_model",
    description: "Show or set the vision model pick (persisted to local JSON).",
    parameters: {
      type: "object",
      properties: { model: { type: "string" } },
    },
    run: async (args) => {
      const model = args.model;
      if (model === undefined) {
        const cur = (await readPick(cwd)) ?? cfgModel ?? "(unset)";
        return { ok: true, output: `vision model: ${cur}` };
      }
      await writePick(cwd, String(model));
      return { ok: true, output: `vision model set to ${String(model)}` };
    },
  });

  host.registerCommand({
    name: "vision-model",
    description: "show or set the vision model: /vision-model [model]",
    handler: async (argv) => {
      if (argv.length === 0) {
        const cur = (await readPick(cwd)) ?? cfgModel ?? "(unset)";
        return { ok: true, text: `vision model: ${cur}` };
      }
      const model = String(argv[0]);
      await writePick(cwd, model);
      return { ok: true, text: `vision model set to ${model}` };
    },
  });

  host.registerCommand({
    name: "describe-image",
    description: "validate an image for description: /describe-image <path>",
    handler: async (argv) => {
      if (argv.length !== 1 || !argv[0])
        return { ok: false, text: "usage: /describe-image <path>" };
      const r = await describe(argv[0]);
      return { ok: r.ok, text: r.text };
    },
  });
}
