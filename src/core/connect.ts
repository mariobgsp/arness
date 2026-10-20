/**
 * `/connect <provider> [base-url]` — put a provider's key in the auth store,
 * read its live model list, and make one of those models the active one.
 *
 * Every OpenAI-compatible endpoint is the same three steps (bearer key, GET
 * /models, pick a model), so there is one code path and a preset table with a
 * row in it. `opencode-go` is the first row; any other endpoint is one extra
 * argument. The key is asked for on a masked prompt and never accepted as an
 * argument, because argv is world-readable in `ps` and lands in shell history.
 *
 * What it does NOT do: spend a token. Verifying that a key works is a real
 * completion, and a 200 from /models is weaker evidence than one that costs
 * money — several local routers answer /models without checking auth at all.
 * So the command reports what it proved (the endpoint answered, these are its
 * models) and leaves the first real turn as the proof that the key is good.
 */

import { saveConfigPatch, type ArnessConfig } from "./config.ts";
import { writeApiKey } from "./auth.ts";

/** Preset name -> base URL. The one place a provider is named. */
export const CONNECT_PRESETS: Record<string, string> = {
  "opencode-go": "http://127.0.0.1:20128/v1",
};

export class ConnectError extends Error {}

/** Text input from the front-end. `mask` keeps the typed characters off screen. */
export type Ask = (question: string, opts?: { mask?: boolean }) => Promise<string>;

export interface ConnectDeps {
  configDir: string;
  /** What is configured now, for the "already connected to" line. */
  current: Pick<ArnessConfig, "provider" | "baseUrl" | "model">;
  ask: Ask;
  /** Injected by the tests; the real one is global fetch. */
  fetchImpl?: typeof fetch;
}

export interface ModelsResult {
  models: string[];
  /** The status code, or 0 for a transport failure. */
  status: number;
  /** True when the endpoint answered without the key mattering. */
  unauthenticated?: boolean;
}

function stripPrefix(id: string): string {
  // Routre and friends answer with `provider/model`; arness stores the bare
  // model id, so a second provider can be added without rewriting every model.
  const i = id.indexOf("/");
  return i > 0 ? id.slice(i + 1) : id;
}

export async function fetchModels(
  baseUrl: string,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelsResult> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: key === "" ? {} : { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    // The message is about the endpoint, never about the key: an error string
    // that quoted the key would put it in a session log.
    throw new ConnectError(
      `cannot reach ${url}: ${err instanceof Error ? err.name : "transport error"}`,
    );
  }
  if (!res.ok) {
    const hint =
      res.status === 401 || res.status === 403
        ? "the endpoint rejected the key"
        : `HTTP ${res.status}`;
    throw new ConnectError(`${url} answered ${hint}`);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new ConnectError(`${url} did not answer JSON`);
  }
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) throw new ConnectError(`${url} has no model list`);
  const models = [
    ...new Set(
      data
        .map((m) => (typeof m === "string" ? m : (m as { id?: unknown })?.id))
        .filter((id): id is string => typeof id === "string" && id !== "")
        .map(stripPrefix),
    ),
  ].sort();
  if (models.length === 0) throw new ConnectError(`${url} listed no models`);
  return { models, status: res.status };
}

export function presetList(): string {
  return Object.keys(CONNECT_PRESETS)
    .sort()
    .map((name) => `  ${name}  ${CONNECT_PRESETS[name]}`)
    .join("\n");
}

/** `/connect` with no provider: what can be connected, and how. */
export function connectUsage(current: { provider: string; model: string }): string {
  return [
    `connected: ${current.provider} / ${current.model || "(no model)"}`,
    "usage: /connect <provider> [base-url]",
    "presets:",
    presetList(),
  ].join("\n");
}

export async function runConnect(
  args: string[],
  deps: ConnectDeps,
): Promise<string> {
  const name = args[0];
  if (name === undefined || name === "") return connectUsage(deps.current);

  const baseUrl = CONNECT_PRESETS[name] ?? args[1];
  if (baseUrl === undefined || baseUrl === "")
    throw new ConnectError(
      `unknown provider "${name}". Presets:\n${presetList()}\n` +
        `for any OpenAI-compatible endpoint: /connect <name> <base-url>`,
    );

  const key = (await deps.ask(`API key for ${name}: `, { mask: true })).trim();
  if (key === "") throw new ConnectError("no key given; nothing was changed");

  const doFetch = deps.fetchImpl ?? fetch;
  const { models } = await fetchModels(baseUrl, key, doFetch);

  const listed = models
    .map((m, i) => `  ${i + 1}. ${m}`)
    .join("\n");
  const answer = (
    await deps.ask(
      `${models.length} models at ${baseUrl}\n${listed}\nmodel to activate (number or name): `,
    )
  ).trim();
  const picked = pickModel(models, answer);
  if (picked === null)
    throw new ConnectError(
      `"${answer}" is not one of the ${models.length} models listed; nothing was changed`,
    );

  const authPath = await writeApiKey(deps.configDir, name, key);
  const cfgPath = await saveConfigPatch(deps.configDir, {
    provider: name,
    baseUrl,
    model: picked,
  });

  return [
    `connected ${name} -> ${baseUrl}`,
    `model: ${picked} (${models.length} available)`,
    `key: ${authPath} (0600)`,
    `config: ${cfgPath}`,
    "the next request uses this. A successful turn is what proves the key;",
    "some routers answer /models without checking auth.",
  ].join("\n");
}

/** Accepts a 1-based index or an exact model id. */
export function pickModel(models: string[], answer: string): string | null {
  if (answer === "") return null;
  if (/^\d+$/.test(answer)) {
    const i = Number(answer);
    return i >= 1 && i <= models.length ? (models[i - 1] ?? null) : null;
  }
  return models.includes(answer) ? answer : null;
}
