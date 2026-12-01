import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  AndroidGoogleCredentialsRequiredError,
  AndroidIdentityRequiredError,
} from "../../../lib/errors.ts";
import type { SpawnedCommand } from "../../../test/lib/platform.ts";
import { CLERK_ANDROID_MINIMUM_VERSION } from "./sdk.ts";
import {
  applySetup,
  describePreview,
  prepareSetup,
  requiredGoogleCredentials,
  type SetupOptions,
} from "./workflow.ts";
import {
  createAndroidFixture,
  DEBUG_FINGERPRINT,
  DEBUG_SHA1,
  FAKE_GOOGLE_CLIENT_ID,
  FAKE_GOOGLE_CLIENT_SECRET,
  FIXTURE_KEY,
  RELEASE_FINGERPRINT,
  fakeGoogleAPI,
  fakeNativeAPI,
  keystore,
  keytoolRuns,
  projectAt,
  projectEntries,
  readProjectFile,
  runAndroidEffect,
  runAndroidExitEffect,
  writeProjectFile,
  failureMessage,
} from "./test-helpers.ts";

/** The error `effect` fails with. */
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect);

/** A fixture project, committed to its fake Git repository. */
function fixture(options: Parameters<typeof createAndroidFixture>[0] = {}) {
  const root = createAndroidFixture(options);
  const project = projectAt(root);
  project.gitInit();
  project.gitCommit();
  return root;
}
const setup = (root: string, extra: Partial<SetupOptions> = {}): SetupOptions => ({
  root,
  sdk: "core",
  minimumVersion: CLERK_ANDROID_MINIMUM_VERSION,
  remote: { applicationId: "app_test" },
  ...extra,
});
const read = (root: string, path: string) => readProjectFile(root, path);
const editFile = (root: string, path: string, change: (source: string) => string) =>
  writeProjectFile(root, path, change(read(root, path)!));
const isGit = (spawned: SpawnedCommand, subcommand: string) =>
  spawned.command === "git" && spawned.args.includes(subcommand);

