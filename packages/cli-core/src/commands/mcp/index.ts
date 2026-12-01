import { CLIENT_ID_CHOICES } from "./clients/registry.ts";
import { command, option, repeatableOption } from "../../startup/command-spec.ts";

export const mcpCommand = command("mcp", {
  description: "Manage the Clerk remote MCP server connection for AI editors and CLIs",
  examples: [
    { command: "clerk mcp install", description: "Install into all detected MCP clients" },
    {
      command: "clerk mcp install --client claude",
      description: "Install into Claude Code only",
    },
    { command: "clerk mcp list", description: "Show registered Clerk entries" },
    { command: "clerk mcp uninstall", description: "Remove the Clerk entry from all clients" },
  ],
  subcommands: [
    command("install", {
      description: "Register the Clerk remote MCP server in supported clients",
      options: {
        client: repeatableOption(
          "--client <id>",
          "MCP client to target (repeatable). Default: all detected.",
          { choices: [...CLIENT_ID_CHOICES], handlerValidates: true, default: [] },
        ),
        name: option("--name <name>", 'Entry name in the client config (default: "clerk")'),
        all: option("--all", "Install into every detected client without prompting"),
        json: option("--json", "Output as JSON"),
      },
      examples: [
        {
          command: "clerk mcp install",
          description: "Pick clients interactively (or all in agent mode)",
        },
        { command: "clerk mcp install --all", description: "Install into every detected client" },
        {
          command: "clerk mcp install --client claude --client vscode",
          description: "Install into specific clients",
        },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { mcpInstall } = await import("./install.ts");
        await mcpInstall(options);
      },
    }),
    command("list", {
      description: "List Clerk MCP entries registered across detected clients",
      options: { json: option("--json", "Output as JSON") },
      examples: [{ command: "clerk mcp list", description: "List Clerk entries everywhere" }],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { mcpList } = await import("./list.ts");
        await mcpList(options);
      },
    }),
    // Removed in 4.0 — hidden, and kept only so editors still launching the
    // 3.x bridge get an error pointing at `clerk mcp install`. Any 3.x argv
    // (e.g. a hand-edited `--url`) must reach that error, not a parse failure.
    command("run", {
      description: "Removed — re-run `clerk mcp install` to switch to the HTTP-based server",
      hidden: true,
      passThrough: true,
      action: async () => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { mcpRun } = await import("./run.ts");
        await mcpRun();
      },
    }),
    command("uninstall", {
      description: "Remove the Clerk MCP entry from supported clients",
      options: {
        client: repeatableOption(
          "--client <id>",
          "MCP client to target (repeatable). Default in human mode: pick from installed; in agent mode: all clients.",
          { choices: [...CLIENT_ID_CHOICES], handlerValidates: true, default: [] },
        ),
        all: option("--all", "Remove from every client without prompting"),
        name: option("--name <name>", 'Entry name to remove (default: "clerk")'),
        json: option("--json", "Output as JSON"),
      },
      examples: [
        {
          command: "clerk mcp uninstall",
          description: "Pick which installed clients to remove from",
        },
        { command: "clerk mcp uninstall --all", description: "Remove from every client" },
        {
          command: "clerk mcp uninstall --client claude",
          description: "Remove from Claude Code only",
        },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { mcpUninstall } = await import("./uninstall.ts");
        await mcpUninstall(options);
      },
    }),
  ],
});
