import { Effect } from "effect";
import { CliConfig } from "../../lib/config.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Telemetry } from "../../lib/telemetry.ts";

/**
 * `clerk telemetry enable` as an Effect program.
 */
export const telemetryEnableProgram = Effect.fn("telemetry.enable")(function* () {
  const log = yield* Log;

  yield* (yield* CliConfig).setTelemetryDisabled(false);
  yield* log.success("Telemetry enabled.");

  const status = yield* (yield* Telemetry).status;
  if (status.enabled) return;
  if (status.reason === "env") {
    yield* log.warn(
      `\`${status.envVar}\` is still set — telemetry stays disabled until it is unset.`,
    );
    return;
  }
  if (status.reason === "dev-build") {
    yield* log.warn("This is a dev build (`0.0.0-dev`) — telemetry stays disabled regardless.");
  }
});

/**
 * Commander action for `clerk telemetry enable`.
 */
export async function telemetryEnable(): Promise<void> {
  await runCliEffect(telemetryEnableProgram(), MainLayer);
}
