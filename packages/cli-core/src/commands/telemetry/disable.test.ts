import { afterEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { runCommandEffect } from "../../test/lib/command.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { _resetMode } from "../../startup/mode.ts";
import { telemetryDisableProgram } from "./disable.ts";

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;

describe("telemetry disable (Effect)", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    _resetMode();
  });

  test.each([["human" as const], ["agent" as const]])(
    "persists the opt-out, sheds the machine id, and confirms (%s mode)",
    async (mode) => {
      const platform = fakePlatform({
        env: { CLERK_CONFIG_DIR: CONFIG_DIR },
        files: { [CONFIG_PATH]: JSON.stringify({ profiles: {}, machineUuid: "uuid_1" }) },
      });

      expect(await runCommandEffect(telemetryDisableProgram(), platform.layer, mode)).toStrictEqual(
        Exit.void,
      );

      expect(JSON.parse(platform.files[CONFIG_PATH]!)).toStrictEqual({
        profiles: {},
        telemetryDisabled: true,
      });
      expect(captured.out).toBe("");
      expect(captured.err).toContain("Telemetry disabled. Nothing will be sent from this machine.");
    },
  );
});
