import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { telemetryEnableProgram } from "./enable.ts";

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
// Tests run as a dev build; the endpoint override is what lifts that guard.
const TELEMETRY_URL = "https://telemetry.clerk.test/v1/event";

const runEnable = Effect.fn("runEnable")(function* (
  env: Record<string, string>,
  mode: "human" | "agent" = "human",
) {
  const platform = fakePlatform({
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, ...env },
    files: { [CONFIG_PATH]: JSON.stringify({ profiles: {}, telemetryDisabled: true }) },
  });
  const exit = yield* runCommand(telemetryEnableProgram(), platform.layer, mode);
  return { platform, exit };
});

describe("telemetry enable (Effect)", () => {
  it.effect.each([["human" as const], ["agent" as const]])(
    "removes the opt-out and confirms without a warning (%s mode)",
    ([mode]) =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { platform, exit } = yield* runEnable({ CLERK_TELEMETRY_URL: TELEMETRY_URL }, mode);

        expect(exit).toStrictEqual(Exit.void);

        expect(JSON.parse(platform.files[CONFIG_PATH]!)).toStrictEqual({ profiles: {} });
        expect(captured.out).toBe("");
        expect(captured.err).toContain("Telemetry enabled.");
        expect(captured.err).not.toContain("stays disabled");
      }),
  );

  it.effect("warns when an env var still opts out", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* runEnable({ CLERK_TELEMETRY_URL: TELEMETRY_URL, DO_NOT_TRACK: "1" });

      expect(Bun.stripANSI(captured.err)).toContain(
        "`DO_NOT_TRACK` is still set — telemetry stays disabled until it is unset.",
      );
    }),
  );

  it.effect("warns when the dev-build guard keeps it off", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* runEnable({});

      expect(captured.err).toContain("Telemetry enabled.");
      expect(Bun.stripANSI(captured.err)).toContain(
        "This is a dev build (`0.0.0-dev`) — telemetry stays disabled regardless.",
      );
    }),
  );
});
