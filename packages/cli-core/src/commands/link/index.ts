import type { Program } from "../../cli-program.ts";
import type { LinkOptions } from "./link.ts";
import { command, option } from "../../startup/command-spec.ts";

export const linkCommand = command("link", {
  description: "Link this project to a Clerk application",
  options: { app: option("--app <id>", "Application ID to link (skips interactive picker)") },
  examples: [
    { command: "clerk link", description: "Pick an app interactively" },
    { command: "clerk link --app app_abc123", description: "Link directly by application ID" },
  ],
  action: async (_args, options) => {
    // Loaded on demand so other commands don't pay Effect's startup cost.
    const { link } = await import("./link.ts");
    // Only the `clerk link` command claims the app a signed-out `clerk init` created.
    await link({ ...options, claimKeylessApp: true });
  },
});

export function registerLink(program: Program): void {
  program
    .command("link")
    .description("Link this project to a Clerk application")
    .option("--app <id>", "Application ID to link (skips interactive picker)")
    .setExamples([
      { command: "clerk link", description: "Pick an app interactively" },
      { command: "clerk link --app app_abc123", description: "Link directly by application ID" },
    ])
    .action(async (options: LinkOptions) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { link } = await import("./link.ts");
      // Only the `clerk link` command claims the app a signed-out `clerk init` created.
      await link({ ...options, claimKeylessApp: true });
    });
}
