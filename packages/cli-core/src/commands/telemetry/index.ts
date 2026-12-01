import type { Program } from "../../cli-program.ts";
import { command } from "../../startup/command-spec.ts";

async function statusAction(): Promise<void> {
  // Loaded on demand so other commands don't pay Effect's startup cost.
  const { telemetryStatus } = await import("./status.ts");
  await telemetryStatus();
}

async function disableAction(): Promise<void> {
  // Loaded on demand so other commands don't pay Effect's startup cost.
  const { telemetryDisable } = await import("./disable.ts");
  await telemetryDisable();
}

async function enableAction(): Promise<void> {
  // Loaded on demand so other commands don't pay Effect's startup cost.
  const { telemetryEnable } = await import("./enable.ts");
  await telemetryEnable();
}

export const telemetryCommand = command("telemetry", {
  description: "Control CLI usage telemetry (status, disable, enable)",
  subcommands: [
    command("status", {
      description: "Show whether telemetry is enabled and why",
      examples: [
        { command: "clerk telemetry status", description: "Show the current telemetry state" },
      ],
      action: statusAction,
    }),
    command("disable", {
      description: "Disable telemetry for this machine (persisted)",
      examples: [{ command: "clerk telemetry disable", description: "Opt out of usage telemetry" }],
      action: disableAction,
    }),
    command("enable", {
      description: "Re-enable telemetry for this machine",
      examples: [
        { command: "clerk telemetry enable", description: "Opt back in to usage telemetry" },
      ],
      action: enableAction,
    }),
  ],
});

export function registerTelemetry(program: Program): void {
  const telemetry = program
    .command("telemetry")
    .description("Control CLI usage telemetry (status, disable, enable)");

  telemetry
    .command("status")
    .description("Show whether telemetry is enabled and why")
    .setExamples([
      { command: "clerk telemetry status", description: "Show the current telemetry state" },
    ])
    .action(statusAction);

  telemetry
    .command("disable")
    .description("Disable telemetry for this machine (persisted)")
    .setExamples([
      { command: "clerk telemetry disable", description: "Opt out of usage telemetry" },
    ])
    .action(disableAction);

  telemetry
    .command("enable")
    .description("Re-enable telemetry for this machine")
    .setExamples([
      { command: "clerk telemetry enable", description: "Opt back in to usage telemetry" },
    ])
    .action(enableAction);
}
