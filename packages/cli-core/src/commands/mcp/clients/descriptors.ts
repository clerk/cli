/**
 * Helpers for reading per-client server descriptors.
 */

import { isRecord } from "../../../startup/objects.ts";

/**
 * `extractUrl` for clients whose descriptor stores the URL under a single
 * string key (`url` for most, `httpUrl` for Gemini, `serverUrl` for Windsurf).
 */
export function urlField(key: string): (descriptor: unknown) => string | undefined {
  return (descriptor) => {
    if (!isRecord(descriptor)) return undefined;
    const value = (descriptor as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  };
}
