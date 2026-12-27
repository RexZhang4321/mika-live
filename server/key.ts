/**
 * Your OpenAI key.
 *
 * You paste it into the page once. The page hands it to this server, which
 * checks it with OpenAI and saves it in .env, a file Git ignores. After that it
 * only leaves this process in requests to OpenAI. It's never logged, and never
 * sent back to the page.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import OpenAI from "openai";
import type { KeySource } from "../shared/protocol.ts";

/** Every call needs this model, so a key is only good if it can use it. */
export const VOICE_MODEL = "gpt-live-1.2";

const FILE = fileURLToPath(new URL("../.env", import.meta.url));
const KEY_LINE = /^[ \t]*(export[ \t]+)?OPENAI_API_KEY[ \t]*=.*(\r?\n|$)/gm;

/** The key saved for this app wins over one set for the whole computer. */
export function findKey(file = FILE, environment = process.env): { value: string; source: KeySource } | undefined {
  const saved = existsSync(file) && parseEnv(readFileSync(file, "utf8")).OPENAI_API_KEY?.trim();
  if (saved) return { value: saved, source: ".env" };
  const set = environment.OPENAI_API_KEY?.trim();
  return set ? { value: set, source: "OPENAI_API_KEY" } : undefined;
}

/** Throws unless this key can make calls. Looking up a model is free. */
export async function checkKey(value: string): Promise<void> {
  if (!/^sk-[\w-]{20,}$/.test(value)) throw new Error("That doesn't look like an OpenAI key. They start with sk- and have no spaces.");
  try {
    await new OpenAI({ apiKey: value, maxRetries: 1, timeout: 10_000 }).models.retrieve(VOICE_MODEL);
  } catch (error) {
    // A restricted key may not be allowed to look models up. Its first call will show whether it works.
    if (!(error instanceof OpenAI.APIError && /missing scopes/i.test(error.message))) throw error;
  }
}

/** Puts the key in .env, in place of any key already there. The rest of the file stays as it is. */
export function saveKey(value: string, file = FILE): void {
  const rest = existsSync(file) ? readFileSync(file, "utf8").replace(KEY_LINE, "") : "";
  writeFileSync(file, `${rest}${rest && !rest.endsWith("\n") ? "\n" : ""}OPENAI_API_KEY=${value}\n`, { mode: 0o600 });
  chmodSync(file, 0o600); // In case the file was already there and others could read it.
}

/** What went wrong, for the page. OpenAI's own messages can quote part of the key, so they stay here. */
export function explain(error: unknown, model = VOICE_MODEL): string {
  if (error instanceof OpenAI.AuthenticationError) return "OpenAI rejected this key. Check that you copied all of it, or create a new one.";
  if (error instanceof OpenAI.RateLimitError) return "This key is out of credit or has reached a limit. Check billing and limits on platform.openai.com, then try again.";
  if (error instanceof OpenAI.PermissionDeniedError || error instanceof OpenAI.NotFoundError) return `This key can't use ${model}. Check its project's model access on platform.openai.com, or use another key.`;
  if (error instanceof OpenAI.APIConnectionError) return "Couldn't reach OpenAI. Check your internet connection, then try again.";
  if (error instanceof OpenAI.APIError) return `OpenAI ran into a problem${error.status ? ` (${error.status}${error.code ? `, ${error.code}` : ""})` : ""}. Try again in a moment.`;
  return error instanceof Error ? error.message : String(error);
}
