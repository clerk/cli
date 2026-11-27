/**
 * Registration is delegated to Gemini's own CLI:
 * `gemini mcp add --scope user --transport http <name> <url>`. The config is
 * still read from `~/.gemini/settings.json` (rooted at `$GEMINI_CLI_HOME`
 * when set) for `list`/`doctor`. Current Gemini CLIs save Streamable HTTP
 * servers as `{ url, type: "http" }`; older ones used `httpUrl`. Both are
 * read back.
 */

import { urlField } from "./descriptors.ts";
import { geminiSettingsPath } from "./paths.ts";
import type { McpClient } from "./types.ts";

const readHttpUrl = urlField("httpUrl");
const readUrl = urlField("url");

export const geminiClient: McpClient = {
  id: "gemini",
  displayName: "Gemini Code Assist / CLI",
  scope: "user",
  activation: (name) => `Restart Gemini, then run \`/mcp auth ${name}\` to sign in to Clerk.`,
  config: {
    format: "json",
    path: geminiSettingsPath,
    topKey: ["mcpServers"],
    encode: (url) => ({ url, type: "http" }),
    extractUrl: (descriptor) => readHttpUrl(descriptor) ?? readUrl(descriptor),
    writable: false,
  },
  cli: {
    binary: "gemini",
    installHint: "Install the Gemini CLI: https://github.com/google-gemini/gemini-cli",
    addArgs: ({ name, url }) => ["mcp", "add", "--scope", "user", "--transport", "http", name, url],
    removeArgs: (name) => ["mcp", "remove", "--scope", "user", name],
  },
};
