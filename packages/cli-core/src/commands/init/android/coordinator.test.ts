import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";
import { UserAbortError } from "../../../lib/errors.ts";
import { captureLog, captureUi } from "../../../test/lib/effect.ts";
import { androidInit, type AndroidInitOptions } from "./coordinator.ts";
import { writeAndroidStarter } from "./starter-project.ts";
import {
  androidProject,
  createAndroidFixture,
  DEBUG_FINGERPRINT,
  DEBUG_SHA1,
  FAKE_GOOGLE_CLIENT_ID,
  FAKE_GOOGLE_CLIENT_SECRET,
  fakeGoogleAPI,
  fakeNativeAPI,
  FIXTURE_KEY,
  keystore,
  keytoolRuns,
  projectAt,
  readProjectFile,
  RELEASE_FINGERPRINT,
  runAndroidEffect,
  runAndroidExitEffect,
  type AndroidDependencies,
  type AndroidScenario,
  failureMessage,
} from "./test-helpers.ts";

/** The error `effect` fails with. */
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect);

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
    } satisfies AndroidDependencies,
  };
}

/** `clerk init` for Android, run against `dependencies` as `scenario` describes. */
const init = (
  options: AndroidInitOptions,
  applicationId: string | undefined,
  dependencies: AndroidDependencies,
  scenario?: AndroidScenario,
) => runAndroidEffect(androidInit(options, applicationId), dependencies, scenario);

