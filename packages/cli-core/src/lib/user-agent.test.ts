import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { CliConfig } from "./config.ts";
import type { EnvLike } from "../startup/env-signals.ts";
import { ConfigError } from "./errors.ts";
import { markMigrateRequests } from "../startup/fetch.ts";
import { UserAgent } from "./user-agent.ts";
import { CURRENT_VERSION } from "../startup/version.ts";

const BASE = `Clerk-CLI/${CURRENT_VERSION} (Bun/${Bun.version}; ${process.platform}-${process.arch}`;

type Flags = { telemetryDisabled: boolean; telemetryNoticeShown: boolean } | "unreadable";

/**
 * A CliConfig whose flags come from `flags`, counting how often it is read.
 */
function fakeConfig(flags: Flags) {
  const state = { reads: 0 };
  const flag = (pick: (f: Exclude<Flags, "unreadable">) => boolean) =>
    Effect.suspend(() => {
      state.reads++;
      return flags === "unreadable"
        ? Effect.fail(new ConfigError({ path: "/fake/config.json", cause: new Error("EACCES") }))
        : Effect.succeed(pick(flags));
    });
  const layer = Layer.succeed(
    CliConfig,
    CliConfig.of({
      path: "/fake/config.json",
      read: Effect.die("not used"),
      write: () => Effect.die("not used"),
      auth: Effect.die("not used"),
      setAuth: () => Effect.die("not used"),
      clearAuth: Effect.die("not used"),
      telemetryDisabled: flag((f) => f.telemetryDisabled),
      setTelemetryDisabled: () => Effect.die("not used"),
      telemetryNoticeShown: flag((f) => f.telemetryNoticeShown),
      setEnvironment: () => Effect.die("not used"),
      relayEntry: () => Effect.die("not used"),
      setRelayEntry: () => Effect.die("not used"),
      setProfile: () => Effect.die("not used"),
      removeProfile: () => Effect.die("not used"),
      moveProfile: () => Effect.die("not used"),
      resolveProfile: () => Effect.die("not used"),
    }),
  );
  return { state, layer };
}

const DISCLOSED = { telemetryDisabled: false, telemetryNoticeShown: true };

// These run as a dev build; this variable lifts the guard, as for telemetry itself.
const RELEASE = { CLERK_TELEMETRY_URL: "https://telemetry.example.test" };

/**
 * The User-Agent for a `tag` request. `migrateMarked` stands in for
 * `markMigrateRequests`; `"process"` reads the process's real mark.
 */
const resolve = (
  env: EnvLike,
  flags: Flags = DISCLOSED,
  tag = "plapi",
  migrateMarked: boolean | "process" = false,
) =>
  Effect.gen(function* () {
    return yield* (yield* UserAgent).forTag(tag);
  }).pipe(
    Effect.provide(
      UserAgent.layerFrom(
        { ...RELEASE, ...env },
        migrateMarked === "process" ? undefined : () => migrateMarked,
      ).pipe(Layer.provide(fakeConfig(flags).layer)),
    ),
  );

