import { describe, expect, test } from "bun:test";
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
  runAndroid,
  type NativeAndroidAPI,
} from "./test-helpers.ts";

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
  runAndroid(auditRemote(remote), { api });
const apply = (api: NativeAndroidAPI, plan: RemotePlan) => runAndroid(applyRemote(plan), { api });

describe("registrations", () => {
  test("matches the package exactly and accepts extra fingerprints", () => {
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

  test("a registration that lacks a known fingerprint is kept, with the Dashboard remedy as a blocker", () => {
    expect(matchingRegistration(context, [registration([RELEASE_FINGERPRINT])])).toMatchObject({
      registration: { id: "androidapp_1" },
      blocker: expect.stringContaining("Native Applications page"),
    });
    expect(matchingRegistration(context, [registration([])]).blocker).toContain("no fingerprints");
    const plan = remoteActions(context, false, [registration([RELEASE_FINGERPRINT])]);
    expect(plan.actions).toEqual(["enable-native-api"]);
    expect(plan.blocker).toBeDefined();
  });

  test("applying a blocked plan enables Native API and reports the registration as manual", async () => {
    const { api, state } = fakeNativeAPI();
    state.registrations.push(registration([RELEASE_FINGERPRINT]));
    const plan = await audit(api);
    expect(await apply(api, plan)).toBe("manual");
    expect(state.enabled).toBe(true);
    expect(state.registrations).toHaveLength(1);
    expect(await apply(api, await audit(api))).toBe("manual");
  });

  test("refuses duplicate or foreign-namespace registrations", () => {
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

  test("lists what the instance still needs", () => {
    expect(remoteActions(context, false, []).actions).toEqual([
      "register-application",
      "enable-native-api",
    ]);
    expect(remoteActions(context, true, [registration([DEBUG_FINGERPRINT])]).actions).toEqual([]);
  });
});

describe("applying remote setup", () => {
  test("registers with a deterministic idempotency key, then enables Native API, then verifies", async () => {
    const { api, state } = fakeNativeAPI();
    const plan = await audit(api);
    expect(plan.actions).toEqual(["register-application", "enable-native-api"]);
    expect(await apply(api, plan)).toBe("verified");
    expect(state.events).toEqual(["register", "enable-native"]);
    expect(state.registrations[0]).toMatchObject({
      namespace: "android_app",
      package_name: "com.example.app",
      fingerprints: [DEBUG_FINGERPRINT],
    });
    expect(state.keys[0]).toMatch(/^android-init-[a-f0-9]{64}$/);
    const { api: again, state: second } = fakeNativeAPI();
    await apply(again, await audit(again));
    expect(second.keys).toEqual(state.keys);
  });

  test("a rerun changes nothing", async () => {
    const { api, state } = fakeNativeAPI();
    await apply(api, await audit(api));
    state.events.length = 0;
    const plan = await audit(api);
    expect(plan.actions).toEqual([]);
    await apply(api, plan);
    expect(state.events).toEqual([]);
  });

  test("reconciles a registration whose response was lost", async () => {
    const { api, state } = fakeNativeAPI();
    state.lostCreate = true;
    await apply(api, await audit(api));
    expect(state.registrations).toHaveLength(1);
  });

  test("reports a failed registration and never registers twice", async () => {
    const { api, state } = fakeNativeAPI();
    state.createError = new ApiAnswer(500, "{}");
    const plan = await audit(api);
    await expect(apply(api, plan)).rejects.toBeInstanceOf(PlapiRequestError);
    expect(state.events).toEqual(["register"]);
    expect(state.enabled).toBe(false);
  });

  test("needs a fingerprint to register", async () => {
    const { api } = fakeNativeAPI();
    const plan = await audit(api, { ...context, fingerprints: [] });
    await expect(apply(api, plan)).rejects.toThrow("--android-fingerprint");
  });

  test("refuses a stale plan", async () => {
    const { api, state } = fakeNativeAPI();
    const plan = await audit(api);
    state.changedKey = true;
    await expect(apply(api, plan)).rejects.toThrow("instance key changed");
    state.changedKey = false;
    state.production = true;
    await expect(apply(api, plan)).rejects.toThrow("exactly one development instance");
  });
});