describe("clerk init for Android", () => {
  it.effect(
    "interactive setup asks for the SDK artifact and confirmation, then reports next steps",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const f = fixture();
        const ui = yield* captureUi;
        const { exit, prompted } = yield* runAndroidExitEffect(
          androidInit({ root: f.root, agent: false }, "app_test"),
          f.dependencies,
          { mode: "human", selects: ["ui"], confirms: [false, true] },
        );
        expect(exit._tag).toBe("Success");
        expect(prompted[0]).toContain("Which Clerk SDK artifact");
        expect(prompted.slice(1)).toEqual([
          "Enable native Sign in with Google?",
          "Apply this setup?",
        ]);
        expect(readProjectFile(f.root, "app/build.gradle.kts")).toContain("clerk-android-ui:1.3.0");
        expect(f.state.registrations).toHaveLength(1);
        expect(captured.err).toContain("Found Android app: com.example.myapp");
        expect(captured.err).toContain("Register the native app in Clerk");
        expect(captured.err).toContain(
          "SDK dependency declared · Clerk initialized · native registration verified",
        );
        expect(captured.err).not.toContain(FIXTURE_KEY);
        expect(ui.out).toContain("CLI setup complete; app verification remains");
      }),
  );

  it.effect("declining the confirmation changes nothing", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const f = fixture();
      expect(
        yield* failure(
          init({ root: f.root, agent: false }, "app_test", f.dependencies, {
            mode: "human",
            selects: ["core"],
            confirms: [false, false],
          }),
        ),
      ).toBeInstanceOf(UserAbortError);
      expect(f.state.events).toEqual([]);
      expect(readProjectFile(f.root, "app/src/main/res/values/clerk.xml")).toBeUndefined();
    }),
  );

  it.effect("an agent gets the result and handoff as JSON; reruns are idempotent", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = fixture();
      yield* init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies);
      const result = JSON.parse(captured.out);
      expect(result).toMatchObject({
        status: "requires-build-and-verification",
        appIntegrationComplete: false,
        remote: "verified",
        identity: { applicationId: "com.example.myapp", fingerprints: [DEBUG_FINGERPRINT] },
        handoff: { kind: "clerk-android-integration", publishableKey: FIXTURE_KEY },
      });
      captured.clear();
      yield* init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies);
      expect(JSON.parse(captured.out)).toMatchObject({
        local: "unchanged",
        remote: "verified",
        changedFiles: [],
      });
      expect(f.state.registrations).toHaveLength(1);
    }),
  );

  it.effect("--yes takes the core artifact and an installed UI artifact is kept", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = fixture({ clerk: { product: "ui", version: "1.3.0" } });
      yield* init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies);
      expect(JSON.parse(captured.out).handoff.context.sdk).toBe("ui");
    }),
  );

  it.effect("a dry run inspects without an application, keytool, or Clerk", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = fixture();
      const ui = yield* captureUi;
      const { exit, requests, spawned } = yield* runAndroidExitEffect(
        androidInit({ root: f.root, agent: false, dryRun: true }, undefined),
        {
          root: f.root,
          api: {
            fetchApplication: async () => {
              throw new Error("unexpected");
            },
          },
          debugKeystore: keystore(),
        },
        { mode: "human" },
      );
      expect(exit._tag).toBe("Success");
      expect(requests).toEqual([]);
      expect(keytoolRuns(spawned)).toEqual([]);
      expect(captured.err).toContain("Set up com.example.myapp (app)");
      expect(captured.err).toContain(
        "Create app/src/main/java/com/example/myapp/ClerkApplication.kt",
      );
      expect(ui.out).toContain("Inspection complete; no setup applied");
      captured.clear();
      yield* init(
        { root: f.root, agent: true, dryRun: true, json: true },
        undefined,
        f.dependencies,
      );
      expect(JSON.parse(captured.out)).toMatchObject({
        mode: "read-only",
        remote: "Manual Dashboard setup",
      });
    }),
  );

  it.effect("a missing fingerprint becomes an input-required status for agents", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = fixture();
      const dependencies = {
        root: f.root,
        api: f.dependencies.api,
        debugKeystore: keystore("no-keytool"),
      };
      expect(
        yield* failureMessage(
          init({ root: f.root, agent: true, json: true }, "app_test", dependencies),
        ),
      ).toContain("No signing certificate fingerprint");
      expect(JSON.parse(captured.out)).toMatchObject({
        status: "input-required",
        identity: {
          flag: "--android-fingerprint",
          applicationId: "com.example.myapp",
          fingerprintSources: { debugKeystore: "no-keytool" },
        },
      });
      captured.clear();
      yield* init(
        { root: f.root, agent: true, json: true, androidFingerprint: [RELEASE_FINGERPRINT] },
        "app_test",
        dependencies,
      );
      expect(JSON.parse(captured.out).identity.fingerprints).toEqual([RELEASE_FINGERPRINT]);
    }),
  );

  it.effect("several modules become a selection-required status for agents", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = fixture();
      createAndroidFixture({}, f.root);
      const { files } = projectAt(f.root);
      const app = `${join(f.root, "app")}/`;
      for (const [path, contents] of Object.entries(files))
        if (path.startsWith(app)) files[join(f.root, "tv", path.slice(app.length))] = contents;
      expect(
        yield* failureMessage(
          init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies),
        ),
      ).toContain("--android-module");
      expect(JSON.parse(captured.out)).toMatchObject({
        status: "selection-required",
        choices: [{ module: "app" }, { module: "tv" }],
      });
      captured.clear();
      yield* init(
        { root: f.root, agent: true, json: true, androidModule: "tv" },
        "app_test",
        f.dependencies,
      );
      expect(JSON.parse(captured.out).handoff.context.module).toBe("tv");
    }),
  );

  it.effect(
    "a registration without this machine's fingerprint gets local setup and a manual remote side",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const f = fixture();
        f.state.registrations.push({
          object: "android_application",
          id: "androidapp_1",
          namespace: "android_app",
          package_name: "com.example.myapp",
          fingerprints: [RELEASE_FINGERPRINT],
        });
        yield* init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies);
        const result = JSON.parse(captured.out);
        expect(result).toMatchObject({
          status: "manual-steps-required",
          local: "updated",
          remote: "manual",
        });
        expect(result.message).toContain("Native Applications page");
        expect(result.handoff.remaining.map((item: { id: string }) => item.id)).toContain(
          "native-registration",
        );
        captured.clear();
        yield* captureUi;
        yield* init({ root: f.root, agent: false, yes: true }, "app_test", f.dependencies, {
          mode: "human",
        });
        expect(captured.err).toContain("Native Applications page");
        expect(captured.err).toContain(DEBUG_FINGERPRINT);
      }),
  );

  it.effect("an incomplete registration fails the command after writing local setup", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = fixture();
      f.state.failEnable = true;
      expect(
        yield* failureMessage(
          init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies),
        ),
      ).toContain("native registration is incomplete");
      expect(JSON.parse(captured.out)).toMatchObject({
        status: "incomplete",
        local: "updated",
        remote: "incomplete",
      });
    }),
  );
});

