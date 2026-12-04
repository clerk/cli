/**
 * Registration is delegated to VS Code's own CLI: `code --add-mcp '<json>'`,
 * which writes the user-profile `mcp.json`. VS Code has an add command but no
 * removal counterpart, so `remove` (and the pre-clean before re-install) falls
 * back to editing the user-global `mcp.json` under VS Code's per-OS user
 * config dir (the file behind `MCP: Open User Configuration`). VS Code uses
 * the top-level key `servers` (not `mcpServers`) and tags remote servers with
 * `type: "http"`.
 */

import { join } from "node:path";
import { urlField } from "./descriptors.ts";
import type { McpClient } from "./types.ts";

export const vscodeClient: McpClient = {
  id: "vscode",
  displayName: "GitHub Copilot",
  scope: "user",
  activation: () =>
    "Reload the VS Code window, then start the server from `MCP: List Servers` and sign in to Clerk when prompted.",
  config: {
    format: "json",
    path: (paths) => join(paths.vscodeUserDir, "mcp.json"),
    topKey: ["servers"],
    encode: (url) => ({ type: "http", url }),
    extractUrl: urlField("url"),
    writable: true,
  },
  cli: {
    binary: "code",
    installHint:
      "Install the `code` shell command from VS Code (\"Shell Command: Install 'code' command in PATH\").",
    addArgs: ({ name, url }) => ["--add-mcp", JSON.stringify({ name, type: "http", url })],
  },
};
