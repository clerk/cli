/**
 * Codex reads `$CODEX_HOME/config.toml`, defaulting to `~/.codex/config.toml`
 * (`[mcp_servers.<name>] url = …`).
 *
 * Removal is delegated to `codex mcp remove <name>` (Codex's config is global,
 * no scope flag). The add is not: `codex mcp add <name> --url <url>` saves the
 * entry and then, for an OAuth server like Clerk's, starts a browser login and
 * blocks on its callback — which can't complete under our closed-stdin,
 * time-limited CLI runs. So there are no `addArgs`: the add appends the table
 * to `config.toml` directly (a text append; the user's comments and
 * formatting survive), and the user signs in afterwards with
 * `codex mcp login`.
 */

import { urlField } from "./descriptors.ts";
import { codexHomePath } from "./paths.ts";
import type { McpClient } from "./types.ts";

export const codexClient: McpClient = {
  id: "codex",
  displayName: "Codex",
  scope: "user",
  activation: (name) => `Run \`codex mcp login ${name}\` to sign in to Clerk, then restart Codex.`,
  config: {
    format: "toml",
    path: (paths) => codexHomePath(paths, "config.toml"),
    topKey: ["mcp_servers"],
    encode: (url) => ({ url }),
    extractUrl: urlField("url"),
    writable: false,
  },
  cli: {
    binary: "codex",
    installHint: "Install the Codex CLI: https://github.com/openai/codex",
    removeArgs: (name) => ["mcp", "remove", name],
  },
};
