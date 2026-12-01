import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Telemetry } from "../../lib/telemetry.ts";
import { exportPlatformKeys } from "./export/registry.ts";
import { sourceKeys } from "./sources/registry.ts";
import { recordMigrateSource } from "./telemetry.ts";

/** Runs `recordMigrateSource` and returns the sources it set on telemetry. */
const record = (...args: Parameters<typeof recordMigrateSource>) =>
  Effect.gen(function* () {
    const sources: string[] = [];
    yield* recordMigrateSource(...args).pipe(
      Effect.provide(
        Layer.mock(Telemetry, {
          setMigrateSource: (source: string) => Effect.sync(() => void sources.push(source)),
        }),
      ),
    );
    return sources;
  });

describe("recordMigrateSource", () => {
  // Read from the registries, so a new built-in reports itself, not `custom`.
  it.effect.each([...new Set([...sourceKeys(), ...exportPlatformKeys()])])(
    "reports the built-in %s by name",
    (key) =>
      Effect.gen(function* () {
        expect(yield* record(key)).toEqual([key]);
      }),
  );

  it.effect("reports a source someone wrote as custom, whatever its key", () =>
    Effect.gen(function* () {
      expect(yield* record("auth0", { custom: true })).toEqual(["custom"]);
    }),
  );

  it.effect("reports a key this CLI doesn't ship as custom", () =>
    Effect.gen(function* () {
      expect(yield* record("okta")).toEqual(["custom"]);
    }),
  );
});
