import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { Effect, Exit } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import {
  APP,
  commandLines,
  type InitScenario,
  type InitWorld,
  LINKED_PROFILE,
  requestLines,
  runInit,
} from "../../test/lib/init-platform.ts";
import { jsonResponse, type RecordedRequest } from "../../test/lib/platform.ts";
import { PROJECT } from "../../test/lib/scaffold-platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import {
  ApiAnswer,
  androidProject,
  type AndroidFixtureOptions,
  createAndroidFixture,
  DEBUG_FINGERPRINT,
  DEBUG_KEYSTORE,
  DEBUG_SHA1,
  fakeGoogleAPI,
  fakeNativeAPI,
  type GoogleAPI,
  KEYTOOL,
  type NativeAndroidAPI,
} from "./android/test-helpers.ts";
import { androidManualSteps } from "./frameworks/android.ts";
import type { InitOptions } from "./init.ts";
import { nativeInitWorld, type NativeProject } from "./ios/native-project-test-helpers.ts";

let project: NativeProject;
let world: InitWorld;
const captured = useCaptureLog();

/**
 * {@link nativeInitWorld} over `project`, whose FileSystem also writes bytes, as the Android
 * starter writes its Gradle wrapper.
 */
function androidWorld(project: NativeProject): InitWorld {
  const base = nativeInitWorld(project);
  return {
    ...base,
    platformFiles() {
      const files = base.platformFiles();
      return {
        ...files,
        fileSystem: {
          ...files.fileSystem!,
          writeFile: (path, data) =>
            Effect.sync(() => {
              project.files[path] = new TextDecoder().decode(data);
            }),
        },
      };
    },
  };
}

beforeEach(() => {
  project = androidProject(PROJECT);
  world = androidWorld(project);
});

afterEach(async () => {
  _resetMode();
  process.exitCode = 0;
  await world.cleanup();
});

const APPLICATION_PATH = /^\/v1\/platform\/applications\/([^/]+)(?:\/instances\/([^/]+)\/(.+))?$/;

/** The native Android endpoints, answered by the fakes; the link's own requests fall through. */
async function answerNative(
  request: RecordedRequest,
  api: Partial<NativeAndroidAPI>,
  google: Partial<GoogleAPI>,
): Promise<unknown> {
  const url = new URL(request.url);
  const match = APPLICATION_PATH.exec(url.pathname);
  if (!match) return undefined;
  const [, app, instance, rest] = match.map((part) => part && decodeURIComponent(part));
  const body = request.body ? JSON.parse(request.body) : undefined;
  switch (`${request.method} ${rest ?? ""}`) {
    case "GET ":
      // Linking asks for the secret keys; native setup never does.
      if (url.searchParams.get("include_secret_keys") !== "false") return undefined;
      return api.fetchApplication?.(app!, { includeSecretKeys: false });
    case "GET native_settings":
      return api.getNativeSettings?.();
    case "PATCH native_settings":
      return api.enableNativeApi?.();
    case "GET native_applications/android":
      return api.listAndroidApplications?.();
    case "POST native_applications/android":
      return api.createAndroidApplication?.(
        app!,
        instance!,
        body,
        request.headers["idempotency-key"] ?? "",
      );
    case "GET config":
      return google.fetchInstanceConfig?.(
        app!,
        instance!,
        url.searchParams.getAll("keys").flatMap((key) => key.split(",")),
      );
    case "GET config/schema":
      return google.fetchInstanceConfigSchema?.();
    default:
      return undefined;
  }
}

/**
 * The Platform API's native Android endpoints, a debug keystore `keytool` reads, and the
 * project's Git repository, scripted for a run in the world's project.
 */
function nativeAndroid(overrides: Partial<NativeAndroidAPI> = {}) {
  const { api, state } = fakeNativeAPI();
  const google = fakeGoogleAPI({ enabled: false }).api;
  project.files[DEBUG_KEYSTORE] = "";
  project.files[KEYTOOL] = "#!/bin/sh\n";
  const native = (scenario: InitScenario = {}): InitScenario => ({
    ...scenario,
    env: {
      ANDROID_USER_HOME: dirname(DEBUG_KEYSTORE),
      JAVA_HOME: dirname(dirname(KEYTOOL)),
      ...scenario.env,
    },
    spawn: async (command, files) => {
      const scripted = await scenario.spawn?.(command, files);
      if (scripted) return scripted;
      if (command.command === "git") return project.git(command);
      if (command.command === KEYTOOL)
        return {
          stdout: `Certificate fingerprints:\n\t SHA1: ${DEBUG_SHA1}\n\t SHA256: ${DEBUG_FINGERPRINT}\n`,
        };
      return undefined;
    },
    respond: async (request) => {
      const scripted = await scenario.respond?.(request);
      if (scripted) return scripted;
      try {
        const value = await answerNative(request, { ...api, ...overrides }, google);
        return value === undefined ? undefined : jsonResponse(value);
      } catch (error) {
        if (error instanceof ApiAnswer) return new Response(error.body, { status: error.status });
        throw error;
      }
    },
  });
  return { state, native };
}

