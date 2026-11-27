/**
 * Writes to the user-global `~/.cursor/mcp.json`, so the server is available in
 * every project rather than only the cwd it was installed from. Cursor speaks
 * Streamable HTTP natively and runs the OAuth sign-in itself: the entry is a
 * bare `{ url }`.
 */

import { urlField } from "./descriptors.ts";
import { userPath } from "./paths.ts";
import type { McpClient } from "./types.ts";

export const cursorClient: McpClient = {
  id: "cursor",
  displayName: "Cursor",
  scope: "user",
  activation: () =>
    "Reload Cursor, then enable the server under `Settings → MCP` and sign in to Clerk when prompted.",
  config: {
    format: "json",
    path: (paths) => userPath(paths, ".cursor", "mcp.json"),
    topKey: ["mcpServers"],
    encode: (url) => ({ url }),
    extractUrl: urlField("url"),
    writable: true,
  },
  detectDir: (paths) => userPath(paths, ".cursor"),
};
