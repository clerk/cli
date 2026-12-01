import type { Command, OptionValues } from "@commander-js/extra-typings";
import type { Program } from "../../cli-program.ts";
import { argument, command, option } from "../../startup/command-spec.ts";

/** The target and output options every `clerk agents mcp` subcommand takes. */
function withTargetOptions<Args extends unknown[], Opts extends OptionValues>(
  command: Command<Args, Opts>,
) {
  return command
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .option("--json", "Output the result as JSON");
}

/** The target and output options every `clerk agents mcp` subcommand takes. */
const TARGET_OPTIONS = {
  app: option("--app <id>", "Application ID to target (works from any directory)"),
  instance: option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)"),
  json: option("--json", "Output the result as JSON"),
};

export const agentsCommand = command("agents", {
  description: "Set up Clerk auth for agent tooling you build, such as MCP servers",
  subcommands: [
    command("mcp", {
      description: "Use Clerk as the OAuth authorization server of your own MCP server",
      subcommands: [
        command("configure", {
          description:
            "Register an MCP server URL as an OAuth resource so Clerk issues tokens for it; the first server on an instance also turns on the audience claim and client ID metadata documents",
          arguments: {
            url: argument(
              "<url>",
              "Public https URL of the MCP server, e.g. https://mcp.example.com/mcp",
            ),
          },
          options: {
            ...TARGET_OPTIONS,
            dryRun: option("--dry-run", "Show what would change without writing anything"),
            yes: option("--yes", "Skip confirmation prompts"),
          },
          examples: [
            {
              command: "clerk agents mcp configure https://mcp.example.com/mcp",
              description: "Register an MCP server on the linked development instance",
            },
            {
              command:
                "clerk agents mcp configure https://mcp.example.com/mcp --instance prod --dry-run",
              description: "Show what registering it on production would change",
            },
            {
              command: "clerk agents mcp configure https://mcp.example.com/mcp --instance prod",
              description: "Register it on production",
            },
            {
              command:
                "clerk agents mcp configure https://mcp.example.com/mcp --app app_123 --json",
              description: "Target an application directly and emit JSON",
            },
          ],
          action: async ({ url }, options) => {
            // Loaded on demand so other commands don't pay Effect's startup cost.
            const { configure } = await import("./mcp/configure.ts");
            await configure(url, options);
          },
        }),
        command("check", {
          description:
            "Check an MCP server's Clerk setup: the resource is registered, the audience claim and client registration are on, and its protected resource metadata is reachable. Sends no MCP request",
          arguments: {
            url: argument(
              "[url]",
              "Registered MCP server URL to check; optional when the instance has exactly one",
            ),
          },
          options: TARGET_OPTIONS,
          examples: [
            {
              command: "clerk agents mcp check https://mcp.example.com/mcp",
              description: "Check an MCP server on the linked development instance",
            },
            {
              command: "clerk agents mcp check --instance prod --json",
              description: "Check production's only MCP server and emit JSON",
            },
          ],
          action: async ({ url }, options) => {
            // Loaded on demand so other commands don't pay Effect's startup cost.
            const { check } = await import("./mcp/check.ts");
            await check(url, options);
          },
        }),
      ],
    }),
  ],
});

export function registerAgents(program: Program): void {
  const agents = program
    .command("agents")
    .description("Set up Clerk auth for agent tooling you build, such as MCP servers");

  const mcp = agents
    .command("mcp")
    .description("Use Clerk as the OAuth authorization server of your own MCP server");

  withTargetOptions(
    mcp
      .command("configure")
      .description(
        "Register an MCP server URL as an OAuth resource so Clerk issues tokens for it; the first server on an instance also turns on the audience claim and client ID metadata documents",
      )
      .argument("<url>", "Public https URL of the MCP server, e.g. https://mcp.example.com/mcp"),
  )
    .option("--dry-run", "Show what would change without writing anything")
    .option("--yes", "Skip confirmation prompts")
    .setExamples([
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
    ])
    .action(async (url: string, options) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { configure } = await import("./mcp/configure.ts");
      await configure(url, options);
    });

  withTargetOptions(
    mcp
      .command("check")
      .description(
        "Check an MCP server's Clerk setup: the resource is registered, the audience claim and client registration are on, and its protected resource metadata is reachable. Sends no MCP request",
      )
      .argument(
        "[url]",
        "Registered MCP server URL to check; optional when the instance has exactly one",
      ),
  )
    .setExamples([
      {
        command: "clerk agents mcp check https://mcp.example.com/mcp",
        description: "Check an MCP server on the linked development instance",
      },
      {
        command: "clerk agents mcp check --instance prod --json",
        description: "Check production's only MCP server and emit JSON",
      },
    ])
    .action(async (url: string | undefined, options) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { check } = await import("./mcp/check.ts");
      await check(url, options);
    });
}
