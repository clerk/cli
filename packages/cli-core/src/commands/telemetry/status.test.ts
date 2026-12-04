import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { telemetryStatusProgram } from "./status.ts";

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
// Tests run as a dev build; the endpoint override is what lifts that guard.
const TELEMETRY_URL = "https://telemetry.clerk.test/v1/event";

const OPTED_OUT = JSON.stringify({ profiles: {}, telemetryDisabled: true });

function runStatus(
  env: Record<string, string>,
  mode: "human" | "agent" = "human",
  config?: string,
) {
  const platform = fakePlatform({
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, ...env },
    files: config === undefined ? {} : { [CONFIG_PATH]: config },
  });
  return runCommand(telemetryStatusProgram(), platform.layer, mode);
}

describe("telemetry status (Effect)", () => {
  it.effect("prints enabled and how to opt out", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      expect(yield* runStatus({ CLERK_TELEMETRY_URL: TELEMETRY_URL })).toStrictEqual(Exit.void);

      expect(captured.out.trim()).toBe("enabled");
      expect(Bun.stripANSI(captured.err)).toContain(
        "Opt out with `clerk telemetry disable` (or `CLERK_TELEMETRY_DISABLED=1`).",
      );
    }),
  );

  it.effect("names the env var that disables it", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* runStatus({ CLERK_TELEMETRY_DISABLED: "yes" });

      expect(captured.out.trim()).toBe("disabled");
      expect(Bun.stripANSI(captured.err)).toContain(
        "Disabled by the `CLERK_TELEMETRY_DISABLED` environment variable.",
      );
    }),
  );

  it.effect("points a persisted opt-out at `clerk telemetry enable`", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* runStatus({ CLERK_TELEMETRY_URL: TELEMETRY_URL }, "human", OPTED_OUT);

      expect(captured.out.trim()).toBe("disabled");
      expect(Bun.stripANSI(captured.err)).toContain(
        "Disabled via `clerk telemetry disable`. Re-enable with `clerk telemetry enable`.",
      );
    }),
  );

  it.effect("explains the dev-build guard", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* runStatus({});

      expect(captured.out.trim()).toBe("disabled");
      expect(Bun.stripANSI(captured.err)).toContain(
        "Disabled automatically for dev builds (`0.0.0-dev`).",
      );
    }),
  );

  it.effect.each([
    [{ CLERK_TELEMETRY_URL: TELEMETRY_URL }, undefined, { enabled: true }],
    [{ DO_NOT_TRACK: "1" }, undefined, { enabled: false, reason: "env", envVar: "DO_NOT_TRACK" }],
    [{ CLERK_TELEMETRY_URL: TELEMETRY_URL }, OPTED_OUT, { enabled: false, reason: "config" }],
    [{}, undefined, { enabled: false, reason: "dev-build" }],
  ] as [Record<string, string>, string | undefined, object][])(
    "agent mode prints the status as JSON only (%o)",
    ([env, config, expected]) =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        expect(yield* runStatus(env, "agent", config)).toStrictEqual(Exit.void);

        expect(JSON.parse(captured.out)).toStrictEqual(expected);
        expect(captured.err).toBe("");
      }),
  );
});
