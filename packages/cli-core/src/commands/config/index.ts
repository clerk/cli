import { command, option, repeatableOption } from "../../startup/command-spec.ts";

export const configCommand = command("config", {
  description: "Manage instance configuration",
  examples: [
    { command: "clerk config pull", description: "Print dev config to stdout" },
    { command: "clerk config pull --instance prod", description: "Pull production config" },
    { command: "clerk config pull --output config.json", description: "Save config to a file" },
    { command: "clerk config schema", description: "Print full config schema" },
    {
      command: "clerk config schema --keys auth_email,session",
      description: "Schema for specific top-level keys",
    },
    {
      command: "clerk config patch --file config.json",
      description: "Apply partial update from file",
    },
    {
      command: 'clerk config patch --json \'{"key":"value"}\'',
      description: "Inline JSON patch",
    },
    {
      command: "clerk config patch --file config.json --dry-run",
      description: "Preview without applying",
    },
    {
      command: "clerk config put --file config.json",
      description: "Replace entire config from file",
    },
    {
      command: "clerk config put --instance prod --file config.json",
      description: "Replace production config",
    },
  ],
  subcommands: [
    command("pull", {
      description: "Pull instance configuration from Clerk",
      options: {
        app: option("--app <id>", "Application ID to target (works from any directory)"),
        instance: option(
          "--instance <id>",
          "Instance to target (dev, prod, or a full instance ID)",
        ),
        output: option("--output <file>", "Write config to a file instead of stdout"),
        keys: repeatableOption(
          "--keys <keys>",
          "Top-level config keys to retrieve, comma-separated or repeated (e.g. auth_email,session)",
        ),
      },
      examples: [
        { command: "clerk config pull", description: "Print dev config to stdout" },
        { command: "clerk config pull --instance prod", description: "Pull production config" },
        { command: "clerk config pull --output config.json", description: "Save config to a file" },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { configPull } = await import("./pull.ts");
        await configPull(options);
      },
    }),
    command("schema", {
      description: "Pull instance config schema from Clerk",
      options: {
        app: option("--app <id>", "Application ID to target (works from any directory)"),
        instance: option(
          "--instance <id>",
          "Instance to target (dev, prod, or a full instance ID)",
        ),
        output: option("--output <file>", "Write schema to a file instead of stdout"),
        keys: repeatableOption(
          "--keys <keys>",
          "Top-level schema sections to retrieve, comma-separated or repeated (e.g. auth_email,session)",
        ),
      },
      examples: [
        { command: "clerk config schema", description: "Print full config schema" },
        {
          command: "clerk config schema --keys auth_email,session",
          description: "Schema for specific top-level keys",
        },
        {
          command: "clerk config schema --output schema.json",
          description: "Save schema to a file",
        },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { configSchema } = await import("./schema.ts");
        await configSchema(options);
      },
    }),
    command("patch", {
      description: "Partially update instance configuration (PATCH)",
      options: {
        app: option("--app <id>", "Application ID to target (works from any directory)"),
        instance: option(
          "--instance <id>",
          "Instance to target (dev, prod, or a full instance ID)",
        ),
        file: option("--file <path>", "Read config JSON from a file"),
        json: option("--json <string>", "Pass config JSON inline"),
        dryRun: option("--dry-run", "Show what would be sent without making the API call"),
        yes: option("--yes", "Skip confirmation prompts"),
        destructive: option(
          "--destructive",
          "Allow destructive changes that delete resources (e.g. session templates, custom OAuth providers) rather than just resetting config to defaults",
        ),
      },
      examples: [
        {
          command: "clerk config patch --file config.json",
          description: "Apply partial update from file",
        },
        {
          command: 'clerk config patch --json \'{"key":"value"}\'',
          description: "Inline JSON patch",
        },
        {
          command: "clerk config patch --file config.json --dry-run",
          description: "Preview without applying",
        },
        {
          command: "clerk config patch --instance prod --file config.json",
          description: "Patch production config",
        },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { configPatch } = await import("./push.ts");
        await configPatch(options);
      },
    }),
    command("put", {
      description: "Replace entire instance configuration (PUT)",
      options: {
        app: option("--app <id>", "Application ID to target (works from any directory)"),
        instance: option(
          "--instance <id>",
          "Instance to target (dev, prod, or a full instance ID)",
        ),
        file: option("--file <path>", "Read config JSON from a file"),
        json: option("--json <string>", "Pass config JSON inline"),
        dryRun: option("--dry-run", "Show what would be sent without making the API call"),
        yes: option("--yes", "Skip confirmation prompts"),
        destructive: option(
          "--destructive",
          "Allow destructive changes that delete resources (e.g. session templates, custom OAuth providers) rather than just resetting config to defaults",
        ),
      },
      examples: [
        {
          command: "clerk config put --file config.json",
          description: "Replace entire config from file",
        },
        {
          command: "clerk config put --file config.json --dry-run",
          description: "Preview the replacement",
        },
        {
          command: "clerk config put --instance prod --file config.json",
          description: "Replace production config",
        },
        {
          command: "clerk config put --file config.json --yes",
          description: "Skip confirmation prompt",
        },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { configPut } = await import("./push.ts");
        await configPut(options);
      },
    }),
  ],
});