describe("Android setup workflow", () => {
  it.effect("sets up a plain project: local edits, registration, Native API, handoff", () =>
    Effect.gen(function* () {
      const root = fixture({ minSdk: 23 });
      const { api, state } = fakeNativeAPI();
      const deps = { root, api, debugKeystore: keystore() };
      const preview = yield* runAndroidEffect(prepareSetup(setup(root)), deps);
      expect(preview.remote?.actions).toEqual(["register-application", "enable-native-api"]);
      expect(preview.identity?.fingerprints).toEqual([DEBUG_FINGERPRINT]);
      const described = describePreview(preview);
      expect(JSON.stringify(described)).not.toContain(FIXTURE_KEY);
      expect(described.remote).toMatchObject({
        packageName: "com.example.myapp",
        fingerprints: [DEBUG_FINGERPRINT],
      });
      const result = yield* runAndroidEffect(applySetup(preview), deps);
      expect(result).toMatchObject({
        status: "requires-build-and-verification",
        local: "updated",
        remote: "verified",
        backups: [],
        identity: { applicationId: "com.example.myapp", fingerprints: [DEBUG_FINGERPRINT] },
      });
      expect(result.changedFiles).toEqual([
        "app/build.gradle.kts",
        "app/src/main/java/com/example/myapp/ClerkApplication.kt",
        "app/src/main/AndroidManifest.xml",
        "app/src/main/res/values/clerk.xml",
      ]);
      expect(read(root, "app/src/main/res/values/clerk.xml")).toContain(FIXTURE_KEY);
      expect(read(root, "app/build.gradle.kts")).toContain("minSdk = 24");
      expect(state.enabled).toBe(true);
      expect(state.registrations).toHaveLength(1);
      expect(result.handoff).toMatchObject({
        kind: "clerk-android-integration",
        status: "requires-build-and-verification",
        publishableKey: FIXTURE_KEY,
        completed: expect.arrayContaining([expect.objectContaining({ id: "initialize-clerk" })]),
      });
      expect(
        result.handoff.tasks.find((task) => task.id === "build-module")?.instructions,
      ).toContain("./gradlew :app:assembleDebug");
      expect(result.handoff.tasks.some((task) => task.id === "optional-sign-in-ui")).toBe(false);
      // Clean tracked files were backed up and the backups removed once git could restore them.
      expect(projectEntries(root)).not.toContain(".clerk");
      // A rerun changes nothing and reports the same status.
      const again = yield* runAndroidEffect(
        applySetup(yield* runAndroidEffect(prepareSetup(setup(root)), deps)),
        deps,
      );
      expect(again).toMatchObject({
        status: "requires-build-and-verification",
        local: "unchanged",
        remote: "verified",
        changedFiles: [],
      });
      expect(state.registrations).toHaveLength(1);
    }),
  );

  it.effect(
    "a registration that lacks this machine's fingerprint still gets local setup, with the remote side manual",
    () =>
      Effect.gen(function* () {
        const root = fixture();
        const { api, state } = fakeNativeAPI();
        state.registrations.push({
          object: "android_application",
          id: "androidapp_1",
          namespace: "android_app",
          package_name: "com.example.myapp",
          fingerprints: [RELEASE_FINGERPRINT],
        });
        const deps = { root, api, debugKeystore: keystore() };
        const preview = yield* runAndroidEffect(prepareSetup(setup(root)), deps);
        expect(preview.remote?.blocker).toContain(DEBUG_FINGERPRINT);
        expect(preview.remote?.actions).toEqual(["enable-native-api"]);
        expect(describePreview(preview).remote).toMatchObject({
          blocker: expect.stringContaining("Native Applications page"),
        });
        const result = yield* runAndroidEffect(applySetup(preview), deps);
        expect(result).toMatchObject({
          status: "manual-steps-required",
          local: "updated",
          remote: "manual",
        });
        expect(result.message).toContain("Native Applications page");
        expect(state.enabled).toBe(true);
        expect(state.registrations).toHaveLength(1);
        expect(
          result.handoff.remaining.find((item) => item.id === "native-registration")?.detail,
        ).toContain(DEBUG_FINGERPRINT);
        expect(read(root, "app/src/main/res/values/clerk.xml")).toContain(FIXTURE_KEY);
      }),
  );

  it.effect("the build task in the handoff follows settings.gradle", () =>
    Effect.gen(function* () {
      const root = fixture();
      writeProjectFile(
        root,
        "settings.gradle.kts",
        'include(":phone")\nproject(":phone").projectDir = file("app")\n',
      );
      projectAt(root).gitCommit();
      const { api } = fakeNativeAPI();
      const deps = { root, api, debugKeystore: keystore() };
      const result = yield* runAndroidEffect(
        applySetup(yield* runAndroidEffect(prepareSetup(setup(root)), deps)),
        deps,
      );
      expect(
        result.handoff.tasks.find((task) => task.id === "build-module")?.instructions,
      ).toContain("./gradlew :phone:assembleDebug");
      expect(result.handoff.context).toMatchObject({ module: "app", gradlePath: ":phone" });
    }),
  );

  it.effect("a registration conflict in the preview is dropped from the stale check", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api, state } = fakeNativeAPI();
      state.registrations.push({
        object: "android_application",
        id: "androidapp_1",
        namespace: "android_app",
        package_name: "com.example.myapp",
        fingerprints: [RELEASE_FINGERPRINT],
      });
      const deps = { root, api, debugKeystore: keystore() };
      const preview = yield* runAndroidEffect(prepareSetup(setup(root)), deps);
      // The Dashboard added the fingerprint between preview and apply: registration is verified.
      state.registrations[0]!.fingerprints.push(DEBUG_FINGERPRINT);
      expect((yield* runAndroidEffect(applySetup(preview), deps)).remote).toBe("verified");
    }),
  );

  it.effect("asks for a fingerprint when none is known and nothing is registered", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api } = fakeNativeAPI();
      const deps = { root, api, debugKeystore: keystore("no-keytool") };
      expect(yield* failure(runAndroidEffect(prepareSetup(setup(root)), deps))).toBeInstanceOf(
        AndroidIdentityRequiredError,
      );
      // An explicit fingerprint is enough, and the unread keystore isn't a step to take.
      const preview = yield* runAndroidEffect(
        prepareSetup(setup(root, { fingerprints: ["ab".repeat(32)] })),
        deps,
      );
      expect(preview.identity?.fingerprints).toEqual([DEBUG_FINGERPRINT]);
      expect(preview.identity?.issues).toEqual([]);
      expect(
        preview.local.postInstructions.some((line) => line.includes("keytool was not found")),
      ).toBe(false);
      const result = yield* runAndroidEffect(applySetup(preview), deps);
      expect(result.status).toBe("requires-build-and-verification");
      expect(result.handoff.remaining.map((item) => item.id)).not.toContain("debug-fingerprint");
      expect(result.identity?.fingerprintSources.debugKeystore).toBe("no-keytool");
    }),
  );

  it.effect("a debug build type with its own signing config needs --android-fingerprint", () =>
    Effect.gen(function* () {
      const root = fixture();
      editFile(root, "app/build.gradle.kts", (source) =>
        source.replace(
          "android {",
          'android {\n    signingConfigs {\n        getByName("debug") {\n            storeFile = file("../keystores/debug.keystore")\n        }\n    }',
        ),
      );
      projectAt(root).gitCommit();
      const { api } = fakeNativeAPI();
      const deps = { root, api, debugKeystore: keystore() };
      expect(yield* failure(runAndroidEffect(prepareSetup(setup(root)), deps))).toMatchObject({
        identity: { debug: { status: "custom-signing" } },
      });
      const preview = yield* runAndroidEffect(
        prepareSetup(setup(root, { fingerprints: [RELEASE_FINGERPRINT] })),
        deps,
      );
      expect(preview.identity?.fingerprints).toEqual([RELEASE_FINGERPRINT]);
    }),
  );

  it.effect("an existing registration is reused without a known fingerprint, with a warning", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api, state } = fakeNativeAPI();
      state.enabled = true;
      state.registrations.push({
        object: "android_application",
        id: "androidapp_1",
        namespace: "android_app",
        package_name: "com.example.myapp",
        fingerprints: [RELEASE_FINGERPRINT],
      });
      const preview = yield* runAndroidEffect(prepareSetup(setup(root)), {
        root,
        api,
        debugKeystore: keystore("no-keystore"),
      });
      expect(preview.remote?.actions).toEqual([]);
      const result = yield* runAndroidEffect(applySetup(preview), { root, api });
      expect(result.status).toBe("manual-steps-required");
      expect(result.handoff.remaining.map((item) => item.id)).toContain("debug-fingerprint");
    }),
  );

  it.effect(
    "an Application initialized with another instance's key leaves the key as a remaining step",
    () =>
      Effect.gen(function* () {
        const { api } = fakeNativeAPI();
        const run = (root: string) =>
          Effect.gen(function* () {
            const deps = { root, api, debugKeystore: keystore() };
            return yield* runAndroidEffect(
              applySetup(yield* runAndroidEffect(prepareSetup(setup(root)), deps)),
              deps,
            );
          });
        const source = "app/src/main/java/com/example/myapp/CustomApp.kt";
        const matching = fixture({ application: "custom-initialized" });
        const ok = yield* run(matching);
        expect(ok.handoff.remaining.map((item) => item.id)).not.toContain("publishable-key");
        expect(ok.handoff.completed).toContainEqual({
          id: "initialize-clerk",
          detail: "The registered Application subclass initializes Clerk with its own key.",
        });

        const other = fixture({ application: "custom-initialized" });
        editFile(other, source, (text) => text.replace(FIXTURE_KEY, "pk_test_b3RoZXIk"));
        projectAt(other).gitCommit();
        const result = yield* run(other);
        expect(result.status).toBe("manual-steps-required");
        expect(result.handoff.remaining.map((item) => item.id)).toContain("publishable-key");

        // A key clerk init can't read is left to be confirmed, not reported ready.
        const computed = fixture({ application: "custom-initialized" });
        editFile(computed, source, (text) =>
          text.replace(`"${FIXTURE_KEY}"`, "BuildConfig.CLERK_PUBLISHABLE_KEY"),
        );
        projectAt(computed).gitCommit();
        const unknown = yield* run(computed);
        expect(unknown.status).toBe("manual-steps-required");
        expect(unknown.handoff.remaining).toContainEqual({
          id: "publishable-key",
          detail: expect.stringContaining("couldn't read"),
        });
      }),
  );

  it.effect("a dry run never touches the API or keytool", () =>
    Effect.gen(function* () {
      const root = fixture();
      const run = yield* runAndroidExitEffect(
        prepareSetup(setup(root, { remote: undefined, inspectOnly: true })),
        {
          root,
          api: {
            fetchApplication: async () => {
              throw new Error("no");
            },
          },
          debugKeystore: keystore(),
        },
      );
      expect(run.exit._tag).toBe("Success");
      if (run.exit._tag !== "Success") return;
      const preview = run.exit.value;
      expect(run.requests).toEqual([]);
      expect(keytoolRuns(run.spawned)).toEqual([]);
      expect(preview.remote).toBeUndefined();
      expect(preview.identity).toBeUndefined();
      expect(describePreview(preview).remote).toBe("Manual Dashboard setup");
    }),
  );

  it.effect("refuses a stale project before writing", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api } = fakeNativeAPI();
      const deps = { root, api, debugKeystore: keystore() };
      const preview = yield* runAndroidEffect(prepareSetup(setup(root)), deps);
      writeProjectFile(root, "app/build.gradle.kts", "// changed\n");
      expect(yield* failureMessage(runAndroidEffect(applySetup(preview), deps))).toContain(
        "changed after its preview",
      );
      expect(read(root, "app/src/main/res/values/clerk.xml")).toBeUndefined();
    }),
  );

  it.effect(
    "rolls back earlier edits when a later write fails, and attempts no remote change",
    () =>
      Effect.gen(function* () {
        const root = fixture();
        const project = projectAt(root);
        const { api, state } = fakeNativeAPI();
        const deps = { root, api, debugKeystore: keystore() };
        const preview = yield* runAndroidEffect(prepareSetup(setup(root)), deps);
        const manifest = read(root, "app/src/main/AndroidManifest.xml");
        const build = read(root, "app/build.gradle.kts");
        // The key resource's folder can't be written to, so the last create fails.
        project.failure = (call) =>
          call.method === "writeExclusive" && call.path.includes("/res/values/clerk.xml")
            ? "EACCES"
            : undefined;
        const result = yield* runAndroidEffect(applySetup(preview), deps);
        project.failure = undefined;
        expect(result.status).toBe("incomplete");
        expect(result.local).toBe("incomplete");
        expect(result.message).toContain("No remote changes were attempted");
        expect(read(root, "app/build.gradle.kts")).toBe(build);
        expect(read(root, "app/src/main/AndroidManifest.xml")).toBe(manifest);
        expect(
          read(root, "app/src/main/java/com/example/myapp/ClerkApplication.kt"),
        ).toBeUndefined();
        expect(state.events).toEqual([]);
      }),
  );

  it.effect("keeps backups for files git can't restore", () =>
    Effect.gen(function* () {
      const root = fixture();
      editFile(root, "app/build.gradle.kts", (source) => `${source}// local edit\n`);
      const { api } = fakeNativeAPI();
      const deps = { root, api, debugKeystore: keystore() };
      const preview = yield* runAndroidEffect(prepareSetup(setup(root)), deps);
      expect(preview.dirtyFiles).toEqual(["app/build.gradle.kts"]);
      const result = yield* runAndroidEffect(applySetup(preview), deps);
      expect(result.backups).toHaveLength(1);
      expect(
        result.backups[0]?.startsWith(".clerk/backups/app--build.gradle.kts.clerk-backup-"),
      ).toBe(true);
      expect(read(root, result.backups[0]!)).toContain("// local edit");
    }),
  );

  it.effect("keeps the backup of an assume-unchanged file, whose edits git status hides", () =>
    Effect.gen(function* () {
      const root = fixture();
      editFile(root, "app/build.gradle.kts", (source) => `${source}// local edit\n`);
      const hidden = (spawned: SpawnedCommand) => spawned.args.at(-1) === "app/build.gradle.kts";
      // git status reports nothing for the file, and git ls-files -v marks it "h", not "H".
      const scenario = {
        spawn: (spawned: SpawnedCommand) =>
          isGit(spawned, "status") && hidden(spawned)
            ? { stdout: "" }
            : isGit(spawned, "ls-files") && hidden(spawned)
              ? { stdout: "h app/build.gradle.kts\n" }
              : undefined,
      };
      const { api } = fakeNativeAPI();
      const deps = { root, api, debugKeystore: keystore() };
      const preview = yield* runAndroidEffect(prepareSetup(setup(root)), deps, scenario);
      expect(preview.dirtyFiles).toEqual([]);
      const result = yield* runAndroidEffect(applySetup(preview), deps, scenario);
      const backup = result.backups.find((path) => path.includes("build.gradle.kts"));
      expect(backup).toBeDefined();
      expect(read(root, backup!)).toContain("// local edit");
    }),
  );

  it.effect("keeps backups when the Git status can't be read", () =>
    Effect.gen(function* () {
      const root = fixture();
      editFile(root, "app/build.gradle.kts", (source) => `${source}// local edit\n`);
      // A config git status rejects but git ls-files ignores: the file is tracked, yet whether it
      // was clean is unknown, so its backup must survive.
      const scenario = {
        spawn: (spawned: SpawnedCommand) =>
          isGit(spawned, "status")
            ? { exitCode: 128, stderr: "fatal: bad config variable 'status.showuntrackedfiles'\n" }
            : undefined,
      };
      const { api } = fakeNativeAPI();
      const deps = { root, api, debugKeystore: keystore() };
      const preview = yield* runAndroidEffect(prepareSetup(setup(root)), deps, scenario);
      expect(preview.dirtyFiles).toEqual([]);
      expect(preview.cleanGitFiles).toEqual([]);
      const result = yield* runAndroidEffect(applySetup(preview), deps, scenario);
      const backup = result.backups.find((path) => path.includes("build.gradle.kts"));
      expect(backup).toBeDefined();
      expect(read(root, backup!)).toContain("// local edit");
    }),
  );

  it.effect("keeps backups when there is no git executable", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api } = fakeNativeAPI();
      const deps = { root, api, debugKeystore: keystore() };
      // No git on PATH: the spawn fails, which must read as "not a Git project".
      const scenario = {
        spawn: (spawned: SpawnedCommand) =>
          spawned.command === "git" ? { notFound: true } : undefined,
      };
      const preview = yield* runAndroidEffect(prepareSetup(setup(root)), deps, scenario);
      expect(preview.dirtyFiles).toEqual([]);
      const result = yield* runAndroidEffect(applySetup(preview), deps, scenario);
      expect(result.local).toBe("updated");
      expect(result.backups).toHaveLength(2);
      expect(result.backups.filter((backup) => !backup.startsWith(".clerk/backups/"))).toEqual([]);
    }),
  );

  it.effect("keeps local edits and reports an incomplete registration when Clerk fails", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api, state } = fakeNativeAPI();
      state.failEnable = true;
      const deps = { root, api, debugKeystore: keystore() };
      const result = yield* runAndroidEffect(
        applySetup(yield* runAndroidEffect(prepareSetup(setup(root)), deps)),
        deps,
      );
      expect(result).toMatchObject({
        status: "incomplete",
        local: "updated",
        remote: "incomplete",
      });
      expect(result.message).toContain("rerun setup with the same application");
      expect(read(root, "app/src/main/res/values/clerk.xml")).toBeDefined();
      // The rerun reconciles: the registration exists, only Native API is left.
      state.failEnable = false;
      const again = yield* runAndroidEffect(prepareSetup(setup(root)), deps);
      expect(again.remote?.actions).toEqual(["enable-native-api"]);
      expect((yield* runAndroidEffect(applySetup(again), deps)).remote).toBe("verified");
    }),
  );

  it.effect("refuses a Kotlin compiler the SDK can't be consumed by", () =>
    Effect.gen(function* () {
      const root = fixture({ kotlin: "2.2.21" });
      const { api } = fakeNativeAPI();
      expect(
        yield* failureMessage(
          runAndroidEffect(prepareSetup(setup(root)), { root, api, debugKeystore: keystore() }),
        ),
      ).toContain("Kotlin 2.2.21");
      const preview = yield* runAndroidEffect(
        prepareSetup(setup(root, { remote: undefined, inspectOnly: true })),
        { root, api },
      );
      expect(preview.kotlinCheck.status).toBe("fail");
    }),
  );

  it.effect("an SDK below the baseline is reported, not replaced", () =>
    Effect.gen(function* () {
      const root = fixture({ clerk: { product: "core", version: "1.1.7" } });
      const { api } = fakeNativeAPI();
      const deps = { root, api, debugKeystore: keystore() };
      const preview = yield* runAndroidEffect(prepareSetup(setup(root)), deps);
      expect(preview.sdk).toMatchObject({
        type: "skip",
        skipReason: expect.stringContaining("below the 1.3.0 baseline"),
      });
      const result = yield* runAndroidEffect(applySetup(preview), deps);
      expect(result.status).toBe("manual-steps-required");
      expect(result.handoff.remaining.map((item) => item.id)).toContain("sdk-version");
      expect(read(root, "app/build.gradle.kts")).toContain("clerk-android-api:1.1.7");
    }),
  );

  it.effect(
    "an SDK below the baseline still gets its minSdk raised, and no orphan catalog entries",
    () =>
      Effect.gen(function* () {
        const root = fixture({
          catalog: true,
          minSdk: 21,
          clerk: { product: "core", version: "1.1.7" },
        });
        const catalog = read(root, "gradle/libs.versions.toml");
        const { api } = fakeNativeAPI();
        const deps = { root, api, debugKeystore: keystore() };
        const preview = yield* runAndroidEffect(prepareSetup(setup(root)), deps);
        expect(preview.sdk).toMatchObject({
          type: "modify",
          description: "Raise minSdk from 21 to 24",
        });
        const result = yield* runAndroidEffect(applySetup(preview), deps);
        expect(result.changedFiles).not.toContain("gradle/libs.versions.toml");
        expect(read(root, "gradle/libs.versions.toml")).toBe(catalog);
        expect(read(root, "app/build.gradle.kts")).toContain("minSdk = 24");
        expect(result.handoff.remaining.map((item) => item.id)).toContain("sdk-version");
      }),
  );

  it.effect("the UI artifact adds the sign-in UI task behind user intent", () =>
    Effect.gen(function* () {
      const root = fixture({ catalog: true });
      const { api } = fakeNativeAPI();
      const deps = { root, api, debugKeystore: keystore() };
      const result = yield* runAndroidEffect(
        applySetup(yield* runAndroidEffect(prepareSetup(setup(root, { sdk: "ui" })), deps)),
        deps,
      );
      expect(result.changedFiles[0]).toBe("gradle/libs.versions.toml");
      expect(read(root, "app/build.gradle.kts")).toContain("implementation(libs.clerk.android.ui)");
      expect(result.handoff.tasks.find((task) => task.id === "optional-sign-in-ui")).toMatchObject({
        status: "requires-user-intent",
        requiresUserIntent: true,
      });
    }),
  );
});