/** An Android Studio project in the world's project directory, with its native fakes. */
async function androidApp(options: AndroidFixtureOptions = {}, api?: Partial<NativeAndroidAPI>) {
  await createAndroidFixture(options, PROJECT);
  return nativeAndroid(api);
}

const linked = { session: "valid", profiles: { [PROJECT]: LINKED_PROFILE } } as const;
const read = async (path: string) => world.read(path);
const err = () => Bun.stripANSI(captured.err);

describe("clerk init for Android projects", () => {
  test("sets up the linked app instead of pulling keys into an env file", async () => {
    const f = await androidApp();

    const result = await runInit(world, { androidSdk: "ui", yes: true }, f.native(linked));

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(f.state.registrations).toHaveLength(1);
    expect(await read("app/build.gradle.kts")).toContain("clerk-android-ui");
    expect(await read(".env")).toBeUndefined();
    // Nothing installs a JS SDK or skills.
    expect(commandLines(result.spawned).filter((line) => !line.startsWith(KEYTOOL))).toEqual([]);
  });

  test("a layout native setup refuses falls back to the env file and the manual steps", async () => {
    const f = await androidApp();
    const build = join(PROJECT, "app/build.gradle.kts");
    project.files[build] = project.files[build]!.replace(
      "    defaultConfig {",
      "    productFlavors {}\n    defaultConfig {",
    );
    const reason = "the build declares product flavors or variant-specific build logic.";

    const result = await runInit(world, { json: true }, f.native(linked));

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(f.state.events).toEqual([]);
    expect(await read(".env")).toBe("CLERK_PUBLISHABLE_KEY=pk_test_linked\n");
    expect(err()).toContain(reason);
    expect(err()).toContain("Pulling the publishable key into the env file");
    // The scaffold prints the manual steps for the layout it fell back for.
    expect(err()).toContain(androidManualSteps(".env")[0]!);
    expect(JSON.parse(captured.out)).toMatchObject({
      status: "manual-setup-required",
      appIntegrationComplete: false,
      reason: expect.stringContaining(reason),
      envFile: ".env",
      next: expect.arrayContaining([expect.stringContaining("clerk env pull")]),
    });
  });

  test("other native setup failures are not swallowed", async () => {
    const f = await androidApp(
      {},
      {
        getNativeSettings: async () => {
          throw new ApiAnswer(500, '{"errors":[{"message":"Clerk is down"}]}');
        },
      },
    );

    const result = await runInit(world, { yes: true }, f.native(linked));

    expect(result.error?.message).toContain("Clerk is down");
    expect(await read(".env")).toBeUndefined();
  });

  test("links through the usual flow before native setup", async () => {
    const f = await androidApp();

    const result = await runInit(
      world,
      { yes: true },
      f.native({ session: "valid", search: async () => APP.application_id }),
    );

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(await world.profiles()).toEqual({ [world.project]: LINKED_PROFILE });
    expect(f.state.registrations).toHaveLength(1);
    // Native setup continues right after linking, so link's advice is left out.
    expect(captured.err).not.toContain("clerk env pull");
  });

  test("an agent with no app or link gets manual guidance naming the continuation", async () => {
    const f = await androidApp();

    const result = await runInit(
      world,
      { androidModule: "app" },
      f.native({ mode: "agent", session: "valid" }),
    );

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(commandLines(result.spawned)).toEqual([]);
    expect(f.state.events).toEqual([]);
    expect(err()).toContain("clerk init --app <app_id> --json --android-module app");
    expect(err()).not.toContain("clerk env pull");
  });

  test("an agent asking for JSON with no app gets an application-required status", async () => {
    const f = await androidApp();

    const result = await runInit(
      world,
      { json: true, androidFingerprint: ["ab".repeat(32)], androidSdk: "core" },
      f.native({ mode: "agent", session: "valid" }),
    );

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(commandLines(result.spawned)).toEqual([]);
    const status = JSON.parse(captured.out);
    expect(status).toMatchObject({ status: "application-required", appIntegrationComplete: false });
    expect(status.next[1]).toContain("configure the Android project");
    expect(status.next[1]).toContain(
      `\`clerk init --app <app_id> --json --android-fingerprint ${"ab".repeat(32)} --android-sdk core\``,
    );
    expect(result.stage).toBe("done");
  });

  test("a dry run inspects without signing in", async () => {
    const f = await androidApp();

    const result = await runInit(world, { dryRun: true, json: true }, f.native());

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(JSON.parse(captured.out)).toMatchObject({ mode: "read-only" });
    expect(requestLines(result.requests)).toEqual([]);
    expect(f.state.events).toEqual([]);
  });

  test("--android-* flags select Android setup without a root manifest", async () => {
    const f = await androidApp();
    const app = `${PROJECT}/app/`;
    for (const path of Object.keys(project.files).filter((path) => path.startsWith(app)))
      await project.rename(path, path.replace(app, `${PROJECT}/mobile/`));

    const result = await runInit(world, { androidModule: "mobile", yes: true }, f.native(linked));

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(f.state.registrations).toHaveLength(1);
    expect(await read("mobile/build.gradle.kts")).toContain("com.clerk:clerk-android-");
    // No starter was offered or written.
    expect(result.prompted).toEqual([]);
    expect(err()).not.toContain("Android app...");
  });

  test("--framework android without package.json does not trigger bootstrap", async () => {
    const f = await androidApp();

    const result = await runInit(world, { yes: true, framework: "android" }, f.native(linked));

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(err()).not.toContain("Android app...");
    expect(f.state.registrations).toHaveLength(1);
  });

  test("Android flags are usage errors on other frameworks and with --starter", async () => {
    await world.write({ "package.json": JSON.stringify({ dependencies: { react: "^19.0.0" } }) });

    // An Android flag alone selects Android setup, so the other framework is named.
    const other = await runInit(
      world,
      { framework: "react", androidPackage: "com.example.app" },
      linked,
    );
    const starter = await runInit(world, { starter: true, androidModule: "app" }, linked);
    const fingerprint = await runInit(world, { androidFingerprint: ["nope"] }, linked);

    expect(other.error?.message).toContain(
      "--android-package applies only to Android (Kotlin) projects.",
    );
    expect(starter.error?.message).toContain("--starter");
    expect(fingerprint.error?.message).toContain("SHA-256");
    expect(requestLines([...other.requests, ...starter.requests, ...fingerprint.requests])).toEqual(
      [],
    );
  });

  test("Apple flags are usage errors on an Android project", async () => {
    const f = await androidApp();

    const withApple = await runInit(world, { signInWithApple: true }, f.native(linked));
    const appleSdk = await runInit(world, { appleSdk: "ui" }, f.native(linked));

    expect(withApple.error?.message).toContain("only to iOS (Swift) projects");
    expect(appleSdk.error?.message).toContain("only to iOS (Swift) projects");
  });

  test("--prebuilt-auth-ui reaches Android setup", async () => {
    const f = await androidApp();

    const result = await runInit(world, { prebuiltAuthUi: true, yes: true }, f.native(linked));

    // --yes takes the core artifact for an existing app, which Android setup refuses the
    // prebuilt screen for: the flag got there.
    expect(result.error?.message).toBe(
      "The prebuilt sign-in screen requires clerk-android-ui; use --android-sdk ui.",
    );
    expect(f.state.events).toEqual([]);
  });
});

