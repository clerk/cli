import type { Program } from "../../cli-program.ts";

export function registerApps(program: Program): void {
  const apps = program.command("apps").description("Manage your Clerk applications");

  apps
    .command("list")
    .description("List your Clerk applications")
    .option("--json", "Output as JSON")
    .setExamples([
      { command: "clerk apps list", description: "List all applications" },
      { command: "clerk apps list --json", description: "Output as JSON" },
    ])
    .action(async (options) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { list } = await import("./list.ts");
      await list(options);
    });

  apps
    .command("create")
    .description("Create a new Clerk application")
    .argument("<name>", "Application name")
    .option("--json", "Output as JSON")
    .setExamples([
      { command: 'clerk apps create "My App"', description: "Create a new application" },
      { command: 'clerk apps create "My App" --json', description: "Output as JSON" },
    ])
    .action(async (name: string, options) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { create } = await import("./create.ts");
      await create(name, options);
    });
}