describe("native Sign in with Google", () => {
  const googleCredentials = {
    clientId: FAKE_GOOGLE_CLIENT_ID,
    clientSecret: FAKE_GOOGLE_CLIENT_SECRET,
  };

  it.effect(
    "enables Google with the Web client after registration, and reports the Google Cloud steps",
    () =>
      Effect.gen(function* () {
        const root = fixture();
        const { api, state } = fakeNativeAPI();
        const google = fakeGoogleAPI({ enabled: false });
        const deps = { root, api, googleAPI: google.api, debugKeystore: keystore() };
        const preview = yield* runAndroidEffect(
          prepareSetup(setup(root, { signInWithGoogle: true, googleCredentials })),
          deps,
        );
        expect(preview.google).toMatchObject({ status: "ready", credentials: "required" });
        expect(preview.googleCloudSteps?.join(" ")).toContain(DEBUG_SHA1);
        const described = JSON.stringify(describePreview(preview));
        expect(described).not.toContain(FAKE_GOOGLE_CLIENT_SECRET);
        expect(described).toContain("googleCloudSteps");
        const result = yield* runAndroidEffect(applySetup(preview), deps);
        expect(result).toMatchObject({
          status: "requires-build-and-verification",
          remote: "verified",
          google: "verified",
        });
        expect(google.state.connection).toMatchObject({
          enabled: true,
          authenticatable: true,
          client_id: FAKE_GOOGLE_CLIENT_ID,
        });
        expect(state.events).toEqual(["register", "enable-native"]);
        expect(google.state.events).toEqual(["google-dry-run", "google-apply"]);
        expect(result.handoff.completed.map((item) => item.id)).toContain("native-google");
        expect(
          result.handoff.tasks.find((task) => task.id === "google-cloud-oauth-clients"),
        ).toMatchObject({ status: "requires-user-action" });
        expect(JSON.stringify(result)).not.toContain(FAKE_GOOGLE_CLIENT_SECRET);
      }),
  );

  it.effect("configures Google even when the registration lacks this machine's fingerprint", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api, state } = fakeNativeAPI();
      state.registrations.push({
        object: "android_application",
        id: "androidapp_1",
        namespace: "android_app",
        package_name: "com.example.myapp",
        fingerprints: [RELEASE_FINGERPRINT],
      });
      const google = fakeGoogleAPI({ enabled: false });
      const deps = { root, api, googleAPI: google.api, debugKeystore: keystore() };
      const preview = yield* runAndroidEffect(
        prepareSetup(setup(root, { signInWithGoogle: true, googleCredentials })),
        deps,
      );
      expect(preview.remote?.blocker).toContain(DEBUG_FINGERPRINT);
      const result = yield* runAndroidEffect(applySetup(preview), deps);
      expect(result).toMatchObject({
        status: "manual-steps-required",
        remote: "manual",
        google: "verified",
      });
      expect(result.message).toContain("Native Applications page");
      expect(google.state.events).toEqual(["google-dry-run", "google-apply"]);
      expect(result.handoff.completed.map((item) => item.id)).toContain("native-google");
    }),
  );

  it.effect("asks for the Web client when the connection has none and nothing was passed", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api } = fakeNativeAPI();
      const google = fakeGoogleAPI({ enabled: true, client_id: "" });
      const deps = { root, api, googleAPI: google.api, debugKeystore: keystore() };
      const error = yield* failure(
        runAndroidEffect(prepareSetup(setup(root, { signInWithGoogle: true })), deps),
      );
      expect(error).toBeInstanceOf(AndroidGoogleCredentialsRequiredError);
      const required = requiredGoogleCredentials(error as AndroidGoogleCredentialsRequiredError);
      expect(required.steps.join(" ")).toContain("com.example.myapp");
      expect(required.frontendHost).toBe("fixture.clerk.accounts.dev");
    }),
  );

  it.effect("keeps an existing Web client and only enables the connection", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api } = fakeNativeAPI();
      const google = fakeGoogleAPI({
        enabled: false,
        client_id: FAKE_GOOGLE_CLIENT_ID,
        client_secret: "KEEP",
      });
      const deps = { root, api, googleAPI: google.api, debugKeystore: keystore() };
      const preview = yield* runAndroidEffect(
        prepareSetup(setup(root, { signInWithGoogle: true })),
        deps,
      );
      expect(preview.google?.credentials).toBe("satisfied");
      expect((yield* runAndroidEffect(applySetup(preview), deps)).google).toBe("verified");
      expect(google.state.patches).toEqual([{ enabled: true, authenticatable: true }]);
    }),
  );

  it.effect.each([
    ["enabled", true],
    ["disabled", false],
  ])("refuses a Web client that differs from the one an %s connection already has", ([, enabled]) =>
    Effect.gen(function* () {
      const root = fixture();
      const { api } = fakeNativeAPI();
      const google = fakeGoogleAPI({
        enabled,
        client_id: "999999999999-existing.apps.googleusercontent.com",
        client_secret: "KEEP",
      });
      const deps = { root, api, googleAPI: google.api, debugKeystore: keystore() };
      const error = yield* failure(
        runAndroidEffect(
          prepareSetup(setup(root, { signInWithGoogle: true, googleCredentials })),
          deps,
        ),
      );
      expect((error as Error).message).toContain("999999999999-existing");
      expect((error as Error).message).toContain(FAKE_GOOGLE_CLIENT_ID);
      expect((error as Error).message).not.toContain(FAKE_GOOGLE_CLIENT_SECRET);
      expect(google.state.events).toEqual([]);
    }),
  );

  it.effect("passing the Web client the connection already has is a no-op", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api } = fakeNativeAPI();
      const google = fakeGoogleAPI({ enabled: true, client_id: FAKE_GOOGLE_CLIENT_ID });
      const deps = { root, api, googleAPI: google.api, debugKeystore: keystore() };
      const result = yield* runAndroidEffect(
        applySetup(
          yield* runAndroidEffect(
            prepareSetup(setup(root, { signInWithGoogle: true, googleCredentials })),
            deps,
          ),
        ),
        deps,
      );
      expect(result.google).toBe("verified");
      expect(google.state.events).toEqual([]);
    }),
  );

  it.effect("a satisfied connection is reported and left alone", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api } = fakeNativeAPI();
      const google = fakeGoogleAPI({ enabled: true, client_id: FAKE_GOOGLE_CLIENT_ID });
      const deps = { root, api, googleAPI: google.api, debugKeystore: keystore() };
      const result = yield* runAndroidEffect(
        applySetup(
          yield* runAndroidEffect(prepareSetup(setup(root, { signInWithGoogle: true })), deps),
        ),
        deps,
      );
      expect(result.google).toBe("verified");
      expect(google.state.events).toEqual([]);
    }),
  );

  it.effect("warns when Google is on without a Web client and wasn't requested", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api } = fakeNativeAPI();
      const google = fakeGoogleAPI({ enabled: true });
      const deps = { root, api, googleAPI: google.api, debugKeystore: keystore() };
      const preview = yield* runAndroidEffect(
        prepareSetup(setup(root, { checkGoogleConnection: true, signInWithGoogle: false })),
        deps,
      );
      expect(preview.google).toBeUndefined();
      expect(preview.googleWarning).toContain("declined");
      // An app on the core artifact may never use Google: the warning is printed, not a step.
      const result = yield* runAndroidEffect(applySetup(preview), deps);
      expect(result.status).toBe("requires-build-and-verification");
      expect(result.handoff.remaining.map((item) => item.id)).not.toContain(
        "google-provider-review",
      );
      expect(google.state.events).toEqual([]);
      // The UI artifact renders a Google button, so there it is a remaining step.
      const ui = fixture();
      const uiDeps = { ...deps, root: ui };
      const uiPreview = yield* runAndroidEffect(
        prepareSetup(
          setup(ui, { sdk: "ui", checkGoogleConnection: true, signInWithGoogle: false }),
        ),
        uiDeps,
      );
      const uiResult = yield* runAndroidEffect(applySetup(uiPreview), uiDeps);
      expect(uiResult.status).toBe("manual-steps-required");
      expect(uiResult.handoff.remaining.map((item) => item.id)).toContain("google-provider-review");
      const silent = yield* runAndroidEffect(
        prepareSetup(setup(root, { checkGoogleConnection: true })),
        {
          root,
          api,
          googleAPI: fakeGoogleAPI({ enabled: false }).api,
          debugKeystore: keystore(),
        },
      );
      expect(silent.googleWarning).toBeUndefined();
    }),
  );

  it.effect("a blocked connection stops before any write", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api, state } = fakeNativeAPI();
      const google = fakeGoogleAPI({ enabled: true, authenticatable: false });
      expect(
        yield* failureMessage(
          runAndroidEffect(
            prepareSetup(setup(root, { signInWithGoogle: true, googleCredentials })),
            {
              root,
              api,
              googleAPI: google.api,
              debugKeystore: keystore(),
            },
          ),
        ),
      ).toContain("needs review in Clerk");
      expect(state.events).toEqual([]);
      expect(read(root, "app/src/main/res/values/clerk.xml")).toBeUndefined();
    }),
  );

  it.effect("a failed Google write leaves registration verified and reports the Google step", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api } = fakeNativeAPI();
      const google = fakeGoogleAPI({ enabled: false });
      google.state.failPatch = true;
      const deps = { root, api, googleAPI: google.api, debugKeystore: keystore() };
      const result = yield* runAndroidEffect(
        applySetup(
          yield* runAndroidEffect(
            prepareSetup(setup(root, { signInWithGoogle: true, googleCredentials })),
            deps,
          ),
        ),
        deps,
      );
      expect(result).toMatchObject({
        status: "incomplete",
        remote: "verified",
        google: "incomplete",
      });
      expect(result.message).toContain("Sign in with Google was not configured");
      const task = result.handoff.tasks.find((item) => item.id === "google-cloud-oauth-clients");
      expect(task?.instructions).toContain("Clerk's Google connection is not configured yet");
      expect(task?.instructions).not.toContain("is configured by the CLI");
    }),
  );

  it.effect("a connection changed after the preview is not written", () =>
    Effect.gen(function* () {
      const root = fixture();
      const { api } = fakeNativeAPI();
      const google = fakeGoogleAPI({ enabled: false });
      const deps = { root, api, googleAPI: google.api, debugKeystore: keystore() };
      const preview = yield* runAndroidEffect(
        prepareSetup(setup(root, { signInWithGoogle: true, googleCredentials })),
        deps,
      );
      google.state.connection = { enabled: false, authenticatable: false };
      const result = yield* runAndroidEffect(applySetup(preview), deps);
      expect(result.google).toBe("incomplete");
      expect(result.message).toContain("changed after the preview");
      expect(google.state.events).toEqual([]);
    }),
  );

  it.effect("Sign in with Google needs a chosen application", () =>
    Effect.gen(function* () {
      const root = fixture();
      expect(
        yield* failureMessage(
          runAndroidEffect(
            prepareSetup(setup(root, { remote: undefined, signInWithGoogle: true })),
            {
              root,
            },
          ),
        ),
      ).toContain("explicitly selected Clerk application");
    }),
  );
});
