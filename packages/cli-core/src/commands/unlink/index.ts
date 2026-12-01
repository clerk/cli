import { Command } from "effect/cli";
import { action, switchFlag } from "../../lib/command.ts";

export const unlinkCommand = Command.make(
  "unlink",
  { yes: switchFlag("yes", "Skip confirmation prompt") },
  action("unlink", async (options) => (await import("./unlink.ts")).unlink(options)),
).pipe(
  Command.withDescription("Unlink this project from its Clerk application"),
  Command.withExamples([
    { command: "clerk unlink", description: "Unlink with confirmation prompt" },
    { command: "clerk unlink --yes", description: "Skip confirmation" },
  ]),
);
