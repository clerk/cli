/**
 * Registration is delegated to Claude Code's own CLI:
 * `claude mcp add --scope user --transport http <name> <url>`, so Claude Code
 * owns its config format and write safety. The config is still read from the
 * user-global `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` when
 * set (`mcpServers.<name> = { type: "http", url }`) — the store
 * `--scope user` writes to — for `list`/`doctor`.
 */

import { urlField } from "./descriptors.ts";
import { claudeConfigPath } from "./paths.ts";
import type { McpClient } from "./types.ts";

export const claudeClient: McpClient = {
  id: "claude",
  displayName: "Claude Code",
  scope: "user",
  activation: () => "Restart Claude Code, then run `/mcp` to sign in to Clerk.",
  config: {
    format: "json",
    path: claudeConfigPath,
    topKey: ["mcpServers"],
    encode: (url) => ({ type: "http", url }),
    extractUrl: urlField("url"),
    writable: false,
  },
  cli: {
    binary: "claude",
    installHint: "Install Claude Code: https://claude.com/claude-code",
    addArgs: ({ name, url }) => ["mcp", "add", "--scope", "user", "--transport", "http", name, url],
    removeArgs: (name) => ["mcp", "remove", "--scope", "user", name],
  },
};
