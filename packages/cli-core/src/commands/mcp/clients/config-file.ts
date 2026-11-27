/**
 * Parsing and editing MCP client config documents, without the file I/O
 * around them (that lives in the `McpClients` service).
 *
 * Known limitation: JSON reads use strict `JSON.parse`, so a hand-edited
 * config with comments (JSONC) fails to read, and JSON writes re-serialize the
 * whole document, so any custom formatting is normalized away. Accepted
 * because the client owns its file: the clients we write for document plain
 * JSON, and the JSONC-tolerant ones (VS Code) delegate writes to their own CLI
 * wherever possible.
 *
 * TOML and YAML documents are never re-serialized: that would destroy the
 * comments and formatting in a user's hand-maintained `config.toml` or
 * `config.yaml`. The one TOML write we make is {@link appendTomlTable}, a
 * text append that leaves every existing byte in place.
 */

import { Effect } from "effect";
import { ERROR_CODE, errorMessage } from "../../../startup/errors.ts";
import { McpError } from "../../../lib/errors.ts";
import { isRecord } from "../../../startup/objects.ts";
import type { ConfigFormat, ConfigRecord } from "./types.ts";

/** An MCP_CLIENT_CONFIG_INVALID failure. */
export const configInvalid = (message: string) =>
  new McpError({ message, code: ERROR_CODE.MCP_CLIENT_CONFIG_INVALID });

const FORMATS: Record<ConfigFormat, { name: string; shape: string; parse(text: string): unknown }> =
  {
    json: { name: "JSON", shape: "JSON object", parse: (text) => JSON.parse(text) as unknown },
    // A valid TOML document is always a table, so the shape guard can only
    // fire on a future parser swap — kept anyway for the shared contract.
    toml: { name: "TOML", shape: "TOML table", parse: (text) => Bun.TOML.parse(text) },
    yaml: { name: "YAML", shape: "YAML mapping", parse: (text) => Bun.YAML.parse(text) },
  };

/**
 * Parse a config file's text with its format's parser, guarding that the top
 * level is a map. An empty file reads as `{}`; parse and shape failures are
 * MCP_CLIENT_CONFIG_INVALID.
 */
export function parseConfig(
  format: ConfigFormat,
  path: string,
  text: string,
): Effect.Effect<ConfigRecord, McpError> {
  if (text.trim().length === 0) return Effect.succeed({});
  const { name, shape, parse } = FORMATS[format];
  return Effect.try({
    try: () => parse(text),
    catch: (error) => configInvalid(`Could not parse ${path} as ${name}: ${errorMessage(error)}`),
  }).pipe(
    Effect.filterOrFail(isRecord, () => configInvalid(`Config at ${path} is not a ${shape}`)),
    Effect.map((parsed) => parsed as ConfigRecord),
  );
}

/** A JSON config's text: stable 2-space formatting with a trailing newline. */
export function serializeJsonConfig(config: ConfigRecord): string {
  return JSON.stringify(config, null, 2) + "\n";
}

/**
 * Walk `topKey` down to the server map, validating each level is an object
 * (or absent → `{}`). A non-object level is MCP_CLIENT_CONFIG_INVALID.
 */
export function serverMap(
  config: ConfigRecord,
  topKey: readonly string[],
  configPath: string,
): Effect.Effect<Record<string, unknown>, McpError> {
  let node: Record<string, unknown> = config;
  for (const key of topKey) {
    const existing = node[key];
    if (existing === undefined) {
      node = {};
      continue;
    }
    if (!isRecord(existing)) {
      return Effect.fail(configInvalid(`"${key}" in ${configPath} is not an object`));
    }
    node = existing as Record<string, unknown>;
  }
  return Effect.succeed(node);
}

/** Own-property check, so an entry named like an `Object` prototype member isn't seen as present. */
export function hasServer(servers: Record<string, unknown>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(servers, name);
}

/**
 * Rebuild `config` with the server map replaced at `path`, preserving sibling
 * keys at every level. An empty map is pruned, along with any ancestor object
 * the pruning left empty — so removing the last entry never strands
 * `{ "mcp": { "servers": {} } }` husks.
 */
export function withServerMap(
  config: ConfigRecord,
  path: readonly [string, ...string[]],
  servers: Record<string, unknown>,
): ConfigRecord {
  const [head, ...rest] = path;
  let value: Record<string, unknown>;
  if (rest.length === 0) {
    value = servers;
  } else {
    const child = config[head];
    // `rest` is non-empty here (length checked above); TS can't carry
    // tuple-ness through a rest spread, so re-assert what the guard proved.
    value = withServerMap(isRecord(child) ? child : {}, rest as [string, ...string[]], servers);
  }
  if (Object.keys(value).length === 0) {
    const { [head]: _dropped, ...remaining } = config;
    return remaining;
  }
  return { ...config, [head]: value };
}

// Bare TOML keys: ASCII letters, digits, `_` and `-`. `resolveName`'s
// allowlist is a subset, so entry names never need quoting.
const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/**
 * `existing` TOML text with a `[a.b.c]` table of string values appended.
 * Existing content is preserved byte-for-byte. The combined document is
 * parsed before it is returned, so a table that already exists (TOML forbids
 * redefining one) or a corrupt file fails as MCP_CLIENT_CONFIG_INVALID and
 * nothing is written.
 */
export function appendTomlTable(
  existing: string,
  path: string,
  table: readonly string[],
  values: Readonly<Record<string, string>>,
): Effect.Effect<string, McpError> {
  const keys = [...table, ...Object.keys(values)];
  const invalid = keys.find((key) => !BARE_KEY.test(key));
  if (invalid !== undefined) {
    return Effect.fail(configInvalid(`Refusing to write TOML key "${invalid}" to ${path}.`));
  }
  // JSON string escapes are a subset of TOML basic-string escapes, so a
  // JSON-encoded string is a valid TOML string.
  const block = [
    `[${table.join(".")}]`,
    ...Object.entries(values).map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
  ].join("\n");
  const separator = existing.length === 0 ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  const next = `${existing}${separator}${block}\n`;
  return Effect.try({
    try: () => Bun.TOML.parse(next),
    catch: (error) =>
      configInvalid(`Could not add [${table.join(".")}] to ${path}: ${errorMessage(error)}`),
  }).pipe(Effect.as(next));
}
