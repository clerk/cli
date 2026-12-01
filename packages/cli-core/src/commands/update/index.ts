import { Command, Flag } from "effect/cli";
import { action, booleanFlag, stringFlag, switchFlag } from "../../lib/command.ts";

export const updateCommand = Command.make(
  "update",
  {
    channel: stringFlag("channel", "Release channel to update to (e.g. latest, canary)"),
    yes: booleanFlag("yes").pipe(
      Flag.withAlias("y"),
      Flag.withDefault(false),
      Flag.withDescription("Skip confirmation prompt"),
    ),
    all: switchFlag("all", "Update every clerk install found on PATH, not just the first"),
  },
  action("update", async (options) => (await import("./update.ts")).update(options)),
).pipe(
  Command.withDescription("Update the Clerk CLI to the latest version"),
  Command.withExamples([
    { command: "clerk update", description: "Update to the latest stable release" },
    {
      command: "clerk update --channel canary",
      description: "Update to the latest canary release",
    },
    { command: "clerk update --yes", description: "Update without confirmation prompt" },
    { command: "clerk update --all", description: "Update every clerk install on PATH" },
  ]),
);
