import { Effect } from "effect";
import { CliConfig } from "../../lib/config.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";

/**
 * `clerk telemetry disable` as an Effect program.
 */
export const telemetryDisableProgram = Effect.fn("telemetry.disable")(function* () {
  yield* (yield* CliConfig).setTelemetryDisabled(true);
  yield* (yield* Log).success("Telemetry disabled. Nothing will be sent from this machine.");
});

/**
 * Commander action for `clerk telemetry disable`.
 */
export async function telemetryDisable(): Promise<void> {
  await runCliEffect(telemetryDisableProgram(), MainLayer);
}
