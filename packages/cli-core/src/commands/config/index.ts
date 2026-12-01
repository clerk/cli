import { Command } from "effect/cli";
import { action, idFlag, repeatedFlag, stringFlag, switchFlag } from "../../lib/command.ts";

const target = () => ({
  app: idFlag("app", "Application ID to target (works from any directory)"),
  instance: idFlag("instance", "Instance to target (dev, prod, or a full instance ID)"),
});

const writeOptions = () => ({
  ...target(),
  file: stringFlag("file", "Read config JSON from a file"),
  json: stringFlag("json", "Pass config JSON inline"),
  dryRun: switchFlag("dry-run", "Show what would be sent without making the API call"),
  yes: switchFlag("yes", "Skip confirmation prompts"),
  destructive: switchFlag(
    "destructive",
    "Allow destructive changes that delete resources (e.g. session templates, custom OAuth providers) rather than just resetting config to defaults",
  ),
});

const pull = Command.make(
  "pull",
  {
    ...target(),
    output: stringFlag("output", "Write config to a file instead of stdout"),
    keys: repeatedFlag(
      "keys",
      "Top-level config keys to retrieve, comma-separated or repeated (e.g. auth_email,session)",
    ),
  },
  action("config pull", async (input) => (await import("./pull.ts")).configPull(input)),
).pipe(
  Command.withDescription("Pull instance configuration from Clerk"),
  Command.withExamples([
    { command: "clerk config pull", description: "Print dev config to stdout" },
    { command: "clerk config pull --instance prod", description: "Pull production config" },
    { command: "clerk config pull --output config.json", description: "Save config to a file" },
  ]),
);

const schema = Command.make(
  "schema",
  {
    ...target(),
    output: stringFlag("output", "Write schema to a file instead of stdout"),
    keys: repeatedFlag(
      "keys",
      "Top-level schema sections to retrieve, comma-separated or repeated (e.g. auth_email,session)",
    ),
  },
  action("config schema", async (input) => (await import("./schema.ts")).configSchema(input)),
).pipe(
  Command.withDescription("Pull instance config schema from Clerk"),
  Command.withExamples([
    { command: "clerk config schema", description: "Print full config schema" },
    {
      command: "clerk config schema --keys auth_email,session",
      description: "Schema for specific top-level keys",
    },
    {
      command: "clerk config schema --output schema.json",
      description: "Save schema to a file",
    },
  ]),
);

const patch = Command.make(
  "patch",
  writeOptions(),
  action("config patch", async (input) => (await import("./push.ts")).configPatch(input)),
).pipe(
  Command.withDescription("Partially update instance configuration (PATCH)"),
  Command.withExamples([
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
  ]),
);

const put = Command.make(
  "put",
  writeOptions(),
  action("config put", async (input) => (await import("./push.ts")).configPut(input)),
).pipe(
  Command.withDescription("Replace entire instance configuration (PUT)"),
  Command.withExamples([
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
  ]),
);

export const configCommand = Command.make("config").pipe(
  Command.withDescription("Manage instance configuration"),
  Command.withExamples([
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
  ]),
  Command.withSubcommands([pull, schema, patch, put]),
);