describe("clerk init for a new Android starter", () => {
  /** A folder holding only the starter `clerk init --starter` wrote into `MyApp`. */
  const starterFixture = () =>
    Effect.gen(function* () {
      const cwd = androidProject().root;
      const dir = join(cwd, "MyApp");
      yield* runAndroidEffect(
        writeAndroidStarter(dir, { name: "MyApp", applicationId: "com.example.myapp" }),
        {
          root: cwd,
        },
      );
      const { api, state } = fakeNativeAPI();
      return {
        cwd,
        root: dir,
        state,
        dependencies: {
          root: cwd,
          api,
          debugKeystore: keystore(),
          googleAPI: fakeGoogleAPI({ enabled: false }).api,
        } satisfies AndroidDependencies,
        starterProject: {
          projectName: "MyApp",
          platform: "android" as const,
          projectDir: dir,
          continuation: "cd MyApp && clerk init --app app_test --json",
        },
      };
    });
  const read = (f: { cwd: string }, path: string) => readProjectFile(f.cwd, join("MyApp", path));

  it.effect("--yes adds the prebuilt sign-in screen and skips the confirmation", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* starterFixture();
      const ui = yield* captureUi;
      const { exit, prompted } = yield* runAndroidExitEffect(
        androidInit(
          { root: f.root, agent: false, yes: true, starterProject: f.starterProject },
          "app_test",
        ),
        f.dependencies,
        { mode: "human" },
      );
      expect(exit._tag).toBe("Success");
      expect(prompted).toEqual([]);
      expect(read(f, "app/src/main/java/com/example/myapp/MainActivity.kt")).toContain(
        "AuthView(isDismissible = false)",
      );
      expect(read(f, "app/build.gradle.kts")).toContain("implementation(libs.clerk.android.ui)");
      expect(captured.err).toContain("sign-in screen added");
      expect(captured.err).toContain("Open MyApp in Android Studio");
      expect(ui.out).toContain("CLI setup complete; app verification remains");
    }),
  );

  it.effect(
    "interactively, the starter asks about the sign-in screen and Google, not the artifact",
    () =>
      Effect.gen(function* () {
        yield* captureLog;
        const f = yield* starterFixture();
        yield* captureUi;
        // No selects are scripted, so an artifact question would fail the run.
        const { exit, prompted } = yield* runAndroidExitEffect(
          androidInit({ root: f.root, agent: false, starterProject: f.starterProject }, "app_test"),
          f.dependencies,
          { mode: "human", confirms: [false, false] },
        );
        expect(exit._tag).toBe("Success");
        expect(prompted).toEqual([
          "Add Clerk’s prebuilt sign-in screen?",
          "Enable native Sign in with Google?",
        ]);
        expect(read(f, "app/src/main/java/com/example/myapp/MainActivity.kt")).toContain(
          "Greeting(",
        );
      }),
  );

  it.effect(
    "an agent adds the screen only with --prebuilt-auth-ui, and every status carries the starter",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const f = yield* starterFixture();
        yield* init(
          { root: f.root, agent: true, json: true, starterProject: f.starterProject },
          "app_test",
          f.dependencies,
        );
        const result = JSON.parse(captured.out);
        expect(result.starter).toMatchObject({ projectName: "MyApp", platform: "android" });
        expect(
          result.handoff.tasks.find((task: { id: string }) => task.id === "optional-sign-in-ui"),
        ).toMatchObject({ status: "requires-user-intent" });
        expect(read(f, "app/src/main/java/com/example/myapp/MainActivity.kt")).toContain(
          "Greeting(",
        );
        captured.clear();
        yield* init(
          {
            root: f.root,
            agent: true,
            json: true,
            prebuiltAuthUi: true,
            starterProject: f.starterProject,
          },
          "app_test",
          f.dependencies,
        );
        expect(
          JSON.parse(captured.out).handoff.completed.map((item: { id: string }) => item.id),
        ).toContain("optional-sign-in-ui");
      }),
  );

  it.effect(
    "a rerun inside the unchanged starter keeps the UI artifact without the starter options",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const f = yield* starterFixture();
        // The continuation an agent runs inside the new app carries no starterProject.
        yield* init(
          { root: f.root, agent: true, json: true, prebuiltAuthUi: true },
          "app_test",
          f.dependencies,
        );
        expect(
          JSON.parse(captured.out).handoff.completed.map((item: { id: string }) => item.id),
        ).toContain("optional-sign-in-ui");
        expect(read(f, "app/build.gradle.kts")).toContain("implementation(libs.clerk.android.ui)");
      }),
  );

  it.effect("a setup error after writing reports setup-interrupted with the continuation", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* starterFixture();
      f.state.wrongApp = true;
      yield* failure(
        init(
          { root: f.root, agent: true, json: true, starterProject: f.starterProject },
          "app_test",
          f.dependencies,
        ),
      );
      expect(JSON.parse(captured.out)).toMatchObject({
        status: "setup-interrupted",
        starter: { projectName: "MyApp" },
        next: [expect.stringContaining("cd MyApp && clerk init --app app_test --json")],
      });
    }),
  );
});

