/**
 * Shared types for MCP client integrations.
 *
 * Each supported MCP client (Claude Code, Cursor, GitHub Copilot, Windsurf,
 * Gemini, Codex, opencode, OpenClaw, Warp, Hermes, fx) is an
 * {@link McpClient} describing its config file format and, for clients that
 * ship one, the CLI that registers the `clerk` server entry.
 */

import type { McpPaths } from "./paths.ts";

export type ClientId =
  | "claude"
  | "cursor"
  | "vscode"
  | "windsurf"
  | "gemini"
  | "codex"
  | "opencode"
  | "openclaw"
  | "warp"
  | "hermes"
  | "fx";

/**
 * Per-client manual setup instructions for the Clerk MCP server. Attached as
 * `docsUrl` to MCP errors so a user whose client we can't drive (missing CLI,
 * failing CLI, nothing detected) always has the manual path.
 */
export const MCP_DOCS_URL = "https://clerk.com/docs/guides/ai/mcp/clerk-mcp-server";

/** All supported clients register at user (global) scope today. */
export type Scope = "user";

export interface McpServerEntry {
  /** Entry name (key under `mcpServers` / `servers`). Default: `clerk`. */
  name: string;
  /** Remote MCP endpoint. */
  url: string;
}

/**
 * Install always converges to the desired entry (overwriting whatever was
 * there), so success has a single state. Failures reject and are settled
 * per-client by the callers.
 */
export type UpsertResult = { client: ClientId; configPath: string; status: "installed" };

export interface RemoveResult {
  client: ClientId;
  configPath: string;
  removed: boolean;
}

export interface ListEntry {
  client: ClientId;
  configPath: string;
  name: string;
  url: string;
  /**
   * A clerk 3.x `clerk mcp run` bridge entry. The bridge was removed in 4.0,
   * so the entry no longer connects; `clerk mcp install` replaces it.
   */
  legacy: boolean;
}

/** A client config's on-disk format. */
export type ConfigFormat = "json" | "toml" | "yaml";

/** A parsed client config document. */
export interface ConfigRecord {
  [key: string]: unknown;
}

/**
 * The client's config file: where it lives, how it's stored, and how a URL
 * entry is spelled in it.
 *
 * Every supported client shares the same upsert/remove/list shape — a config
 * file with a top-level map whose keys are server names and whose values are
 * per-client server descriptors. The differences are the serialization format
 * (JSON for most clients, TOML for Codex, YAML for Hermes), the top-level key
 * name (`mcpServers` vs `servers` vs `mcp_servers`) and the URL descriptor
 * encoding (Cursor's bare `{ url }` vs VS Code's `{ type: "http", url }` vs
 * Gemini's `httpUrl` vs Windsurf's `serverUrl` vs opencode's
 * `{ type: "remote", url }`).
 */
export interface ClientConfigSpec {
  format: ConfigFormat;
  path(paths: McpPaths): string;
  /** Key path (non-empty) under which entries live; most clients use a single top-level key. */
  topKey: readonly [string, ...string[]];
  /** Encode the per-client server descriptor for this URL. */
  encode(url: string): Record<string, unknown>;
  /** Extract a URL back out of a server descriptor (for `list`). Returns undefined when the shape doesn't match. */
  extractUrl(descriptor: unknown): string | undefined;
  /**
   * Normalize a freshly-read config before the server map is walked. Lets a
   * client fold a legacy or alias form into its canonical shape (fx accepts
   * `mcpServers` as an alias for `mcp`) so reads see every entry and writes
   * persist the canonical form. Must return a new object when it changes
   * anything.
   */
  normalize?(config: ConfigRecord): ConfigRecord;
  /**
   * Whether we rewrite this file ourselves. Only JSON configs can be; for the
   * rest (and JSON configs whose CLI owns every mutation) a write is refused,
   * so they only power `list`/`doctor`/presence reads.
   */
  writable: boolean;
}

/**
 * Registration delegated to the client's own CLI, which keeps each client the
 * owner of its config format (and of concurrent-write safety); the config
 * file stays ours to read.
 */
export interface ClientCliSpec {
  /** Binary name resolved on PATH (`claude`, `gemini`, `codex`, `code`, `openclaw`, `hermes`). */
  binary: string;
  /** Appended to the not-found error: how to get the binary onto PATH. */
  installHint: string;
  /**
   * CLI argv (after the binary) that registers the entry. Omit when that
   * CLI's add has side effects we can't run headless (Codex's starts a
   * blocking browser OAuth login): the entry's table is then appended to the
   * TOML config directly.
   */
  addArgs?(entry: McpServerEntry): string[];
  /** CLI argv (after the binary) that removes the entry. Omit when the CLI can only add (VS Code). */
  removeArgs?(name: string): string[];
  /**
   * Text piped to the add command's stdin (e.g. `"y\n"` when add ends in a
   * confirm prompt, as Hermes' does). Default: stdin closed immediately.
   */
  addStdin?: string;
  /**
   * Re-read the config after add and fail if the entry didn't land. For CLIs
   * whose add can exit 0 without saving (Hermes cancels its prompt on
   * unexpected input — with exit 0), where the exit code alone can't be
   * trusted. Skipped when the config is unreadable (the CLI keeps final say).
   */
  verifyAdd?: boolean;
}

/**
 * A supported MCP client, as data: the I/O that reads and writes its config
 * and runs its CLI lives in the `McpClients` service.
 */
export interface McpClient {
  id: ClientId;
  displayName: string;
  scope: Scope;
  /**
   * What the user must do *after* the entry `name` is written for this
   * client to connect — typically reload the client and sign in to Clerk
   * (each client runs the OAuth flow itself). Writing the file is not enough on its own, so `install` surfaces this
   * as a next step.
   */
  activation(name: string): string;
  config: ClientConfigSpec;
  /**
   * The well-known config dir whose existence means the client is installed,
   * for file-backed clients. CLI-backed clients are detected by their binary
   * on PATH instead (a config dir without the CLI is not installable by us).
   */
  detectDir?(paths: McpPaths): string;
  /** Set when registration is delegated to the client's CLI. */
  cli?: ClientCliSpec;
}
