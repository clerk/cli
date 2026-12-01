import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { captureLog } from "../../../test/lib/effect.ts";
import {
  applyGoogleConnection,
  auditGoogleConnection,
  auditGoogleHealth,
  googleCloudSteps,
  googleRedirectUri,
} from "./native-google.ts";
import {
  DEBUG_SHA1,
  FAKE_GOOGLE_CLIENT_ID,
  FAKE_GOOGLE_CLIENT_SECRET,
  fakeGoogleAPI,
  runAndroidEffect,
  type GoogleAPI,
  failureMessage,
} from "./test-helpers.ts";

const target = { applicationId: "app_test", instanceId: "ins_test" };
const credentials = { clientId: FAKE_GOOGLE_CLIENT_ID, clientSecret: FAKE_GOOGLE_CLIENT_SECRET };
const SHARED_FIELD = "SHARED_CREDENTIAL_FIELD_MUST_SURVIVE";

const health = (googleAPI: GoogleAPI) => runAndroidEffect(auditGoogleHealth(target), { googleAPI });
const audit = (googleAPI: GoogleAPI) =>
  runAndroidEffect(auditGoogleConnection(target), { googleAPI });
const blockerCodes = <E>(plan: Effect.Effect<{ blockers: { code: string }[] }, E>) =>
  plan.pipe(Effect.map(({ blockers }) => blockers.map((blocker) => blocker.code)));

