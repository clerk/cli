import { Command } from "effect/cli";
import { action, switchFlag } from "../../lib/command.ts";

export const whoamiCommand = Command.make(
  "whoami",
  { json: switchFlag("json", "Output JSON") },
  action("whoami", async ({ json }) => (await import("./whoami.ts")).whoami({ json })),
).pipe(
  Command.withDescription("Show the current logged-in user and linked application"),
  Command.withExamples([
    { command: "clerk whoami", description: "Show your email and linked app" },
    { command: "clerk whoami --json", description: "Emit a structured payload on stdout" },
  ]),
);
