import type { Program } from "../../cli-program.ts";
import { command, option } from "../../startup/command-spec.ts";

export const updateCommand = command("update", {
  description: "Update the Clerk CLI to the latest version",
  options: {
    channel: option("--channel <tag>", "Release channel to update to (e.g. latest, canary)"),
    yes: option("-y, --yes", "Skip confirmation prompt"),
    all: option("--all", "Update every clerk install found on PATH, not just the first"),
  },
  examples: [
    { command: "clerk update", description: "Update to the latest stable release" },
    {
      command: "clerk update --channel canary",
      description: "Update to the latest canary release",
    },
    { command: "clerk update --yes", description: "Update without confirmation prompt" },
    { command: "clerk update --all", description: "Update every clerk install on PATH" },
  ],
  action: async (_args, options) => {
    // Loaded on demand so other commands don't pay Effect's startup cost.
    const { update } = await import("./update.ts");
    await update(options);
  },
});

export function registerUpdate(program: Program): void {
  program
    .command("update")
    .description("Update the Clerk CLI to the latest version")
    .option("--channel <tag>", "Release channel to update to (e.g. latest, canary)")
    .option("-y, --yes", "Skip confirmation prompt")
    .option("--all", "Update every clerk install found on PATH, not just the first")
    .setExamples([
      { command: "clerk update", description: "Update to the latest stable release" },
      {
        command: "clerk update --channel canary",
        description: "Update to the latest canary release",
      },
      { command: "clerk update --yes", description: "Update without confirmation prompt" },
      { command: "clerk update --all", description: "Update every clerk install on PATH" },
    ])
    .action(async (options) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { update } = await import("./update.ts");
      await update(options);
    });
}
