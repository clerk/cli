import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { CLERK_ANDROID_MINIMUM_VERSION } from "./sdk.ts";
import { doctor } from "./doctor.ts";
import { applySetup, prepareSetup } from "./workflow.ts";
import {
  ApiAnswer,
  type AndroidFixtureOptions,
  createAndroidFixture,
  DEBUG_FINGERPRINT,
  DEBUG_SHA1,
  FAKE_GOOGLE_CLIENT_ID,
  FAKE_GOOGLE_CLIENT_SECRET,
  RELEASE_FINGERPRINT,
  fakeGoogleAPI,
  fakeNativeAPI,
  keystore,
  readProjectFile,
  runAndroidEffect,
  writeProjectFile,
} from "./test-helpers.ts";

function fixture(options: Parameters<typeof createAndroidFixture>[0] = {}) {
  const root = createAndroidFixture(options);
  const { api, state } = fakeNativeAPI();
  return {
    root,
    state,
    dependencies: {
      root,
      api,
      googleAPI: fakeGoogleAPI({ enabled: false }).api,
      debugKeystore: keystore(),
    },
  };
}
const options = (root: string, remote = true) => ({
  root,
  sdk: "core" as const,
  minimumVersion: CLERK_ANDROID_MINIMUM_VERSION,
  inspectOnly: true,
  remote: remote ? { applicationId: "app_test" } : undefined,
});
type Report = Effect.Success<ReturnType<typeof doctor>>;
const status = (report: Report) =>
  Object.fromEntries(report.checks.map((check) => [check.name, check.status]));

