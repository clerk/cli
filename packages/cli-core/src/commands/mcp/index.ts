import { Command } from "effect/cli";
import { action, repeatedFlag, restArguments, stringFlag, switchFlag } from "../../lib/command.ts";
import { CLIENT_ID_CHOICES } from "./clients/registry.ts";

const json = switchFlag("json", "Output as JSON");
// The handler rejects an unknown id itself, with its own error code.
const clientIds = CLIENT_ID_CHOICES.join(", ");

const install = Command.make(
  "install",
  {
    client: repeatedFlag(
      "client",
      `MCP client to target (repeatable; ${clientIds}). Default: all detected.`,
    ),
    name: stringFlag("name", 'Entry name in the client config (default: "clerk")'),
    all: switchFlag("all", "Install into every detected client without prompting"),
    json,
  },
  action("mcp install", async (options) => (await import("./install.ts")).mcpInstall(options)),
).pipe(
  Command.withDescription("Register the Clerk remote MCP server in supported clients"),
  Command.withExamples([
    {
      command: "clerk mcp install",
      description: "Pick clients interactively (or all in agent mode)",
    },
    { command: "clerk mcp install --all", description: "Install into every detected client" },
    {
      command: "clerk mcp install --client claude --client vscode",
      description: "Install into specific clients",
    },
  ]),
);

const list = Command.make(
  "list",
  { json },
  action("mcp list", async (options) => (await import("./list.ts")).mcpList(options)),
).pipe(
  Command.withDescription("List Clerk MCP entries registered across detected clients"),
  Command.withExamples([
    { command: "clerk mcp list", description: "List Clerk entries everywhere" },
  ]),
);

// Removed in 4.0 — unlisted, and kept only so editors still launching the
// 3.x bridge (`clerk mcp run`, which took no flags) get an error pointing at
// `clerk mcp install`. Stray positionals are accepted; a flag is a usage error.
const run = Command.make(
  "run",
  { args: restArguments("args", "Ignored") },
  action("mcp run", async () => (await import("./run.ts")).mcpRun()),
).pipe(
  Command.withDescription(
    "Removed — re-run `clerk mcp install` to switch to the HTTP-based server",
  ),
  Command.unlisted,
);

const uninstall = Command.make(
  "uninstall",
  {
    client: repeatedFlag(
      "client",
      `MCP client to target (repeatable; ${clientIds}). Default in human mode: pick from installed; in agent mode: all clients.`,
    ),
    all: switchFlag("all", "Remove from every client without prompting"),
    name: stringFlag("name", 'Entry name to remove (default: "clerk")'),
    json,
  },
  action("mcp uninstall", async (options) =>
    (await import("./uninstall.ts")).mcpUninstall(options),
  ),
).pipe(
  Command.withDescription("Remove the Clerk MCP entry from supported clients"),
  Command.withExamples([
    {
      command: "clerk mcp uninstall",
      description: "Pick which installed clients to remove from",
    },
    { command: "clerk mcp uninstall --all", description: "Remove from every client" },
    {
      command: "clerk mcp uninstall --client claude",
      description: "Remove from Claude Code only",
    },
  ]),
);

export const mcpCommand = Command.make("mcp").pipe(
  Command.withDescription("Manage the Clerk remote MCP server connection for AI editors and CLIs"),
  Command.withExamples([
    { command: "clerk mcp install", description: "Install into all detected MCP clients" },
    {
      command: "clerk mcp install --client claude",
      description: "Install into Claude Code only",
    },
    { command: "clerk mcp list", description: "Show registered Clerk entries" },
    { command: "clerk mcp uninstall", description: "Remove the Clerk entry from all clients" },
  ]),
  Command.withSubcommands([install, list, run, uninstall]),
);
