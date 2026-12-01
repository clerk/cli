import { createArgument } from "@commander-js/extra-typings";
import type { Program } from "../../cli-program.ts";
import { argument, command, option } from "../../startup/command-spec.ts";

export const openCommand = command("open", {
  description: "Open Clerk resources in your browser",
  defaultSubcommand: "dashboard",
  subcommands: [
    command("dashboard", {
      description: "Open the linked app's dashboard in your browser",
      arguments: {
        subpath: argument(
          "[subpath]",
          "Optional dashboard subpath (e.g. users, api-keys, settings)",
        ),
      },
      options: { print: option("--print", "Print the URL without opening the browser") },
      examples: [
        { command: "clerk open", description: "Open the linked app's dashboard" },
        { command: "clerk open users", description: "Open the users page" },
        { command: "clerk open api-keys", description: "Open the API keys page" },
        { command: "clerk open --print", description: "Print the dashboard URL" },
      ],
      action: async ({ subpath }, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { openDashboard } = await import("./dashboard.ts");
        await openDashboard(subpath, options);
      },
    }),
  ],
});

export function registerOpen(program: Program): void {
  const open = program.command("open").description("Open Clerk resources in your browser");

  open
    .command("dashboard", { isDefault: true })
    .description("Open the linked app's dashboard in your browser")
    .addArgument(
      createArgument("[subpath]", "Optional dashboard subpath (e.g. users, api-keys, settings)"),
    )
    .option("--print", "Print the URL without opening the browser")
    .setExamples([
      { command: "clerk open", description: "Open the linked app's dashboard" },
      { command: "clerk open users", description: "Open the users page" },
      { command: "clerk open api-keys", description: "Open the API keys page" },
      { command: "clerk open --print", description: "Print the dashboard URL" },
    ])
    .action(async (subpath, options) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { openDashboard } = await import("./dashboard.ts");
      await openDashboard(subpath, options);
    });
}