describe("the Google connection", () => {
  it.effect("reads health without credentials leaving the module", () =>
    Effect.gen(function* () {
      const { api } = fakeGoogleAPI({
        enabled: true,
        client_id: FAKE_GOOGLE_CLIENT_ID,
        client_secret: FAKE_GOOGLE_CLIENT_SECRET,
      });
      const result = yield* health(api);
      expect(result).toEqual({
        status: "satisfied",
        credentials: "satisfied",
        current: { enabled: true, authenticatable: true, clientId: FAKE_GOOGLE_CLIENT_ID },
        blockers: [],
      });
      expect(JSON.stringify(result)).not.toContain(FAKE_GOOGLE_CLIENT_SECRET);
    }),
  );

  it.effect("a disabled connection without a client needs both", () =>
    Effect.gen(function* () {
      const { api } = fakeGoogleAPI({ enabled: false });
      const plan = yield* audit(api);
      expect(plan).toMatchObject({
        status: "ready",
        credentials: "required",
        configVersion: "v1_1234abcd",
      });
      expect(plan.actions).toHaveLength(2);
    }),
  );

  it.effect("Clerk's shared development credentials don't count as a Web client", () =>
    Effect.gen(function* () {
      const { api } = fakeGoogleAPI({ enabled: true, client_id: "" });
      const plan = yield* audit(api);
      expect(plan).toMatchObject({ status: "ready", credentials: "required" });
      expect(plan.actions).toEqual([expect.stringContaining("Set the Google Web client ID")]);
    }),
  );

  it.effect(
    "blocks on an unauthenticatable connection, a missing schema, or a missing version",
    () =>
      Effect.gen(function* () {
        const policy = fakeGoogleAPI({ enabled: true, authenticatable: false });
        expect(yield* blockerCodes(audit(policy.api))).toEqual(["google-authenticatable-conflict"]);
        const schema = fakeGoogleAPI({ enabled: false });
        schema.state.schemaMissing = true;
        expect(yield* blockerCodes(audit(schema.api))).toEqual(["google-config-unsupported"]);
        const version = fakeGoogleAPI({ enabled: false });
        version.state.noVersion = true;
        expect(yield* blockerCodes(audit(version.api))).toEqual([
          "google-config-version-unavailable",
        ]);
        const invalid = fakeGoogleAPI({ enabled: "yes" });
        expect(yield* blockerCodes(health(invalid.api))).toEqual(["google-config-invalid"]);
      }),
  );

  it.effect(
    "enables and sets the Web client with a dry run, an If-Match write, and a verifying read",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { api, state } = fakeGoogleAPI({ enabled: false, some_other_field: SHARED_FIELD });
        const plan = yield* audit(api);
        const checks: string[] = [];
        yield* runAndroidEffect(
          applyGoogleConnection(
            plan,
            credentials,
            Effect.sync(() => {
              checks.push("local");
            }),
          ),
          { googleAPI: api },
        );
        expect(state.events).toEqual(["google-dry-run", "google-apply"]);
        expect(checks).toEqual(["local"]);
        expect(state.connection).toEqual({
          enabled: true,
          authenticatable: true,
          client_id: FAKE_GOOGLE_CLIENT_ID,
          client_secret: FAKE_GOOGLE_CLIENT_SECRET,
          some_other_field: SHARED_FIELD,
        });
        expect(captured.err + captured.out).not.toContain(FAKE_GOOGLE_CLIENT_SECRET);
      }),
  );

  it.effect("leaves an existing Web client alone and only enables the connection", () =>
    Effect.gen(function* () {
      const { api, state } = fakeGoogleAPI({
        enabled: false,
        client_id: FAKE_GOOGLE_CLIENT_ID,
        client_secret: "EXISTING_SECRET_MUST_NOT_CHANGE",
      });
      const plan = yield* audit(api);
      expect(plan.credentials).toBe("satisfied");
      yield* runAndroidEffect(applyGoogleConnection(plan, credentials), { googleAPI: api });
      expect(state.patches).toEqual([{ enabled: true, authenticatable: true }]);
      expect(state.connection.client_secret).toBe("EXISTING_SECRET_MUST_NOT_CHANGE");
    }),
  );

  it.effect("a satisfied connection makes no write", () =>
    Effect.gen(function* () {
      const { api, state } = fakeGoogleAPI({ enabled: true, client_id: FAKE_GOOGLE_CLIENT_ID });
      yield* runAndroidEffect(applyGoogleConnection(yield* audit(api), undefined), {
        googleAPI: api,
      });
      expect(state.events).toEqual([]);
    }),
  );

  it.effect("refuses to apply without credentials when the connection needs them", () =>
    Effect.gen(function* () {
      const { api, state } = fakeGoogleAPI({ enabled: false });
      const plan = yield* audit(api);
      expect(
        yield* failureMessage(
          runAndroidEffect(applyGoogleConnection(plan, undefined), { googleAPI: api }),
        ),
      ).toContain("--google-client-secret-file");
      expect(state.events).toEqual([]);
    }),
  );

  it.effect("stops when the server's merge would change a field it doesn't own", () =>
    Effect.gen(function* () {
      const { api, state } = fakeGoogleAPI({ enabled: false, some_other_field: SHARED_FIELD });
      const plan = yield* audit(api);
      const patch = api.patchInstanceConfig;
      api.patchInstanceConfig = async (...args) => {
        const response = await patch(...args);
        (
          response.after as Record<string, Record<string, unknown>>
        ).connection_oauth_google!.some_other_field = "changed";
        return response;
      };
      expect(
        yield* failureMessage(
          runAndroidEffect(applyGoogleConnection(plan, credentials), { googleAPI: api }),
        ),
      ).toContain("did not match the approved change");
      expect(state.events).toEqual(["google-dry-run"]);
    }),
  );

  it("names the project's values in the Google Cloud steps", () => {
    const steps = googleCloudSteps({
      packageName: "com.example.app",
      sha1: DEBUG_SHA1,
      frontendHost: "fixture.clerk.accounts.dev",
    });
    expect(steps.join("\n")).toContain(
      "package name com.example.app and SHA-1 certificate fingerprint " + DEBUG_SHA1,
    );
    expect(steps.join("\n")).toContain(googleRedirectUri("fixture.clerk.accounts.dev"));
    expect(googleRedirectUri("x.clerk.accounts.dev")).toBe(
      "https://x.clerk.accounts.dev/v1/oauth_callback",
    );
    expect(googleCloudSteps({ packageName: "a.b" }).join("\n")).toContain(
      "<SHA-1 of your signing certificate",
    );
  });
});
