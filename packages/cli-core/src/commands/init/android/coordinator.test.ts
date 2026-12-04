import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { UserAbortError } from "../../../lib/errors.ts";
import * as spinner from "../../../startup/spinner.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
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
  runAndroid,
  runAndroidExit,
  type AndroidDependencies,
  type AndroidScenario,
} from "./test-helpers.ts";

const captured = useCaptureLog();
const spies: ReturnType<typeof spyOn>[] = [];
afterEach(() => {
  spies.splice(0).forEach((spy) => spy.mockRestore());
  process.exitCode = 0;
});
async function fixture(options: Parameters<typeof createAndroidFixture>[0] = {}) {
  const root = await createAndroidFixture(options);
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

const muteOutro = () => {
  const outro = spyOn(spinner, "outro").mockResolvedValue(undefined);
  spies.push(outro);
  return outro;
};

/** `clerk init` for Android, run against `dependencies` as `scenario` describes. */
const init = (
  options: AndroidInitOptions,
  applicationId: string | undefined,
  dependencies: AndroidDependencies,
  scenario?: AndroidScenario,
) => runAndroid(androidInit(options, applicationId), dependencies, scenario);

describe("clerk init for Android", () => {
  test("interactive setup asks for the SDK artifact and confirmation, then reports next steps", async () => {
    const f = await fixture();
    const outro = muteOutro();
    const { exit, prompted } = await runAndroidExit(
      androidInit({ root: f.root, agent: false }, "app_test"),
      f.dependencies,
      { mode: "human", selects: ["ui"], confirms: [false, true] },
    );
    expect(exit._tag).toBe("Success");
    expect(prompted[0]).toContain("Which Clerk SDK artifact");
    expect(prompted.slice(1)).toEqual(["Enable native Sign in with Google?", "Apply this setup?"]);
    expect(readProjectFile(f.root, "app/build.gradle.kts")).toContain("clerk-android-ui:1.3.0");
    expect(f.state.registrations).toHaveLength(1);
    expect(captured.err).toContain("Found Android app: com.example.myapp");
    expect(captured.err).toContain("Register the native app in Clerk");
    expect(captured.err).toContain(
      "SDK dependency declared · Clerk initialized · native registration verified",
    );
    expect(captured.err).not.toContain(FIXTURE_KEY);
    expect(outro).toHaveBeenCalledWith("CLI setup complete; app verification remains");
  });

  test("declining the confirmation changes nothing", async () => {
    const f = await fixture();
    await expect(
      init({ root: f.root, agent: false }, "app_test", f.dependencies, {
        mode: "human",
        selects: ["core"],
        confirms: [false, false],
      }),
    ).rejects.toBeInstanceOf(UserAbortError);
    expect(f.state.events).toEqual([]);
    expect(readProjectFile(f.root, "app/src/main/res/values/clerk.xml")).toBeUndefined();
  });

  test("an agent gets the result and handoff as JSON; reruns are idempotent", async () => {
    const f = await fixture();
    await init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies);
    const result = JSON.parse(captured.out);
    expect(result).toMatchObject({
      status: "requires-build-and-verification",
      appIntegrationComplete: false,
      remote: "verified",
      identity: { applicationId: "com.example.myapp", fingerprints: [DEBUG_FINGERPRINT] },
      handoff: { kind: "clerk-android-integration", publishableKey: FIXTURE_KEY },
    });
    captured.clear();
    await init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies);
    expect(JSON.parse(captured.out)).toMatchObject({
      local: "unchanged",
      remote: "verified",
      changedFiles: [],
    });
    expect(f.state.registrations).toHaveLength(1);
  });

  test("--yes takes the core artifact and an installed UI artifact is kept", async () => {
    const f = await fixture({ clerk: { product: "ui", version: "1.3.0" } });
    await init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies);
    expect(JSON.parse(captured.out).handoff.context.sdk).toBe("ui");
  });

  test("a dry run inspects without an application, keytool, or Clerk", async () => {
    const f = await fixture();
    const outro = muteOutro();
    const { exit, requests, spawned } = await runAndroidExit(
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
    expect(outro).toHaveBeenCalledWith("Inspection complete; no setup applied");
    captured.clear();
    await init({ root: f.root, agent: true, dryRun: true, json: true }, undefined, f.dependencies);
    expect(JSON.parse(captured.out)).toMatchObject({
      mode: "read-only",
      remote: "Manual Dashboard setup",
    });
  });

  test("a missing fingerprint becomes an input-required status for agents", async () => {
    const f = await fixture();
    const dependencies = {
      root: f.root,
      api: f.dependencies.api,
      debugKeystore: keystore("no-keytool"),
    };
    await expect(
      init({ root: f.root, agent: true, json: true }, "app_test", dependencies),
    ).rejects.toThrow("No signing certificate fingerprint");
    expect(JSON.parse(captured.out)).toMatchObject({
      status: "input-required",
      identity: {
        flag: "--android-fingerprint",
        applicationId: "com.example.myapp",
        fingerprintSources: { debugKeystore: "no-keytool" },
      },
    });
    captured.clear();
    await init(
      { root: f.root, agent: true, json: true, androidFingerprint: [RELEASE_FINGERPRINT] },
      "app_test",
      dependencies,
    );
    expect(JSON.parse(captured.out).identity.fingerprints).toEqual([RELEASE_FINGERPRINT]);
  });

  test("several modules become a selection-required status for agents", async () => {
    const f = await fixture();
    await createAndroidFixture({}, f.root);
    const { files } = projectAt(f.root);
    const app = `${join(f.root, "app")}/`;
    for (const [path, contents] of Object.entries(files))
      if (path.startsWith(app)) files[join(f.root, "tv", path.slice(app.length))] = contents;
    await expect(
      init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies),
    ).rejects.toThrow("--android-module");
    expect(JSON.parse(captured.out)).toMatchObject({
      status: "selection-required",
      choices: [{ module: "app" }, { module: "tv" }],
    });
    captured.clear();
    await init(
      { root: f.root, agent: true, json: true, androidModule: "tv" },
      "app_test",
      f.dependencies,
    );
    expect(JSON.parse(captured.out).handoff.context.module).toBe("tv");
  });

  test("a registration without this machine's fingerprint gets local setup and a manual remote side", async () => {
    const f = await fixture();
    f.state.registrations.push({
      object: "android_application",
      id: "androidapp_1",
      namespace: "android_app",
      package_name: "com.example.myapp",
      fingerprints: [RELEASE_FINGERPRINT],
    });
    await init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies);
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
    muteOutro();
    await init({ root: f.root, agent: false, yes: true }, "app_test", f.dependencies, {
      mode: "human",
    });
    expect(captured.err).toContain("Native Applications page");
    expect(captured.err).toContain(DEBUG_FINGERPRINT);
  });

  test("an incomplete registration fails the command after writing local setup", async () => {
    const f = await fixture();
    f.state.failEnable = true;
    await expect(
      init({ root: f.root, agent: true, json: true }, "app_test", f.dependencies),
    ).rejects.toThrow("native registration is incomplete");
    expect(JSON.parse(captured.out)).toMatchObject({
      status: "incomplete",
      local: "updated",
      remote: "incomplete",
    });
  });
});

