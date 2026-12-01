import { Argument, Command } from "effect/cli";
import { action, optionalArgument, stringFlag, switchFlag } from "../../lib/command.ts";

/** The target and output options every `clerk agents mcp` subcommand takes. */
const target = () => ({
  app: stringFlag("app", "Application ID to target (works from any directory)"),
  instance: stringFlag("instance", "Instance to target (dev, prod, or a full instance ID)"),
  json: switchFlag("json", "Output the result as JSON"),
});

const configure = Command.make(
  "configure",
  {
    url: Argument.String("url").pipe(
      Argument.withDescription(
        "Public https URL of the MCP server, e.g. https://mcp.example.com/mcp",
      ),
    ),
    ...target(),
    dryRun: switchFlag("dry-run", "Show what would change without writing anything"),
    yes: switchFlag("yes", "Skip confirmation prompts"),
  },
  action("agents mcp configure", async ({ url, ...options }) =>
    (await import("./mcp/configure.ts")).configure(url, options),
  ),
).pipe(
  Command.withDescription(
    "Register an MCP server URL as an OAuth resource so Clerk issues tokens for it; the first server on an instance also turns on the audience claim and client ID metadata documents",
  ),
  Command.withExamples([
    {
      command: "clerk agents mcp configure https://mcp.example.com/mcp",
      description: "Register an MCP server on the linked development instance",
    },
    {
      command: "clerk agents mcp configure https://mcp.example.com/mcp --instance prod --dry-run",
      description: "Show what registering it on production would change",
    },
    {
      command: "clerk agents mcp configure https://mcp.example.com/mcp --instance prod",
      description: "Register it on production",
    },
    {
      command: "clerk agents mcp configure https://mcp.example.com/mcp --app app_123 --json",
      description: "Target an application directly and emit JSON",
    },
  ]),
);

const check = Command.make(
  "check",
  {
    url: optionalArgument(
      Argument.String("url").pipe(
        Argument.withDescription(
          "Registered MCP server URL to check; optional when the instance has exactly one",
        ),
      ),
    ),
    ...target(),
  },
  action("agents mcp check", async ({ url, ...options }) =>
    (await import("./mcp/check.ts")).check(url, options),
  ),
).pipe(
  Command.withDescription(
    "Check an MCP server's Clerk setup: the resource is registered, the audience claim and client registration are on, and its protected resource metadata is reachable. Sends no MCP request",
  ),
  Command.withExamples([
    {
      command: "clerk agents mcp check https://mcp.example.com/mcp",
      description: "Check an MCP server on the linked development instance",
    },
    {
      command: "clerk agents mcp check --instance prod --json",
      description: "Check production's only MCP server and emit JSON",
    },
  ]),
);

const mcp = Command.make("mcp").pipe(
  Command.withDescription("Use Clerk as the OAuth authorization server of your own MCP server"),
  Command.withSubcommands([configure, check]),
);

export const agentsCommand = Command.make("agents").pipe(
  Command.withDescription("Set up Clerk auth for agent tooling you build, such as MCP servers"),
  Command.withSubcommands([mcp]),
);
