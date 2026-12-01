import { Command } from "effect/cli";
import { action } from "../../lib/command.ts";

const status = Command.make(
  "status",
  {},
  action("telemetry status", async () => (await import("./status.ts")).telemetryStatus()),
).pipe(
  Command.withDescription("Show whether telemetry is enabled and why"),
  Command.withExamples([
    { command: "clerk telemetry status", description: "Show the current telemetry state" },
  ]),
);

const disable = Command.make(
  "disable",
  {},
  action("telemetry disable", async () => (await import("./disable.ts")).telemetryDisable()),
).pipe(
  Command.withDescription("Disable telemetry for this machine (persisted)"),
  Command.withExamples([
    { command: "clerk telemetry disable", description: "Opt out of usage telemetry" },
  ]),
);

const enable = Command.make(
  "enable",
  {},
  action("telemetry enable", async () => (await import("./enable.ts")).telemetryEnable()),
).pipe(
  Command.withDescription("Re-enable telemetry for this machine"),
  Command.withExamples([
    { command: "clerk telemetry enable", description: "Opt back in to usage telemetry" },
  ]),
);

export const telemetryCommand = Command.make("telemetry").pipe(
  Command.withDescription("Control CLI usage telemetry (status, disable, enable)"),
  Command.withSubcommands([status, disable, enable]),
);
