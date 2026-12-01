import { argument, command, option } from "../../startup/command-spec.ts";

export const appsCommand = command("apps", {
  description: "Manage your Clerk applications",
  subcommands: [
    command("list", {
      description: "List your Clerk applications",
      options: { json: option("--json", "Output as JSON") },
      examples: [
        { command: "clerk apps list", description: "List all applications" },
        { command: "clerk apps list --json", description: "Output as JSON" },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { list } = await import("./list.ts");
        await list(options);
      },
    }),
    command("create", {
      description: "Create a new Clerk application",
      arguments: { name: argument("<name>", "Application name") },
      options: { json: option("--json", "Output as JSON") },
      examples: [
        { command: 'clerk apps create "My App"', description: "Create a new application" },
        { command: 'clerk apps create "My App" --json', description: "Output as JSON" },
      ],
      action: async ({ name }, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { create } = await import("./create.ts");
        await create(name, options);
      },
    }),
  ],
});
