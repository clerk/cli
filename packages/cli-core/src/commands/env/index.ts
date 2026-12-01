import type { Program } from "../../cli-program.ts";
import { command, option } from "../../startup/command-spec.ts";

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

export const envCommand = command("env", {
  description: "Manage environment variables",
  examples: ENV_PULL_EXAMPLES,
  subcommands: [
    command("pull", {
      description: "Pull environment variables from Clerk into your local env file",
      options: {
        app: option("--app <id>", "Application ID to target (works from any directory)"),
        instance: option(
          "--instance <id>",
          "Instance to target (dev, prod, or a full instance ID)",
        ),
        file: option("--file <path>", "Target env file (default: auto-detect)"),
        print: option("--print", "Print KEY=value lines to stdout instead of writing an env file"),
      },
      examples: ENV_PULL_EXAMPLES,
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { pull } = await import("./pull.ts");
        await pull(options);
      },
    }),
  ],
});

export function registerEnv(program: Program): void {
  const env = program
    .command("env")
    .description("Manage environment variables")
    .setExamples([
      { command: "clerk env pull", description: "Pull dev keys to .env.local" },
      { command: "clerk env pull --instance prod", description: "Pull production keys" },
      { command: "clerk env pull --file .env", description: "Write to a specific file" },
      { command: "clerk env pull --app app_abc123", description: "Target a specific application" },
      {
        command: "clerk env pull --instance prod --print",
        description: "Print production keys to pipe into a hosting provider",
      },
    ]);

  env
    .command("pull")
    .description("Pull environment variables from Clerk into your local env file")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .option("--file <path>", "Target env file (default: auto-detect)")
    .option("--print", "Print KEY=value lines to stdout instead of writing an env file")
    .setExamples([
      { command: "clerk env pull", description: "Pull dev keys to .env.local" },
      { command: "clerk env pull --instance prod", description: "Pull production keys" },
      { command: "clerk env pull --file .env", description: "Write to a specific file" },
      { command: "clerk env pull --app app_abc123", description: "Target a specific application" },
      {
        command: "clerk env pull --instance prod --print",
        description: "Print production keys to pipe into a hosting provider",
      },
    ])
    .action(async (options) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { pull } = await import("./pull.ts");
      await pull(options);
    });
}
