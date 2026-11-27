import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import * as telemetry from "../../startup/telemetry.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { exportPlatformKeys } from "./export/registry.ts";
import { sourceKeys } from "./sources/registry.ts";
import { recordMigrateSource } from "./telemetry.ts";

const record = (...args: Parameters<typeof recordMigrateSource>) =>
  runCommandEffect(recordMigrateSource(...args), fakePlatform().layer, "human");

describe("recordMigrateSource", () => {
  const setSource = spyOn(telemetry, "setTelemetryMigrateSource");
  afterEach(() => setSource.mockClear());
  afterAll(() => setSource.mockRestore());

  // Read from the registries, so a new built-in reports itself, not `custom`.
  test.each([...new Set([...sourceKeys(), ...exportPlatformKeys()])])(
    "reports the built-in %s by name",
    async (key) => {
      await record(key);
      expect(setSource).toHaveBeenCalledWith(key);
    },
  );

  test("reports a source someone wrote as custom, whatever its key", async () => {
    await record("auth0", { custom: true });
    expect(setSource).toHaveBeenCalledWith("custom");
  });

  test("reports a key this CLI doesn't ship as custom", async () => {
    await record("okta");
    expect(setSource).toHaveBeenCalledWith("custom");
  });
});