describe("Android doctor", () => {
  it.effect("an unconfigured project fails the local checks with remedies", () =>
    Effect.gen(function* () {
      const f = fixture({ minSdk: 21 });
      const report = yield* runAndroidEffect(doctor(options(f.root)), f.dependencies);
      expect(status(report)).toEqual({
        "Android module coverage": "pass",
        "SDK dependency": "warn",
        "SDK version requirement": "warn",
        "Kotlin compiler": "pass",
        minSdk: "fail",
        Manifest: "fail",
        "Clerk initialization": "fail",
        "Development publishable key": "warn",
        "Native API": "fail",
        "Native registration": "fail",
        "Google connection": "pass",
      });
      expect(report.status).toBe("failed");
      const failing = report.checks.filter((check) => check.status !== "pass");
      expect(failing.filter((check) => !check.remedy)).toEqual([]);
    }),
  );

  it.effect("a project clerk init set up passes, including this machine's fingerprint", () =>
    Effect.gen(function* () {
      const f = fixture();
      const report = yield* runAndroidEffect(
        Effect.gen(function* () {
          yield* applySetup(yield* prepareSetup({ ...options(f.root), inspectOnly: false }));
          return yield* doctor(options(f.root));
        }),
        f.dependencies,
      );
      expect(
        report.checks
          .filter((check) => !check.name.startsWith("Google"))
          .map((check) => check.status),
      ).toEqual(expect.arrayContaining(["pass"]));
      expect(
        report.checks
          .filter((check) => !check.name.startsWith("Google"))
          .every((check) => check.status === "pass"),
      ).toBe(true);
      expect(
        report.checks.find((check) => check.name === "Debug signing fingerprint")?.message,
      ).toContain(DEBUG_FINGERPRINT);
      expect(report.status).toBe("needs-verification");
      expect(JSON.stringify(report)).not.toContain("pk_test_");
    }),
  );

  it.effect("a registration without this machine's fingerprint is a failing finding", () =>
    Effect.gen(function* () {
      const f = fixture();
      f.state.enabled = true;
      f.state.registrations.push({
        object: "android_application",
        id: "androidapp_1",
        namespace: "android_app",
        package_name: "com.example.myapp",
        fingerprints: [RELEASE_FINGERPRINT],
      });
      const report = yield* runAndroidEffect(doctor(options(f.root)), f.dependencies);
      const registration = report.checks.find((check) => check.name === "Native registration")!;
      expect(registration.status).toBe("fail");
      expect(registration.message).toContain(DEBUG_FINGERPRINT);
      expect(registration.remedy).toContain("Native Applications page");
    }),
  );

  it.effect("an unreadable minSdk is a warning, and the other checks still run", () =>
    Effect.gen(function* () {
      const f = fixture();
      writeProjectFile(
        f.root,
        "app/build.gradle.kts",
        readProjectFile(f.root, "app/build.gradle.kts")!.replace(
          "minSdk = 24",
          "minSdk = libs.versions.minSdk.get().toInt()",
        ),
      );
      const report = yield* runAndroidEffect(doctor(options(f.root)), f.dependencies);
      expect(status(report).minSdk).toBe("warn");
      expect(status(report)["Native registration"]).toBe("fail");
    }),
  );

  it.effect("a literal key is compared with the linked instance's", () =>
    Effect.gen(function* () {
      const f = fixture({ application: "custom-initialized", internetPermission: true });
      const report = yield* runAndroidEffect(doctor(options(f.root)), f.dependencies);
      expect(status(report)["Development publishable key"]).toBe("pass");
      const path = "app/src/main/java/com/example/myapp/CustomApp.kt";
      writeProjectFile(
        f.root,
        path,
        readProjectFile(f.root, path)!.replace(/pk_test_[^"]+/, "pk_test_other"),
      );
      expect(
        status(yield* runAndroidEffect(doctor(options(f.root)), f.dependencies))[
          "Development publishable key"
        ],
      ).toBe("fail");
    }),
  );

  it.effect("an explicit fingerprint still reports why the debug certificate wasn't read", () =>
    Effect.gen(function* () {
      const f = fixture({ application: "custom-initialized", internetPermission: true });
      f.state.enabled = true;
      f.state.registrations.push({
        object: "android_application",
        id: "androidapp_1",
        namespace: "android_app",
        package_name: "com.example.myapp",
        fingerprints: [RELEASE_FINGERPRINT],
      });
      const report = yield* runAndroidEffect(
        doctor({ ...options(f.root), fingerprints: [RELEASE_FINGERPRINT] }),
        { root: f.root, api: f.dependencies.api, debugKeystore: keystore("no-keystore") },
      );
      const check = report.checks.find((item) => item.name === "Debug signing fingerprint")!;
      expect(check.status).toBe("warn");
      expect(check.message).toContain("No debug keystore");
      expect(report.identity.issues).toEqual([]);
    }),
  );

  it.effect("without a linked application the remote checks become one warning", () =>
    Effect.gen(function* () {
      const f = fixture();
      const report = yield* runAndroidEffect(doctor(options(f.root, false)), {
        root: f.root,
        api: f.dependencies.api,
        debugKeystore: keystore("no-keystore"),
      });
      expect(status(report)["Native registration"]).toBe("warn");
      expect(report.identity.fingerprints).toEqual([]);
    }),
  );

  it.effect("never blocks on what setup would refuse to edit", () =>
    Effect.gen(function* () {
      const f = fixture({ kotlin: "2.2.21" });
      const report = yield* runAndroidEffect(doctor(options(f.root)), f.dependencies);
      expect(status(report)["Kotlin compiler"]).toBe("fail");
    }),
  );
});

describe("Android doctor: Sign in with Google", () => {
  it.effect("Google off passes when nothing requires it", () =>
    Effect.gen(function* () {
      const f = fixture();
      const google = fakeGoogleAPI({ enabled: false });
      const report = yield* runAndroidEffect(doctor(options(f.root)), {
        ...f.dependencies,
        googleAPI: google.api,
      });
      expect(status(report)["Google connection"]).toBe("pass");
      expect(status(report)["Google Web client ID"]).toBeUndefined();
      expect(status(report)["Google Cloud Android client"]).toBeUndefined();
    }),
  );

  it.effect.each([
    ["--sign-in-with-google", { signInWithGoogle: true }, {}],
    ["the UI artifact", {}, { clerk: { product: "ui", version: "1.3.0" } }],
  ] satisfies [string, { signInWithGoogle?: boolean }, AndroidFixtureOptions][])(
    "reports Google off as warnings, with the remedy, when %s asks for it",
    ([_label, extra, fixtureOptions]) =>
      Effect.gen(function* () {
        const f = fixture(fixtureOptions);
        const google = fakeGoogleAPI({ enabled: false });
        const report = yield* runAndroidEffect(doctor({ ...options(f.root), ...extra }), {
          ...f.dependencies,
          googleAPI: google.api,
        });
        expect(status(report)["Google connection"]).toBe("warn");
        expect(status(report)["Google Web client ID"]).toBe("warn");
        expect(report.checks.find((check) => check.name === "Google connection")?.remedy).toContain(
          "--sign-in-with-google",
        );
        expect(status(report)["Google Cloud Android client"]).toBeUndefined();
      }),
  );

  it.effect("Google on shared credentials only warns for an app that doesn't ask for Google", () =>
    Effect.gen(function* () {
      const f = fixture();
      const google = fakeGoogleAPI({ enabled: true });
      const report = yield* runAndroidEffect(doctor(options(f.root)), {
        ...f.dependencies,
        googleAPI: google.api,
      });
      expect(status(report)["Google connection"]).toBe("pass");
      expect(status(report)["Google Web client ID"]).toBe("warn");
      // Google is on by default for development instances; an app that never uses it natively
      // isn't told to create an Android OAuth client.
      expect(status(report)["Google Cloud Android client"]).toBeUndefined();
    }),
  );

  it.effect("Google on without a Web client fails that check when the UI artifact is in use", () =>
    Effect.gen(function* () {
      const f = fixture({ clerk: { product: "ui", version: "1.3.0" } });
      const google = fakeGoogleAPI({ enabled: true });
      const report = yield* runAndroidEffect(doctor(options(f.root)), {
        ...f.dependencies,
        googleAPI: google.api,
      });
      expect(status(report)["Google connection"]).toBe("pass");
      expect(status(report)["Google Web client ID"]).toBe("fail");
      expect(status(report)["Google Cloud Android client"]).toBe("warn");
      expect(
        report.checks.find((check) => check.name === "Google Cloud Android client")?.message,
      ).toContain(DEBUG_SHA1);
    }),
  );

  it.effect("a configured connection passes, with the Android client left as a note", () =>
    Effect.gen(function* () {
      const f = fixture({ clerk: { product: "ui", version: "1.3.0" } });
      const google = fakeGoogleAPI({
        enabled: true,
        client_id: FAKE_GOOGLE_CLIENT_ID,
        client_secret: FAKE_GOOGLE_CLIENT_SECRET,
      });
      const report = yield* runAndroidEffect(doctor(options(f.root)), {
        ...f.dependencies,
        googleAPI: google.api,
      });
      expect(status(report)["Google connection"]).toBe("pass");
      expect(status(report)["Google Web client ID"]).toBe("pass");
      expect(status(report)["Google Cloud Android client"]).toBe("warn");
      expect(report.status).toBe("failed");
      expect(JSON.stringify(report)).not.toContain(FAKE_GOOGLE_CLIENT_SECRET);
    }),
  );

  it.effect("an unreadable connection is a warning, not a crash", () =>
    Effect.gen(function* () {
      const f = fixture();
      const report = yield* runAndroidEffect(doctor(options(f.root)), {
        ...f.dependencies,
        googleAPI: {
          fetchInstanceConfig: async () => {
            throw new ApiAnswer(403, '{"errors":[{"message":"forbidden"}]}');
          },
        },
      });
      expect(report.checks.find((check) => check.name === "Google connection")).toMatchObject({
        status: "warn",
        message: expect.stringContaining("forbidden"),
      });
    }),
  );
});
