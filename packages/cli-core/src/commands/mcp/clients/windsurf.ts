/**
 * Writes to `~/.codeium/windsurf/mcp_config.json` (user scope). Windsurf
 * speaks Streamable HTTP natively; its documented remote-server key is
 * `serverUrl`.
 */

import { urlField } from "./descriptors.ts";
import { userPath } from "./paths.ts";
import type { McpClient } from "./types.ts";

export const windsurfClient: McpClient = {
  id: "windsurf",
  displayName: "Windsurf",
  scope: "user",
  activation: () =>
    "Reload Windsurf, then turn on the server in `Cascade → MCP` and sign in to Clerk when prompted.",
  config: {
    format: "json",
    path: (paths) => userPath(paths, ".codeium", "windsurf", "mcp_config.json"),
    topKey: ["mcpServers"],
    encode: (url) => ({ serverUrl: url }),
    extractUrl: urlField("serverUrl"),
    writable: true,
  },
  detectDir: (paths) => userPath(paths, ".codeium", "windsurf"),
};
