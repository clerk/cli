import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { PlapiRequestError } from "../../../lib/errors.ts";
import {
  applyRemote,
  auditRemote,
  matchingRegistration,
  remoteActions,
  type RemoteContext,
  type RemotePlan,
} from "./remote.ts";
import {
  ApiAnswer,
  DEBUG_FINGERPRINT,
  FIXTURE_KEY,
  RELEASE_FINGERPRINT,
  fakeNativeAPI,
  runAndroidEffect,
  type NativeAndroidAPI,
  failureMessage,
} from "./test-helpers.ts";

/** The error `effect` fails with. */
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect);

const context: RemoteContext = {
  applicationId: "app_test",
  instanceId: "ins_test",
  publishableKey: FIXTURE_KEY,
  frontendHost: "fixture.clerk.accounts.dev",
  packageName: "com.example.app",
  fingerprints: [DEBUG_FINGERPRINT],
};
const registration = (
  fingerprints: string[],
  packageName = "com.example.app",
  namespace = "android_app",
) => ({
  object: "android_application" as const,
  id: "androidapp_1",
  namespace,
  package_name: packageName,
  fingerprints,
});

const audit = (api: NativeAndroidAPI, remote: RemoteContext = context) =>
  runAndroidEffect(auditRemote(remote), { api });
const apply = (api: NativeAndroidAPI, plan: RemotePlan) =>
  runAndroidEffect(applyRemote(plan), { api });

describe("registrations", () => {
  it("matches the package exactly and accepts extra fingerprints", () => {
    expect(
      matchingRegistration(context, [registration([DEBUG_FINGERPRINT, RELEASE_FINGERPRINT])]),
    ).toEqual({ registration: expect.objectContaining({ id: "androidapp_1" }) });
    expect(
      matchingRegistration(context, [registration([DEBUG_FINGERPRINT], "com.example.App")]),
    ).toEqual({});
    expect(
      matchingRegistration(context, [registration(["ab".repeat(32)])]).registration,
    ).toBeDefined();
  });

  it("a registration that lacks a known fingerprint is kept, with the Dashboard remedy as a blocker", () => {
    expect(matchingRegistration(context, [registration([RELEASE_FINGERPRINT])])).toMatchObject({
      registration: { id: "androidapp_1" },
      blocker: expect.stringContaining("Native Applications page"),
    });
    expect(matchingRegistration(context, [registration([])]).blocker).toContain("no fingerprints");
    const plan = remoteActions(context, false, [registration([RELEASE_FINGERPRINT])]);
    expect(plan.actions).toEqual(["enable-native-api"]);
    expect(plan.blocker).toBeDefined();
  });

  it.effect(
    "applying a blocked plan enables Native API and reports the registration as manual",
    () =>
      Effect.gen(function* () {
        const { api, state } = fakeNativeAPI();
        state.registrations.push(registration([RELEASE_FINGERPRINT]));
        const plan = yield* audit(api);
        expect(yield* apply(api, plan)).toBe("manual");
        expect(state.enabled).toBe(true);
        expect(state.registrations).toHaveLength(1);
        expect(yield* apply(api, yield* audit(api))).toBe("manual");
      }),
  );

  it("refuses duplicate or foreign-namespace registrations", () => {
    expect(() =>
      matchingRegistration(context, [
        registration([DEBUG_FINGERPRINT]),
        registration([DEBUG_FINGERPRINT]),
      ]),
    ).toThrow("2 registrations");
    expect(() =>
      matchingRegistration(context, [registration([DEBUG_FINGERPRINT], "com.example.app", "web")]),
    ).toThrow('namespace "web"');
  });

  it("lists what the instance still needs", () => {
    expect(remoteActions(context, false, []).actions).toEqual([
      "register-application",
      "enable-native-api",
    ]);
    expect(remoteActions(context, true, [registration([DEBUG_FINGERPRINT])]).actions).toEqual([]);
  });
});

describe("applying remote setup", () => {
  it.effect(
    "registers with a deterministic idempotency key, then enables Native API, then verifies",
    () =>
      Effect.gen(function* () {
        const { api, state } = fakeNativeAPI();
        const plan = yield* audit(api);
        expect(plan.actions).toEqual(["register-application", "enable-native-api"]);
        expect(yield* apply(api, plan)).toBe("verified");
        expect(state.events).toEqual(["register", "enable-native"]);
        expect(state.registrations[0]).toMatchObject({
          namespace: "android_app",
          package_name: "com.example.app",
          fingerprints: [DEBUG_FINGERPRINT],
        });
        expect(state.keys[0]).toMatch(/^android-init-[a-f0-9]{64}$/);
        const { api: again, state: second } = fakeNativeAPI();
        yield* apply(again, yield* audit(again));
        expect(second.keys).toEqual(state.keys);
      }),
  );

  it.effect("a rerun changes nothing", () =>
    Effect.gen(function* () {
      const { api, state } = fakeNativeAPI();
      yield* apply(api, yield* audit(api));
      state.events.length = 0;
      const plan = yield* audit(api);
      expect(plan.actions).toEqual([]);
      yield* apply(api, plan);
      expect(state.events).toEqual([]);
    }),
  );

  it.effect("reconciles a registration whose response was lost", () =>
    Effect.gen(function* () {
      const { api, state } = fakeNativeAPI();
      state.lostCreate = true;
      yield* apply(api, yield* audit(api));
      expect(state.registrations).toHaveLength(1);
    }),
  );

  it.effect("reports a failed registration and never registers twice", () =>
    Effect.gen(function* () {
      const { api, state } = fakeNativeAPI();
      state.createError = new ApiAnswer(500, "{}");
      const plan = yield* audit(api);
      expect(yield* failure(apply(api, plan))).toBeInstanceOf(PlapiRequestError);
      expect(state.events).toEqual(["register"]);
      expect(state.enabled).toBe(false);
    }),
  );

  it.effect("needs a fingerprint to register", () =>
    Effect.gen(function* () {
      const { api } = fakeNativeAPI();
      const plan = yield* audit(api, { ...context, fingerprints: [] });
      expect(yield* failureMessage(apply(api, plan))).toContain("--android-fingerprint");
    }),
  );

  it.effect("refuses a stale plan", () =>
    Effect.gen(function* () {
      const { api, state } = fakeNativeAPI();
      const plan = yield* audit(api);
      state.changedKey = true;
      expect(yield* failureMessage(apply(api, plan))).toContain("instance key changed");
      state.changedKey = false;
      state.production = true;
      expect(yield* failureMessage(apply(api, plan))).toContain("exactly one development instance");
    }),
  );
});
