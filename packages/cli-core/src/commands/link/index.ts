import { Command } from "effect/cli";
import { action, stringFlag } from "../../lib/command.ts";

export const linkCommand = Command.make(
  "link",
  { app: stringFlag("app", "Application ID to link (skips interactive picker)") },
  action("link", async (options) =>
    // Only the `clerk link` command claims the app a signed-out `clerk init` created.
    (await import("./link.ts")).link({ ...options, claimKeylessApp: true }),
  ),
).pipe(
  Command.withDescription("Link this project to a Clerk application"),
  Command.withExamples([
    { command: "clerk link", description: "Pick an app interactively" },
    { command: "clerk link --app app_abc123", description: "Link directly by application ID" },
  ]),
);