describe("UserAgent", () => {
  it.effect("identifies the CLI, Bun and platform", () =>
    Effect.gen(function* () {
      expect(yield* resolve({})).toBe(`${BASE})`);
    }),
  );

  it.effect("adds the AI-agent segment once the notice has been shown", () =>
    Effect.gen(function* () {
      expect(yield* resolve({ CLAUDECODE: "1" })).toBe(`${BASE}; AIAgent/claude_code)`);
    }),
  );

  it.effect.each(["CLERK_TELEMETRY_DISABLED", "DO_NOT_TRACK"])(
    "omits the AI-agent segment when %s opts out",
    (envVar) =>
      Effect.gen(function* () {
        expect(yield* resolve({ CLAUDECODE: "1", [envVar]: "1" })).toBe(`${BASE})`);
      }),
  );

  it.effect("omits the AI-agent segment when telemetry is disabled in config", () =>
    Effect.gen(function* () {
      expect(
        yield* resolve(
          { CLAUDECODE: "1" },
          { telemetryDisabled: true, telemetryNoticeShown: true },
        ),
      ).toBe(`${BASE})`);
    }),
  );

  it.effect("omits the AI-agent segment before the notice has been shown", () =>
    Effect.gen(function* () {
      expect(
        yield* resolve(
          { CLAUDECODE: "1" },
          { telemetryDisabled: false, telemetryNoticeShown: false },
        ),
      ).toBe(`${BASE})`);
    }),
  );

  it.effect("CI is exempt from the notice", () =>
    Effect.gen(function* () {
      expect(
        yield* resolve(
          { CLAUDECODE: "1", CI: "true" },
          { telemetryDisabled: false, telemetryNoticeShown: false },
        ),
      ).toBe(`${BASE}; ci; AIAgent/claude_code)`);
    }),
  );

  it.effect("omits the AI-agent segment when the config cannot be read", () =>
    Effect.gen(function* () {
      expect(yield* resolve({ CLAUDECODE: "1" }, "unreadable")).toBe(`${BASE})`);
    }),
  );

  // Marks `clerk migrate`'s Backend API requests, under the same opt-outs.
  it.effect("adds the migrate segment once clerk migrate marks its requests", () =>
    Effect.gen(function* () {
      expect(yield* resolve({}, DISCLOSED, "bapi", true)).toBe(`${BASE}; migrate)`);
    }),
  );

  // The only test that touches the process-wide mark, which nothing unsets.
  it.effect("reads the mark clerk migrate sets on the process", () =>
    Effect.gen(function* () {
      expect(yield* resolve({}, DISCLOSED, "bapi", "process")).toBe(`${BASE})`);
      markMigrateRequests();
      expect(yield* resolve({}, DISCLOSED, "bapi", "process")).toBe(`${BASE}; migrate)`);
    }),
  );

  // Only Clerk's Backend API logs count migrations; other hosts never learn of one.
  it.effect("omits the migrate segment from a request that isn't to the Backend API", () =>
    Effect.gen(function* () {
      expect(yield* resolve({}, DISCLOSED, "plapi", true)).toBe(`${BASE})`);
    }),
  );

  it.effect("omits the migrate segment when nothing marks the requests", () =>
    Effect.gen(function* () {
      expect(yield* resolve({}, DISCLOSED, "bapi")).toBe(`${BASE})`);
    }),
  );

  it.effect("omits the migrate segment under an opt-out", () =>
    Effect.gen(function* () {
      expect(
        yield* resolve({}, { telemetryDisabled: true, telemetryNoticeShown: true }, "bapi", true),
      ).toBe(`${BASE})`);
    }),
  );

  it.effect("omits the migrate segment before the disclosure notice has been shown", () =>
    Effect.gen(function* () {
      expect(
        yield* resolve({}, { telemetryDisabled: false, telemetryNoticeShown: false }, "bapi", true),
      ).toBe(`${BASE})`);
    }),
  );

  // Our own testing with dev builds must not count as usage, as with the events.
  it.effect("omits both segments from a dev build, even in CI", () =>
    Effect.gen(function* () {
      expect(
        yield* resolve(
          { CLAUDECODE: "1", CI: "1", CLERK_TELEMETRY_URL: "" },
          DISCLOSED,
          "bapi",
          true,
        ),
      ).toBe(`${BASE}; ci)`);
    }),
  );

  it.effect("is computed once per run", () =>
    Effect.gen(function* () {
      const config = fakeConfig(DISCLOSED);

      const [first, second] = yield* Effect.gen(function* () {
        const userAgent = yield* UserAgent;
        return [yield* userAgent.forTag("plapi"), yield* userAgent.forTag("bapi")];
      }).pipe(
        Effect.provide(UserAgent.layerFrom(RELEASE, () => false).pipe(Layer.provide(config.layer))),
      );

      expect(first).toBe(second);
      // One read per flag, on the first request only.
      expect(config.state.reads).toBe(2);
    }),
  );

  it.effect("is not computed until first requested", () =>
    Effect.gen(function* () {
      const config = fakeConfig(DISCLOSED);

      yield* Effect.gen(function* () {
        yield* UserAgent;
      }).pipe(Effect.provide(UserAgent.layerFrom({}).pipe(Layer.provide(config.layer))));

      expect(config.state.reads).toBe(0);
    }),
  );
});
