import { Command } from "effect/cli";
import { action, idFlag, stringFlag, switchFlag } from "../../lib/command.ts";

const ENV_PULL_EXAMPLES = [
  { command: "clerk env pull", description: "Pull dev keys to .env.local" },
  { command: "clerk env pull --instance prod", description: "Pull production keys" },
  { command: "clerk env pull --file .env", description: "Write to a specific file" },
  { command: "clerk env pull --app app_abc123", description: "Target a specific application" },
  {
    command: "clerk env pull --instance prod --print",
    description: "Print production keys to pipe into a hosting provider",
  },
];

const pull = Command.make(
  "pull",
  {
    app: idFlag("app", "Application ID to target (works from any directory)"),
    instance: idFlag("instance", "Instance to target (dev, prod, or a full instance ID)"),
    file: stringFlag("file", "Target env file (default: auto-detect)"),
    print: switchFlag("print", "Print KEY=value lines to stdout instead of writing an env file"),
  },
  action("env pull", async (input) => (await import("./pull.ts")).pull(input)),
).pipe(
  Command.withDescription("Pull environment variables from Clerk into your local env file"),
  Command.withExamples(ENV_PULL_EXAMPLES),
);

export const envCommand = Command.make("env").pipe(
  Command.withDescription("Manage environment variables"),
  Command.withExamples(ENV_PULL_EXAMPLES),
  Command.withSubcommands([pull]),
);
