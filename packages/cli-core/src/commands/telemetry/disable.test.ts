import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { telemetryDisableProgram } from "./disable.ts";

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;

describe("telemetry disable (Effect)", () => {
  it.effect.each([["human" as const], ["agent" as const]])(
    "persists the opt-out, sheds the machine id, and confirms (%s mode)",
    ([mode]) =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const platform = fakePlatform({
          env: { CLERK_CONFIG_DIR: CONFIG_DIR },
          files: { [CONFIG_PATH]: JSON.stringify({ profiles: {}, machineUuid: "uuid_1" }) },
        });

        expect(yield* runCommand(telemetryDisableProgram(), platform.layer, mode)).toStrictEqual(
          Exit.void,
        );

        expect(JSON.parse(platform.files[CONFIG_PATH]!)).toStrictEqual({
          profiles: {},
          telemetryDisabled: true,
        });
        expect(captured.out).toBe("");
        expect(captured.err).toContain(
          "Telemetry disabled. Nothing will be sent from this machine.",
        );
      }),
  );
});
