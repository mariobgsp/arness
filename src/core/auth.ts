/**
 * Secrets, kept out of arness.json.
 *
 * One file, `<configDir>/auth.json`, mode 0600, holding `{ "<provider>": "<key>" }`.
 * arness.json is the file people paste into issues and back up; a provider key
 * does not belong in it. Written through a temp file and renamed, so an
 * interrupted write can never leave a half-written key file, and chmod'ed after
 * every write so an existing file with loose permissions is tightened rather
 * than trusted.
 *
 * Precedence is env over file (`ARNESS_API_KEY` still wins, which is what a
 * one-off shell or a CI job wants), and `/connect` writes here.
 */

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type AuthFile = Record<string, string>;

export function authPath(configDir: string): string {
  return join(configDir, "auth.json");
}

/** Never throws: a missing or unparseable store is "no keys", not a crash. */
export async function readAuth(configDir: string): Promise<AuthFile> {
  let text: string;
  try {
    text = await readFile(authPath(configDir), "utf8");
  } catch {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object") return {};
    const out: AuthFile = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>))
      if (typeof v === "string" && v !== "" && k !== "") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

export async function readApiKey(
  configDir: string,
  provider: string,
): Promise<string> {
  return (await readAuth(configDir))[provider] ?? "";
}

/**
 * Store one provider's key. Returns the path so the caller can name it in its
 * output. The key is never logged, echoed, or included in an error message.
 */
export async function writeApiKey(
  configDir: string,
  provider: string,
  key: string,
): Promise<string> {
  if (provider === "") throw new Error("writeApiKey: empty provider name");
  if (key === "") throw new Error("writeApiKey: empty key");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const auth = await readAuth(configDir);
  auth[provider] = key;
  const path = authPath(configDir);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
  // rename keeps the temp file's mode, but a pre-existing path can predate this
  // code, so tighten unconditionally rather than assuming.
  await chmod(path, 0o600);
  return path;
}