describe("clerk init --starter --framework android", () => {
  test("writes the app, then sets it up without a confirmation and with the UI default", async () => {
    const f = nativeAndroid();

    const result = await runInit(
      world,
      { starter: true, framework: "android", name: "MyApp", prebuiltAuthUi: true },
      f.native({ ...linked, texts: ["com.example.myapp"], confirms: [false] }),
    );

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(await read("MyApp/gradle/libs.versions.toml")).toContain("clerk-android-ui");
    expect(await read("MyApp/app/build.gradle.kts")).toContain("libs.clerk.android.ui");
    expect(f.state.registrations).toMatchObject([{ package_name: "com.example.myapp" }]);
    // The starter's own questions, then Google; neither the SDK artifact nor "Apply this setup?".
    expect(result.prompted).toEqual([
      "Application ID (package name):",
      "Enable native Sign in with Google?",
    ]);
    expect(err()).toContain("sign-in screen added");
    expect(await read("MyApp/.env")).toBeUndefined();
  });

  test("passes --android-package and the name to the starter", async () => {
    const f = nativeAndroid();

    const result = await runInit(
      world,
      {
        starter: true,
        framework: "android",
        name: "MyApp",
        androidPackage: "org.acme.app",
        androidSdk: "ui",
        yes: true,
      },
      f.native(linked),
    );

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(await read("MyApp/app/build.gradle.kts")).toContain('applicationId = "org.acme.app"');
    expect(f.state.registrations).toMatchObject([{ package_name: "org.acme.app" }]);
  });

  test("an agent with --json and no app creates the app and reports application-required with the continuation", async () => {
    const f = nativeAndroid();

    const result = await runInit(
      world,
      { starter: true, framework: "android", json: true, name: "MyApp" },
      f.native({ mode: "agent", session: "valid" }),
    );

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(await read("MyApp/app/build.gradle.kts")).toBeDefined();
    expect(f.state.events).toEqual([]);
    expect(JSON.parse(captured.out)).toMatchObject({
      status: "application-required",
      starter: expect.objectContaining({ projectName: "MyApp", platform: "android" }),
      next: [
        expect.any(String),
        expect.stringContaining("cd MyApp && clerk init --app <app_id> --json"),
      ],
    });
  });

  test("an answer only the user can give is an input-required status with --json", async () => {
    const f = nativeAndroid();

    const result = await runInit(
      world,
      { starter: true, framework: "android", json: true },
      f.native({ mode: "agent", session: "valid" }),
    );

    expect(result.error?.message).toContain("--name is required");
    expect(JSON.parse(captured.out)).toMatchObject({
      status: "input-required",
      input: { field: "name", flag: "--name", suggestion: "MyClerkApp" },
    });
  });

  test.each<{ flag: string; options: InitOptions; input: Record<string, unknown> }>([
    {
      flag: "--name",
      options: { name: "class" },
      input: {
        field: "name",
        question: "What would you like to name your app?",
        issue:
          "Invalid --name \"class\": class is a Kotlin keyword, so it can't name the app's package. Pick a different name, like MyApp.",
      },
    },
    {
      flag: "--android-package",
      options: { name: "MyApp", androidPackage: "myapp" },
      input: {
        field: "androidPackage",
        question: "What applicationId (package name) should your Android app use?",
        issue:
          'Invalid --android-package "myapp": Enter a reverse-DNS applicationId with at least two segments, like com.example.myapp.',
      },
    },
  ])("--json reports an invalid $flag as input-required", async ({ flag, options, input }) => {
    const f = nativeAndroid();

    const result = await runInit(
      world,
      { starter: true, framework: "android", json: true, ...options },
      f.native({ mode: "agent", session: "valid" }),
    );

    expect(result.error).toMatchObject({ message: input.issue, exitCode: 2 });
    expect(JSON.parse(captured.out)).toMatchObject({
      status: "input-required",
      input: { ...input, flag },
    });
  });

  test("refuses the accountless flags and --android-module before writing", async () => {
    const f = nativeAndroid();

    const accountless = await runInit(
      world,
      { starter: true, framework: "android", accountless: true },
      f.native(linked),
    );
    const module = await runInit(
      world,
      { starter: true, framework: "android", androidModule: "app" },
      f.native(linked),
    );
    const sdk = await runInit(
      world,
      { starter: true, framework: "android", androidSdk: "core", prebuiltAuthUi: true },
      f.native(linked),
    );

    expect(accountless.error?.message).toContain("link a Clerk application instead");
    expect(module.error?.message).toContain("--starter");
    expect(sdk.error?.message).toContain("--android-sdk ui");
    expect(Object.keys(project.files).filter((path) => path.startsWith(`${PROJECT}/`))).toEqual([]);
  });
});

describe("clerk init --sign-in-with-google flags", () => {
  test("the Google flags reach native setup and the agent continuation", async () => {
    const f = await androidApp();

    const result = await runInit(
      world,
      {
        json: true,
        signInWithGoogle: true,
        googleClientId: "1-a.apps.googleusercontent.com",
        googleClientSecretFile: "-",
      },
      f.native({ mode: "agent", session: "valid" }),
    );

    expect(result.exit).toStrictEqual(Exit.succeed(undefined));
    expect(JSON.parse(captured.out).next[1]).toContain(
      "--sign-in-with-google --google-client-id 1-a.apps.googleusercontent.com --google-client-secret-file -",
    );
  });

  test("the credential flags need --sign-in-with-google, and a dry run takes no secret", async () => {
    const f = await androidApp();

    const clientId = await runInit(
      world,
      { googleClientId: "1-a.apps.googleusercontent.com" },
      f.native(linked),
    );
    const dryRun = await runInit(
      world,
      { dryRun: true, signInWithGoogle: true, googleClientSecretFile: "x" },
      f.native(linked),
    );

    expect(clientId.error?.message).toContain("apply with --sign-in-with-google");
    expect(dryRun.error?.message).toContain("--dry-run never configures");
  });
});
