import { afterEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { runCommandEffect } from "../../test/lib/command.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { _resetMode } from "../../startup/mode.ts";
import { telemetryEnableProgram } from "./enable.ts";

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
// Tests run as a dev build; the endpoint override is what lifts that guard.
const TELEMETRY_URL = "https://telemetry.clerk.test/v1/event";

function runEnable(env: Record<string, string>, mode: "human" | "agent" = "human") {
  const platform = fakePlatform({
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, ...env },
    files: { [CONFIG_PATH]: JSON.stringify({ profiles: {}, telemetryDisabled: true }) },
  });
  return {
    platform,
    exit: runCommandEffect(telemetryEnableProgram(), platform.layer, mode),
  };
}

describe("telemetry enable (Effect)", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    _resetMode();
  });

  test.each([["human" as const], ["agent" as const]])(
    "removes the opt-out and confirms without a warning (%s mode)",
    async (mode) => {
      const { platform, exit } = runEnable({ CLERK_TELEMETRY_URL: TELEMETRY_URL }, mode);

      expect(await exit).toStrictEqual(Exit.void);

      expect(JSON.parse(platform.files[CONFIG_PATH]!)).toStrictEqual({ profiles: {} });
      expect(captured.out).toBe("");
      expect(captured.err).toContain("Telemetry enabled.");
      expect(captured.err).not.toContain("stays disabled");
    },
  );

  test("warns when an env var still opts out", async () => {
    const { exit } = runEnable({ CLERK_TELEMETRY_URL: TELEMETRY_URL, DO_NOT_TRACK: "1" });

    await exit;

    expect(Bun.stripANSI(captured.err)).toContain(
      "`DO_NOT_TRACK` is still set — telemetry stays disabled until it is unset.",
    );
  });

  test("warns when the dev-build guard keeps it off", async () => {
    const { exit } = runEnable({});

    await exit;

    expect(captured.err).toContain("Telemetry enabled.");
    expect(Bun.stripANSI(captured.err)).toContain(
      "This is a dev build (`0.0.0-dev`) — telemetry stays disabled regardless.",
    );
  });
});
