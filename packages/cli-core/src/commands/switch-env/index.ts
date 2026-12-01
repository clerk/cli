import { Argument, Command } from "effect/cli";
import { action, optionalArgument } from "../../lib/command.ts";

export const switchEnvCommand = Command.make(
  "switch-env",
  {
    environment: optionalArgument(
      Argument.String("environment").pipe(
        Argument.withDescription("Environment to switch to (e.g. production, staging)"),
      ),
    ),
  },
  action("switch-env", async ({ environment }) =>
    (await import("./switch-env.ts")).switchEnv(environment),
  ),
).pipe(
  Command.withDescription("Switch the active Clerk CLI environment"),
  Command.withExamples([
    { command: "clerk switch-env", description: "Show current environment" },
    { command: "clerk switch-env staging", description: "Switch to staging" },
    { command: "clerk switch-env production", description: "Switch back to production" },
  ]),
  Command.unlisted,
);
