/**
 * Writes opencode's user-global `opencode.json` directly (XDG config dir on
 * every platform). opencode ships an `mcp add` command, but it is an
 * interactive wizard — under our closed-stdin guarantee it would EOF-error —
 * and there is no removal command at all, so both mutations use the
 * documented manual path: the config file.
 *
 * opencode's dialect: entries live under top-level `mcp`, and a remote server
 * is `{ type: "remote", url }`. opencode runs the OAuth sign-in itself.
 */

import { urlField } from "./descriptors.ts";
import { xdgConfigPath } from "./paths.ts";
import type { McpClient } from "./types.ts";

export const opencodeClient: McpClient = {
  id: "opencode",
  displayName: "opencode",
  scope: "user",
  activation: (name) =>
    `Restart opencode and sign in to Clerk when prompted (or run \`opencode mcp auth ${name}\`).`,
  config: {
    format: "json",
    path: (paths) => xdgConfigPath(paths, "opencode", "opencode.json"),
    topKey: ["mcp"],
    encode: (url) => ({ type: "remote", url }),
    extractUrl: urlField("url"),
    writable: true,
  },
  detectDir: (paths) => xdgConfigPath(paths, "opencode"),
};
