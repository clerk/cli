import { Argument, Command } from "effect/cli";
import { action, switchFlag } from "../../lib/command.ts";

const json = switchFlag("json", "Output as JSON");

const list = Command.make(
  "list",
  { json },
  action("apps list", async (input) => (await import("./list.ts")).list(input)),
).pipe(
  Command.withDescription("List your Clerk applications"),
  Command.withExamples([
    { command: "clerk apps list", description: "List all applications" },
    { command: "clerk apps list --json", description: "Output as JSON" },
  ]),
);

const create = Command.make(
  "create",
  { name: Argument.String("name").pipe(Argument.withDescription("Application name")), json },
  action("apps create", async ({ name, ...options }) =>
    (await import("./create.ts")).create(name, options),
  ),
).pipe(
  Command.withDescription("Create a new Clerk application"),
  Command.withExamples([
    { command: 'clerk apps create "My App"', description: "Create a new application" },
    { command: 'clerk apps create "My App" --json', description: "Output as JSON" },
  ]),
);

export const appsCommand = Command.make("apps").pipe(
  Command.withDescription("Manage your Clerk applications"),
  Command.withSubcommands([list, create]),
);
