/**
 * A small command tree with one of each shape the CLI uses: a group with
 * flags and a default subcommand, aliases, a negated switch, a pass-through
 * command, value flags with defaults and choices, and repeatable flags.
 */
import { argument, command, option, repeatableOption } from "../../startup/command-spec.ts";

export interface ActionCall {
  readonly name: string;
  readonly args: unknown;
  readonly options: unknown;
  readonly context: unknown;
}

/** A tree whose actions record their calls in `calls`. */
export function sampleCommands(calls: ActionCall[] = []) {
  const record = (name: string) => (args: unknown, options: unknown, context: unknown) => {
    calls.push({ name, args, options, context });
  };
  const logs = command("logs", {
    description: "Read logs",
    options: {
      app: option("--app <id>", "Application ID"),
      json: option("--json", "Output as JSON"),
    },
    defaultSubcommand: "list",
    subcommands: [
      command("list", {
        description: "List logs",
        options: {
          since: option("--since <duration>", "How far back"),
          json: option("--json", "Output as JSON"),
          type: repeatableOption("--type <type>", "Event type (repeatable)"),
          match: option("--match <mode>", "Match mode", {
            choices: ["all", "any"],
            default: "all",
          }),
        },
        action: record("logs list"),
      }),
      command("get", {
        description: "Get one log group",
        arguments: { id: argument("[id]", "Log group ID") },
        action: record("logs get"),
      }),
    ],
  });
  const auth = command("auth", {
    description: "Manage authentication",
    subcommands: [
      command("login", {
        description: "Log in",
        aliases: ["signin", "sign-in"],
        options: {
          yes: option("-y, --yes", "Skip prompts"),
          browser: option("--no-browser", "Print the URL"),
          sso: option("--sso", "Use SSO"),
          noSso: option("--no-sso", "Never use SSO"),
        },
        action: record("auth login"),
      }),
    ],
  });
  const mcp = command("mcp", {
    description: "MCP",
    subcommands: [
      command("run", {
        description: "Removed",
        hidden: true,
        passThrough: true,
        action: record("mcp run"),
      }),
    ],
  });
  const api = command("api", {
    description: "Call the API",
    arguments: {
      endpoint: argument("[endpoint]", "Endpoint"),
      filter: argument("[filter]", "Filter"),
    },
    options: {
      method: option("-X, --method <method>", "HTTP method", { default: "GET" }),
      data: option("-d, --data <json>", "Request body"),
    },
    action: record("api"),
  });
  const users = command("users", {
    description: "Manage users",
    arguments: { user: argument("[user]", "User ID") },
    options: { app: option("--app <id>", "Application ID") },
    action: record("users"),
    subcommands: [
      command("list", {
        description: "List users",
        options: { limit: option("--limit <n>", "Page size") },
        action: record("users list"),
      }),
    ],
  });
  const plain = command("plain", {
    description: "A group with an action and no flags",
    action: record("plain"),
    subcommands: [command("sub", { description: "Sub", action: record("plain sub") })],
  });
  const failing = command("fail", {
    description: "Always fails",
    action: () => {
      throw new Error("boom");
    },
  });
  return command("clerk", {
    description: "Clerk CLI",
    options: {
      inputJson: option("--input-json <json>", "Pass options as JSON"),
      mode: option("--mode <mode>", "Interaction mode"),
      verbose: option("--verbose", "Show debug output"),
    },
    subcommands: [logs, auth, mcp, api, users, plain, failing],
  });
}
