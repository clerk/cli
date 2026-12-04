/**
 * Registration is delegated to OpenClaw's own CLI:
 * `openclaw mcp add <name> --url <url> --transport streamable-http --auth oauth --no-probe`.
 * `--no-probe` skips OpenClaw's default test-connect on add — the hosted
 * server requires OAuth, and the user hasn't signed in yet, so probing would
 * fail an otherwise valid registration. Removal via `openclaw mcp unset <name>`
 * (errors on a missing name, but the presence check skips the CLI in that
 * case). `~/.openclaw/openclaw.json` — server map nested at
 * `mcp.servers.<name>` — is read for `list`/`doctor`.
 */

import { urlField } from "./descriptors.ts";
import { userPath } from "./paths.ts";
import type { McpClient } from "./types.ts";

export const openclawClient: McpClient = {
  id: "openclaw",
  displayName: "OpenClaw",
  scope: "user",
  activation: (name) =>
    `Run \`openclaw mcp login ${name}\` to sign in to Clerk, then restart OpenClaw.`,
  config: {
    format: "json",
    path: (paths) => userPath(paths, ".openclaw", "openclaw.json"),
    topKey: ["mcp", "servers"],
    encode: (url) => ({ url, transport: "streamable-http", auth: "oauth" }),
    extractUrl: urlField("url"),
    writable: false,
  },
  cli: {
    binary: "openclaw",
    installHint: "Install OpenClaw: https://openclaw.ai",
    addArgs: ({ name, url }) => [
      "mcp",
      "add",
      name,
      "--url",
      url,
      "--transport",
      "streamable-http",
      "--auth",
      "oauth",
      "--no-probe",
    ],
    removeArgs: (name) => ["mcp", "unset", name],
  },
};
