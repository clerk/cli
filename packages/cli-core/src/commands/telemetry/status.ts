import { Effect } from "effect";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import type { TelemetryStatus } from "../../startup/telemetry.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { Mode } from "../../lib/mode.ts";

function describeDisabledReason(status: Exclude<TelemetryStatus, { enabled: true }>): string {
  switch (status.reason) {
    case "env":
      return `Disabled by the \`${status.envVar}\` environment variable.`;
    case "config":
      return "Disabled via `clerk telemetry disable`. Re-enable with `clerk telemetry enable`.";
    case "dev-build":
      return "Disabled automatically for dev builds (`0.0.0-dev`).";
  }
}

/**
 * `clerk telemetry status` as an Effect program.
 */
export const telemetryStatusProgram = Effect.fn("telemetry.status")(function* () {
  const log = yield* Log;
  const status = yield* (yield* Telemetry).status;

  if ((yield* Mode).isAgent) {
    yield* log.data(JSON.stringify(status));
    return;
  }
  yield* log.data(status.enabled ? "enabled" : "disabled");
  yield* log.info(
    status.enabled
      ? "Opt out with `clerk telemetry disable` (or `CLERK_TELEMETRY_DISABLED=1`)."
      : describeDisabledReason(status),
  );
});

/**
 * Commander action for `clerk telemetry status`.
 */
export async function telemetryStatus(): Promise<void> {
  await runCliEffect(telemetryStatusProgram(), MainLayer);
}
