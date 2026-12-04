import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { CliConfig } from "./config.ts";
import type { EnvLike } from "../startup/env-signals.ts";
import { ConfigError } from "./errors.ts";
import { _resetUserAgentCache, markMigrateRequests } from "../startup/fetch.ts";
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

const resolve = (env: EnvLike, flags: Flags = DISCLOSED, tag = "plapi") =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* UserAgent).forTag(tag);
    }).pipe(
      Effect.provide(
        UserAgent.layerFrom({ ...RELEASE, ...env }).pipe(Layer.provide(fakeConfig(flags).layer)),
      ),
    ),
  );

describe("UserAgent", () => {
  afterEach(() => {
    _resetUserAgentCache();
  });

  test("identifies the CLI, Bun and platform", async () => {
    expect(await resolve({})).toBe(`${BASE})`);
  });

  test("adds the AI-agent segment once the notice has been shown", async () => {
    expect(await resolve({ CLAUDECODE: "1" })).toBe(`${BASE}; AIAgent/claude_code)`);
  });

  test.each([["CLERK_TELEMETRY_DISABLED"], ["DO_NOT_TRACK"]])(
    "omits the AI-agent segment when %s opts out",
    async (envVar) => {
      expect(await resolve({ CLAUDECODE: "1", [envVar]: "1" })).toBe(`${BASE})`);
    },
  );

  test("omits the AI-agent segment when telemetry is disabled in config", async () => {
    expect(
      await resolve({ CLAUDECODE: "1" }, { telemetryDisabled: true, telemetryNoticeShown: true }),
    ).toBe(`${BASE})`);
  });

  test("omits the AI-agent segment before the notice has been shown", async () => {
    expect(
      await resolve({ CLAUDECODE: "1" }, { telemetryDisabled: false, telemetryNoticeShown: false }),
    ).toBe(`${BASE})`);
  });

  test("CI is exempt from the notice", async () => {
    expect(
      await resolve(
        { CLAUDECODE: "1", CI: "true" },
        { telemetryDisabled: false, telemetryNoticeShown: false },
      ),
    ).toBe(`${BASE}; ci; AIAgent/claude_code)`);
  });

  test("omits the AI-agent segment when the config cannot be read", async () => {
    expect(await resolve({ CLAUDECODE: "1" }, "unreadable")).toBe(`${BASE})`);
  });

  // Marks `clerk migrate`'s Backend API requests, under the same opt-outs.
  test("adds the migrate segment once clerk migrate marks its requests", async () => {
    markMigrateRequests();
    expect(await resolve({}, DISCLOSED, "bapi")).toBe(`${BASE}; migrate)`);
  });

  // Only Clerk's Backend API logs count migrations; other hosts never learn of one.
  test("omits the migrate segment from a request that isn't to the Backend API", async () => {
    markMigrateRequests();
    expect(await resolve({}, DISCLOSED, "plapi")).toBe(`${BASE})`);
  });

  test("omits the migrate segment when nothing marks the requests", async () => {
    expect(await resolve({}, DISCLOSED, "bapi")).toBe(`${BASE})`);
  });

  test("omits the migrate segment under an opt-out", async () => {
    markMigrateRequests();
    expect(await resolve({}, { telemetryDisabled: true, telemetryNoticeShown: true }, "bapi")).toBe(
      `${BASE})`,
    );
  });

  test("omits the migrate segment before the disclosure notice has been shown", async () => {
    markMigrateRequests();
    expect(
      await resolve({}, { telemetryDisabled: false, telemetryNoticeShown: false }, "bapi"),
    ).toBe(`${BASE})`);
  });

  // Our own testing with dev builds must not count as usage, as with the events.
  test("omits both segments from a dev build, even in CI", async () => {
    markMigrateRequests();
    expect(
      await resolve({ CLAUDECODE: "1", CI: "1", CLERK_TELEMETRY_URL: "" }, DISCLOSED, "bapi"),
    ).toBe(`${BASE}; ci)`);
  });

  test("is computed once per run", async () => {
    const config = fakeConfig(DISCLOSED);

    const [first, second] = await Effect.runPromise(
      Effect.gen(function* () {
        const userAgent = yield* UserAgent;
        return [yield* userAgent.forTag("plapi"), yield* userAgent.forTag("bapi")];
      }).pipe(Effect.provide(UserAgent.layerFrom(RELEASE).pipe(Layer.provide(config.layer)))),
    );

    expect(first).toBe(second);
    // One read per flag, on the first request only.
    expect(config.state.reads).toBe(2);
  });

  test("is not computed until first requested", async () => {
    const config = fakeConfig(DISCLOSED);

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* UserAgent;
      }).pipe(Effect.provide(UserAgent.layerFrom({}).pipe(Layer.provide(config.layer)))),
    );

    expect(config.state.reads).toBe(0);
  });
});