describe("clerk init for a new Android starter", () => {
  /** A folder holding only the starter `clerk init --starter` wrote into `MyApp`. */
  async function starterFixture() {
    const cwd = androidProject().root;
    const dir = join(cwd, "MyApp");
    await runAndroid(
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
  }
  const read = (f: { cwd: string }, path: string) => readProjectFile(f.cwd, join("MyApp", path));

  test("--yes adds the prebuilt sign-in screen and skips the confirmation", async () => {
    const f = await starterFixture();
    const outro = muteOutro();
    const { exit, prompted } = await runAndroidExit(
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
    expect(outro).toHaveBeenCalledWith("CLI setup complete; app verification remains");
  });

  test("interactively, the starter asks about the sign-in screen and Google, not the artifact", async () => {
    const f = await starterFixture();
    muteOutro();
    // No selects are scripted, so an artifact question would fail the run.
    const { exit, prompted } = await runAndroidExit(
      androidInit({ root: f.root, agent: false, starterProject: f.starterProject }, "app_test"),
      f.dependencies,
      { mode: "human", confirms: [false, false] },
    );
    expect(exit._tag).toBe("Success");
    expect(prompted).toEqual([
      "Add Clerk’s prebuilt sign-in screen?",
      "Enable native Sign in with Google?",
    ]);
    expect(read(f, "app/src/main/java/com/example/myapp/MainActivity.kt")).toContain("Greeting(");
  });

  test("an agent adds the screen only with --prebuilt-auth-ui, and every status carries the starter", async () => {
    const f = await starterFixture();
    await init(
      { root: f.root, agent: true, json: true, starterProject: f.starterProject },
      "app_test",
      f.dependencies,
    );
    const result = JSON.parse(captured.out);
    expect(result.starter).toMatchObject({ projectName: "MyApp", platform: "android" });
    expect(
      result.handoff.tasks.find((task: { id: string }) => task.id === "optional-sign-in-ui"),
    ).toMatchObject({ status: "requires-user-intent" });
    expect(read(f, "app/src/main/java/com/example/myapp/MainActivity.kt")).toContain("Greeting(");
    captured.clear();
    await init(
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
  });

  test("a rerun inside the unchanged starter keeps the UI artifact without the starter options", async () => {
    const f = await starterFixture();
    // The continuation an agent runs inside the new app carries no starterProject.
    await init(
      { root: f.root, agent: true, json: true, prebuiltAuthUi: true },
      "app_test",
      f.dependencies,
    );
    expect(
      JSON.parse(captured.out).handoff.completed.map((item: { id: string }) => item.id),
    ).toContain("optional-sign-in-ui");
    expect(read(f, "app/build.gradle.kts")).toContain("implementation(libs.clerk.android.ui)");
  });

  test("a setup error after writing reports setup-interrupted with the continuation", async () => {
    const f = await starterFixture();
    f.state.wrongApp = true;
    await expect(
      init(
        { root: f.root, agent: true, json: true, starterProject: f.starterProject },
        "app_test",
        f.dependencies,
      ),
    ).rejects.toThrow();
    expect(JSON.parse(captured.out)).toMatchObject({
      status: "setup-interrupted",
      starter: { projectName: "MyApp" },
      next: [expect.stringContaining("cd MyApp && clerk init --app app_test --json")],
    });
  });
});

describe("clerk init --sign-in-with-google", () => {
  /** A secret file beside the project, in its in-memory files. */
  const secretFile = (root: string, contents: string) => {
    const path = join(root, "..", `google-secret-${root.split("-").at(-1)}.json`);
    projectAt(root).files[path] = contents;
    return path;
  };

  test("interactive setup asks, explains the Google Cloud steps, prompts for the Web client, and configures Clerk", async () => {
    const f = await fixture();
    const google = fakeGoogleAPI({ enabled: false });
    muteOutro();
    const { exit, prompted } = await runAndroidExit(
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
      prompted.filter((message) => message === "Google Web client ID (from Google Cloud Console):"),
    ).toHaveLength(1);
    expect(prompted.filter((message) => message === "Google Web client secret:")).toHaveLength(1);
    expect(google.state.connection).toMatchObject({
      enabled: true,
      client_id: FAKE_GOOGLE_CLIENT_ID,
    });
    expect(captured.err).toContain("Sign in with Google needs a Google Web client");
    expect(captured.err).toContain(`SHA-1 certificate fingerprint ${DEBUG_SHA1}`);
    expect(captured.err).toContain("Google sign-in configured");
    expect(captured.err + captured.out).not.toContain(FAKE_GOOGLE_CLIENT_SECRET);
  });

  test("declining while Google is on without a Web client warns", async () => {
    const f = await fixture();
    const google = fakeGoogleAPI({ enabled: true });
    muteOutro();
    await init(
      { root: f.root, agent: false },
      "app_test",
      { ...f.dependencies, googleAPI: google.api },
      { mode: "human", selects: ["core"], confirms: [false, true] },
    );
    expect(captured.err).toContain("Sign in with Google was declined");
    expect(google.state.events).toEqual([]);
  });

  test("an agent without the Web client gets an input-required status with the Google Cloud steps", async () => {
    const f = await fixture();
    const google = fakeGoogleAPI({ enabled: false });
    await expect(
      init({ root: f.root, agent: true, json: true, signInWithGoogle: true }, "app_test", {
        ...f.dependencies,
        googleAPI: google.api,
      }),
    ).rejects.toThrow("--google-client-secret-file");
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
  });

  test("an agent passes the Web client through a file and gets the handoff task", async () => {
    const f = await fixture();
    const google = fakeGoogleAPI({ enabled: false });
    const path = secretFile(
      f.root,
      JSON.stringify({
        web: { client_id: FAKE_GOOGLE_CLIENT_ID, client_secret: FAKE_GOOGLE_CLIENT_SECRET },
      }),
    );
    await init(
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
    expect(result).toMatchObject({ status: "requires-build-and-verification", google: "verified" });
    expect(result.handoff.tasks.map((task: { id: string }) => task.id)).toContain(
      "google-cloud-oauth-clients",
    );
    expect(captured.out).not.toContain(FAKE_GOOGLE_CLIENT_SECRET);
    expect(google.state.connection.client_id).toBe(FAKE_GOOGLE_CLIENT_ID);
  });

  test("a dry run defers Sign in with Google to a chosen application", async () => {
    const f = await fixture();
    const { requests } = await runAndroidExit(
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
  });
});