describe("clerk init --sign-in-with-google", () => {
  /** A secret file beside the project, in its in-memory files. */
  const secretFile = (root: string, contents: string) => {
    const path = join(root, "..", `google-secret-${root.split("-").at(-1)}.json`);
    projectAt(root).files[path] = contents;
    return path;
  };

  it.effect(
    "interactive setup asks, explains the Google Cloud steps, prompts for the Web client, and configures Clerk",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const f = fixture();
        const google = fakeGoogleAPI({ enabled: false });
        yield* captureUi;
        const { exit, prompted } = yield* runAndroidExitEffect(
          androidInit({ root: f.root, agent: false }, "app_test"),
          { ...f.dependencies, googleAPI: google.api },
          {
            mode: "human",
            confirms: [true, true],
            selects: ["core"],
            texts: [FAKE_GOOGLE_CLIENT_ID],
            passwords: [FAKE_GOOGLE_CLIENT_SECRET],
          },
        );
        expect(exit._tag).toBe("Success");
        expect(
          prompted.filter(
            (message) =>
              message === "Enable native Sign in with Google?" || message === "Apply this setup?",
          ),
        ).toEqual(["Enable native Sign in with Google?", "Apply this setup?"]);
        expect(
          prompted.filter(
            (message) => message === "Google Web client ID (from Google Cloud Console):",
          ),
        ).toHaveLength(1);
        expect(prompted.filter((message) => message === "Google Web client secret:")).toHaveLength(
          1,
        );
        expect(google.state.connection).toMatchObject({
          enabled: true,
          client_id: FAKE_GOOGLE_CLIENT_ID,
        });
        expect(captured.err).toContain("Sign in with Google needs a Google Web client");
        expect(captured.err).toContain(`SHA-1 certificate fingerprint ${DEBUG_SHA1}`);
        expect(captured.err).toContain("Google sign-in configured");
        expect(captured.err + captured.out).not.toContain(FAKE_GOOGLE_CLIENT_SECRET);
      }),
  );

  it.effect("declining while Google is on without a Web client warns", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = fixture();
      const google = fakeGoogleAPI({ enabled: true });
      yield* captureUi;
      yield* init(
        { root: f.root, agent: false },
        "app_test",
        { ...f.dependencies, googleAPI: google.api },
        { mode: "human", selects: ["core"], confirms: [false, true] },
      );
      expect(captured.err).toContain("Sign in with Google was declined");
      expect(google.state.events).toEqual([]);
    }),
  );

  it.effect(
    "an agent without the Web client gets an input-required status with the Google Cloud steps",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const f = fixture();
        const google = fakeGoogleAPI({ enabled: false });
        expect(
          yield* failureMessage(
            init({ root: f.root, agent: true, json: true, signInWithGoogle: true }, "app_test", {
              ...f.dependencies,
              googleAPI: google.api,
            }),
          ),
        ).toContain("--google-client-secret-file");
        const status = JSON.parse(captured.out);
        expect(status).toMatchObject({
          status: "input-required",
          google: {
            flag: "--google-client-secret-file",
            packageName: "com.example.myapp",
            debugSha1: DEBUG_SHA1,
            redirectUri: "https://fixture.clerk.accounts.dev/v1/oauth_callback",
            current: { enabled: false },
          },
        });
        expect(status.google.steps).toHaveLength(4);
        expect(f.state.events).toEqual([]);
      }),
  );

  it.effect("an agent passes the Web client through a file and gets the handoff task", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = fixture();
      const google = fakeGoogleAPI({ enabled: false });
      const path = secretFile(
        f.root,
        JSON.stringify({
          web: { client_id: FAKE_GOOGLE_CLIENT_ID, client_secret: FAKE_GOOGLE_CLIENT_SECRET },
        }),
      );
      yield* init(
        {
          root: f.root,
          agent: true,
          json: true,
          signInWithGoogle: true,
          googleClientSecretFile: path,
        },
        "app_test",
        { ...f.dependencies, googleAPI: google.api },
      );
      const result = JSON.parse(captured.out);
      expect(result).toMatchObject({
        status: "requires-build-and-verification",
        google: "verified",
      });
      expect(result.handoff.tasks.map((task: { id: string }) => task.id)).toContain(
        "google-cloud-oauth-clients",
      );
      expect(captured.out).not.toContain(FAKE_GOOGLE_CLIENT_SECRET);
      expect(google.state.connection.client_id).toBe(FAKE_GOOGLE_CLIENT_ID);
    }),
  );

  it.effect("a dry run defers Sign in with Google to a chosen application", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = fixture();
      const { requests } = yield* runAndroidExitEffect(
        androidInit(
          { root: f.root, agent: true, dryRun: true, json: true, signInWithGoogle: true },
          undefined,
        ),
        {
          ...f.dependencies,
          googleAPI: {
            fetchInstanceConfig: async () => {
              throw new Error("unexpected");
            },
          },
        },
      );
      expect(requests).toEqual([]);
      expect(JSON.parse(captured.out).google).toBe(
        "Requested; planned once a Clerk application is chosen",
      );
    }),
  );
});
