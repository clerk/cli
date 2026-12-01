import type { Program } from "../../cli-program.ts";
import { command, option } from "../../startup/command-spec.ts";

export const unlinkCommand = command("unlink", {
  description: "Unlink this project from its Clerk application",
  options: { yes: option("--yes", "Skip confirmation prompt") },
  examples: [
    { command: "clerk unlink", description: "Unlink with confirmation prompt" },
    { command: "clerk unlink --yes", description: "Skip confirmation" },
  ],
  action: async (_args, options) => {
    // Loaded on demand so other commands don't pay Effect's startup cost.
    const { unlink } = await import("./unlink.ts");
    await unlink(options);
  },
});

export function registerUnlink(program: Program): void {
  program
    .command("unlink")
    .description("Unlink this project from its Clerk application")
    .option("--yes", "Skip confirmation prompt")
    .setExamples([
      { command: "clerk unlink", description: "Unlink with confirmation prompt" },
      { command: "clerk unlink --yes", description: "Skip confirmation" },
    ])
    .action(async (options) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { unlink } = await import("./unlink.ts");
      await unlink(options);
    });
}
