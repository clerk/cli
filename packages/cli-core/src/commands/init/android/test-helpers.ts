/**
 * Android projects and fakes for native Android setup's tests. Projects live in memory
 * ({@link NativeProject}) on the fake platform's FileSystem and SafeFiles, `git` answers from the
 * project's fake repository, `keytool` from a scripted debug keystore, and the Platform API from
 * handler objects shaped like the endpoints it calls.
 */

import { dirname, join } from "node:path";
import { Effect, FileSystem } from "effect";
import { toFailure } from "../../../lib/errors.ts";
import type {
  AndroidApplication,
  Application,
  InstanceConfigSchema,
  NativeSettings,
} from "../../../lib/plapi.ts";
import type { MainServices } from "../../../lib/runtime.ts";
import { runCommand } from "../../../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  inMemoryFileSystem,
  jsonResponse,
  type ProcessResult,
  type RecordedRequest,
  type SpawnedCommand,
} from "../../../test/lib/platform.ts";
import { ApiAnswer } from "../ios/native-platform-test-helpers.ts";
import { nativeProject, type NativeProject } from "../ios/native-project-test-helpers.ts";
import type { DebugKeystore } from "./identity.ts";

export { ApiAnswer } from "../ios/native-platform-test-helpers.ts";

export const FIXTURE_KEY = `pk_test_${btoa("fixture.clerk.accounts.dev$")}`;
export const DEBUG_FINGERPRINT = Array(32).fill("AB").join(":");
export const RELEASE_FINGERPRINT = Array(32).fill("CD").join(":");
export const DEBUG_SHA1 = Array(20).fill("1A").join(":");

export interface AndroidFixtureOptions {
  /** Build script dialect. */
  groovy?: boolean;
  /** Write gradle/libs.versions.toml and use its aliases in the module. */
  catalog?: boolean;
  /** The Kotlin version to declare, or none. */
  kotlin?: string | false;
  /** The AGP version to declare. */
  agp?: string;
  minSdk?: number | "catalog";
  applicationId?: string | false;
  debugSuffix?: string;
  /** A Clerk SDK dependency to declare (literal or catalog). */
  clerk?: { product: "core" | "ui"; version: string } | false;
  /** An Application subclass registered in the manifest. */
  application?: "custom" | "custom-initialized" | "unsupported" | "java";
  internetPermission?: boolean;
  /** A `clerk.xml` written by an earlier run, with this key. */
  keyResource?: string;
  /** Put the module at the root instead of `app/`. */
  rootModule?: boolean;
}

const projects = new Map<string, NativeProject>();
let fixtures = 0;

/** A new empty project under a root no other test uses. */
export function androidProject(root = `/work/clerk-android-${++fixtures}`): NativeProject {
  const project = nativeProject(root);
  projects.set(root, project);
  return project;
}

/** The in-memory project at `root`, made by {@link createAndroidFixture} or {@link androidProject}. */
export function projectAt(root: string): NativeProject {
  const project = projects.get(root);
  if (!project) throw new Error(`no in-memory Android project at ${root}`);
  return project;
}

/** A project file's contents, by its path relative to `root`; undefined when it doesn't exist. */
export const readProjectFile = (root: string, path: string): string | undefined =>
  projectAt(root).files[join(root, path)];

/** Write a project file, by its path relative to `root`, keeping an existing file's identity. */
export const writeProjectFile = (root: string, path: string, contents: string) => {
  projectAt(root).files[join(root, path)] = contents;
};

/** Rewrite an existing project file, by its path relative to `root`, with `change`. */
export const editFile = (root: string, path: string, change: (source: string) => string) =>
  writeProjectFile(root, path, change(readProjectFile(root, path)!));

/** The paths of a folder's files and folders, relative to it, without recursing. */
export const projectEntries = (root: string, path = "."): string[] => {
  const base = join(root, path);
  return [
    ...new Set(
      Object.keys(projectAt(root).files)
        .filter((file) => file.startsWith(`${base}/`))
        .map((file) => file.slice(base.length + 1).split("/")[0]!),
    ),
  ].sort();
};

/** Writes an Android Studio style project into a new in-memory project (or `root`'s), answering its root. */
export function createAndroidFixture(options: AndroidFixtureOptions = {}, root?: string): string {
  const project = root ? (projects.get(root) ?? androidProject(root)) : androidProject();
  root = project.root;
  const module = options.rootModule ? "." : "app";
  const kts = !options.groovy;
  const q = (value: string) => (kts ? `"${value}"` : `'${value}'`);
  const eq = kts ? " = " : " ";
  const catalog = options.catalog ?? false;
  const kotlin = options.kotlin === undefined ? "2.3.21" : options.kotlin;
  const agp = options.agp ?? "9.2.1";
  const write = (path: string, content: string) => project.write(join(root!, path), content);
  const at = (path: string) => (module === "." ? path : join(module, path));
  const clerkCoordinate = options.clerk
    ? `com.clerk:clerk-android-${options.clerk.product === "ui" ? "ui" : "api"}:${options.clerk.version}`
    : "";
  if (catalog) {
    write(
      "gradle/libs.versions.toml",
      [
        "[versions]",
        `agp = "${agp}"`,
        ...(kotlin ? [`kotlin = "${kotlin}"`] : []),
        'coreKtx = "1.18.0"',
        ...(options.minSdk === "catalog" ? ['minSdk = "23"'] : []),
        ...(options.clerk ? [`clerk = "${options.clerk.version}"`] : []),
        "",
        "[libraries]",
        'androidx-core-ktx = { group = "androidx.core", name = "core-ktx", version.ref = "coreKtx" }',
        ...(options.clerk
          ? [
              `clerk-android-${options.clerk.product === "ui" ? "ui" : "api"} = { module = "com.clerk:clerk-android-${options.clerk.product === "ui" ? "ui" : "api"}", version.ref = "clerk" }`,
            ]
          : []),
        "",
        "[plugins]",
        'android-application = { id = "com.android.application", version.ref = "agp" }',
        ...(kotlin
          ? [
              'kotlin-compose = { id = "org.jetbrains.kotlin.plugin.compose", version.ref = "kotlin" }',
            ]
          : []),
        "",
      ].join("\n"),
    );
  }
  const plugins = catalog
    ? [
        "alias(libs.plugins.android.application)",
        ...(kotlin ? ["alias(libs.plugins.kotlin.compose)"] : []),
      ]
    : [
        `id(${q("com.android.application")})${module === "." ? ` version ${q(agp)}` : ""}`,
        ...(kotlin ? [`id(${q("org.jetbrains.kotlin.android")}) version ${q(kotlin)}`] : []),
      ];
  const minSdk =
    options.minSdk === "catalog"
      ? "libs.versions.minSdk.get().toInt()"
      : String(options.minSdk ?? 24);
  const applicationId =
    options.applicationId === false
      ? 'providers.gradleProperty("appId").get()'
      : q(options.applicationId ?? "com.example.myapp");
  const dependencies = [
    catalog
      ? "implementation(libs.androidx.core.ktx)"
      : `implementation(${q("androidx.core:core-ktx:1.18.0")})`,
    ...(options.clerk
      ? [
          catalog
            ? `implementation(libs.clerk.android.${options.clerk.product === "ui" ? "ui" : "api"})`
            : `implementation(${q(clerkCoordinate)})`,
        ]
      : []),
  ];
  write(
    at(kts ? "build.gradle.kts" : "build.gradle"),
    [
      "plugins {",
      ...plugins.map((line) => `    ${line}`),
      "}",
      "",
      "android {",
      `    namespace${eq}${q("com.example.myapp")}`,
      `    compileSdk${eq}36`,
      "    defaultConfig {",
      `        applicationId${eq}${applicationId}`,
      `        minSdk${eq}${minSdk}`,
      `        targetSdk${eq}36`,
      "    }",
      ...(options.debugSuffix
        ? [
            "    buildTypes {",
            "        debug {",
            `            applicationIdSuffix${eq}${q(options.debugSuffix)}`,
            "        }",
            "    }",
          ]
        : []),
      "}",
      "",
      "dependencies {",
      ...dependencies.map((line) => `    ${line}`),
      "}",
      "",
    ].join("\n"),
  );
  if (module !== ".")
    write(
      "build.gradle.kts",
      catalog
        ? "plugins {\n    alias(libs.plugins.android.application) apply false\n}\n"
        : `plugins {\n    id("com.android.application") version "${agp}" apply false\n}\n`,
    );
  const applicationName =
    options.application === "java" ? ".JavaApp" : options.application ? ".CustomApp" : undefined;
  write(
    at("src/main/AndroidManifest.xml"),
    `<?xml version="1.0" encoding="utf-8"?>\n<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n${options.internetPermission ? '    <uses-permission android:name="android.permission.INTERNET" />\n' : ""}    <!-- android:name=".Commented" -->\n    <application${applicationName ? `\n        android:name="${applicationName}"` : ""}\n        android:label="My App">\n        <activity android:name=".MainActivity" android:exported="true" />\n    </application>\n</manifest>\n`,
  );
  if (options.application === "custom")
    write(
      at("src/main/java/com/example/myapp/CustomApp.kt"),
      "package com.example.myapp\n\nimport android.app.Application\n\nclass CustomApp : Application() {\n    override fun onCreate() {\n        super.onCreate() // keep\n        startExistingService()\n    }\n\n    private fun startExistingService() {}\n}\n",
    );
  if (options.application === "custom-initialized")
    write(
      at("src/main/java/com/example/myapp/CustomApp.kt"),
      `package com.example.myapp\n\nimport android.app.Application\nimport com.clerk.api.Clerk\n\nclass CustomApp : Application() {\n    override fun onCreate() {\n        super.onCreate()\n        Clerk.initialize(this, publishableKey = "${FIXTURE_KEY}")\n    }\n}\n`,
    );
  if (options.application === "unsupported")
    write(
      at("src/main/java/com/example/myapp/CustomApp.kt"),
      "package com.example.myapp\n\nimport android.app.Application\n\nclass CustomApp : Application() {\n    override fun onCreate() {\n        if (BuildConfig.DEBUG) super.onCreate() else super.onCreate()\n    }\n}\n",
    );
  if (options.application === "java")
    write(
      at("src/main/java/com/example/myapp/JavaApp.java"),
      "package com.example.myapp;\n\npublic class JavaApp extends android.app.Application {}\n",
    );
  if (options.keyResource)
    write(
      at("src/main/res/values/clerk.xml"),
      `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <!-- Generated by Clerk CLI -->\n    <string name="clerk_publishable_key" translatable="false">${options.keyResource}</string>\n</resources>\n`,
    );
  return root;
}

/** An in-memory Platform API for the native Android endpoints. */
export function fakeNativeAPI() {
  const state = {
    enabled: false,
    registrations: [] as AndroidApplication[],
    events: [] as string[],
    keys: [] as string[],
    createError: undefined as unknown,
    lostCreate: false,
    listFails: false,
    failEnable: false,
    production: false,
    wrongApp: false,
    changedKey: false,
  };
  const api = {
    async fetchApplication(
      id: string,
      options?: { includeSecretKeys: boolean },
    ): Promise<Application> {
      if (options?.includeSecretKeys !== false)
        throw new Error("Secret keys must not be requested");
      return {
        application_id: state.wrongApp ? "app_wrong" : id,
        instances: [
          {
            instance_id: "ins_test",
            environment_type: state.production ? "production" : "development",
            publishable_key: state.changedKey
              ? `pk_test_${btoa("changed.clerk.accounts.dev$")}`
              : FIXTURE_KEY,
          },
        ],
      } as never;
    },
    async getNativeSettings(): Promise<NativeSettings> {
      return { object: "native_settings", api_enabled: state.enabled };
    },
    async listAndroidApplications(): Promise<AndroidApplication[]> {
      if (state.listFails)
        throw new ApiAnswer(500, '{"errors":[{"message":"Registrations unavailable"}]}');
      return [...state.registrations];
    },
    async createAndroidApplication(
      _app: string,
      _instance: string,
      params: { namespace: string; package_name: string; fingerprints: string[] },
      idempotencyKey: string,
    ): Promise<AndroidApplication> {
      state.events.push("register");
      state.keys.push(idempotencyKey);
      if (state.createError) throw state.createError;
      const created: AndroidApplication = {
        object: "android_application",
        id: `androidapp_${state.registrations.length + 1}`,
        ...params,
      };
      state.registrations.push(created);
      if (state.lostCreate) throw new TypeError("fetch failed");
      return created;
    },
    async enableNativeApi(): Promise<NativeSettings> {
      state.events.push("enable-native");
      if (state.failEnable) throw new ApiAnswer(500, "{}");
      state.enabled = true;
      return { object: "native_settings", api_enabled: true };
    },
  };
  return { api, state };
}

export type NativeAndroidAPI = ReturnType<typeof fakeNativeAPI>["api"];
export type GoogleAPI = ReturnType<typeof fakeGoogleAPI>["api"];

/** Where the scripted debug keystore and `keytool` are. */
export const DEBUG_KEYSTORE = "/Users/test/.android/debug.keystore";
const JAVA_HOME = "/Users/test/jdk";
export const KEYTOOL = join(JAVA_HOME, "bin", "keytool");

/**
 * A debug keystore `keytool` reads as `status`: `found` prints the debug fingerprints,
 * `failed` exits like macOS's JDK-less stub, `no-keytool` has no keytool, `no-keystore` no keystore.
 */
export interface KeystoreScript {
  status: Exclude<DebugKeystore["status"], "custom-signing">;
}

export function keystore(status: KeystoreScript["status"] = "found"): KeystoreScript {
  return { status };
}

/** The fakes a native Android program runs against. */
export interface AndroidDependencies {
  /** The project root; its in-memory project is the one the program reads and writes. */
  root?: string;
  api?: Partial<NativeAndroidAPI>;
  googleAPI?: Partial<GoogleAPI>;
  /** The debug keystore keytool reads; none when unset. */
  debugKeystore?: KeystoreScript;
  /** Files with an execute bit, so `PATH` lookups find them. */
  executables?: ReadonlyArray<string>;
}

export type AndroidScenario = Pick<
  FakePlatformOptions,
  "confirms" | "selects" | "texts" | "text" | "passwords" | "stdin" | "stdinIsTerminal"
> & {
  readonly mode?: "human" | "agent";
  /** More environment variables. */
  readonly env?: Record<string, string>;
  /** Runs before the scripted processes; answer undefined to fall through. */
  readonly spawn?: (spawned: SpawnedCommand) => ProcessResult | undefined;
};

const PLAPI_URL = "https://plapi.clerk.test";
const applicationPath = /^\/v1\/platform\/applications\/([^/]+)(?:\/instances\/([^/]+)\/(.+))?$/;

async function answer(
  request: RecordedRequest,
  api: Partial<NativeAndroidAPI>,
  google: Partial<GoogleAPI>,
): Promise<unknown> {
  const url = new URL(request.url);
  const match = applicationPath.exec(url.pathname);
  if (!match) return undefined;
  const [, app, instance, rest] = match.map((part) => part && decodeURIComponent(part));
  const keys = url.searchParams.getAll("keys").flatMap((key) => key.split(","));
  const body = request.body ? JSON.parse(request.body) : undefined;
  switch (`${request.method} ${rest ?? ""}`) {
    case "GET ":
      return api.fetchApplication?.(app!, {
        includeSecretKeys: url.searchParams.get("include_secret_keys") === "true",
      });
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
      return google.fetchInstanceConfig?.(app!, instance!, keys);
    case "GET config/schema":
      return google.fetchInstanceConfigSchema?.();
    case "PATCH config":
      return google.patchInstanceConfig?.(app!, instance!, body, {
        dryRun: url.searchParams.get("dry_run") === "true",
        ifMatch: request.headers["if-match"] ?? "",
      });
    default:
      return undefined;
  }
}

/** `keytool -list` as the scripted keystore answers it. */
function keytoolOutput(script: KeystoreScript | undefined): ProcessResult {
  if (script?.status === "failed")
    return { exitCode: 1, stderr: "Unable to locate a Java Runtime.\n" };
  return {
    stdout: `Certificate fingerprints:\n\t SHA1: ${DEBUG_SHA1}\n\t SHA256: ${DEBUG_FINGERPRINT}\n`,
  };
}

/**
 * Run `program` against `dependencies` and answer what the CLI would see: its result, or the
 * failure the global handler gets, with what it spawned, requested, and asked.
 */
export const runAndroidExitEffect = Effect.fn("runAndroidExit")(function* <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  dependencies: AndroidDependencies = {},
  { mode = "agent", env = {}, spawn, ...prompts }: AndroidScenario = {},
) {
  const project = dependencies.root ? projectAt(dependencies.root) : androidProject();
  const script = dependencies.debugKeystore;
  const { files } = project;
  if (script && script.status !== "no-keystore") files[DEBUG_KEYSTORE] ??= "";
  if (script && script.status !== "no-keystore" && script.status !== "no-keytool")
    files[KEYTOOL] ??= "#!/bin/sh\n";
  const modes = new Map<string, number>();
  // The starter's Gradle wrapper is written as bytes and made executable.
  const fileSystem: FileSystem.FileSystem = {
    ...inMemoryFileSystem(files, [], [], dependencies.executables ?? []),
    writeFile: (path, data) =>
      Effect.sync(() => {
        files[path] = new TextDecoder().decode(data);
      }),
    chmod: (path, mode) => Effect.sync(() => void modes.set(path, mode)),
  };
  const platform = fakePlatform({
    ...prompts,
    fileSystem,
    safeFiles: project.safeFiles.service,
    env: {
      CLERK_PLATFORM_API_KEY: "ak_test",
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      ANDROID_USER_HOME: dirname(DEBUG_KEYSTORE),
      JAVA_HOME,
      ...env,
    },
    spawn: (spawned) => {
      const scripted = spawn?.(spawned);
      if (scripted) return scripted;
      if (spawned.command === "git") return project.git(spawned);
      if (spawned.command === KEYTOOL) return keytoolOutput(script);
      return { exitCode: 1, stderr: `${spawned.command} is not scripted` };
    },
    respond: async (request) => {
      try {
        const value = await answer(request, dependencies.api ?? {}, dependencies.googleAPI ?? {});
        return value === undefined ? undefined : jsonResponse(value);
      } catch (error) {
        // An API error answers with its status; anything else is a lost connection.
        if (error instanceof ApiAnswer) return new Response(error.body, { status: error.status });
        throw error;
      }
    },
  });
  const exit = yield* runCommand(program, platform.layer, mode);
  const failure = failureOf(exit);
  return {
    exit,
    error: failure === undefined ? undefined : toFailure(failure),
    failure,
    spawned: platform.spawned,
    requests: platform.requests,
    prompted: platform.prompted,
    modes,
    project,
  };
});

/**
 * {@link runAndroidExitEffect}, succeeding with the program's result or failing with the tagged
 * error it failed with (`.message` is what the CLI would print).
 */
export const runAndroidEffect = <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  dependencies?: AndroidDependencies,
  scenario?: AndroidScenario,
): Effect.Effect<A, unknown> =>
  runAndroidExitEffect(program, dependencies, scenario).pipe(
    Effect.flatMap(({ exit, failure }) =>
      exit._tag === "Success"
        ? Effect.succeed(exit.value)
        : Effect.fail(failure ?? new Error("The native setup program was interrupted.")),
    ),
  );

/** {@link runAndroidExitEffect} as a promise, for tests not yet on `@effect/vitest`. */
export async function runAndroidExit<A, E>(
  program: Effect.Effect<A, E, MainServices>,
  dependencies?: AndroidDependencies,
  scenario?: AndroidScenario,
) {
  return Effect.runPromise(runAndroidExitEffect(program, dependencies, scenario));
}

/** {@link runAndroidEffect} as a promise, for tests not yet on `@effect/vitest`. */
export async function runAndroid<A, E>(
  program: Effect.Effect<A, E, MainServices>,
  dependencies?: AndroidDependencies,
  scenario?: AndroidScenario,
): Promise<A> {
  const { exit, failure } = await runAndroidExit(program, dependencies, scenario);
  if (exit._tag === "Success") return exit.value;
  throw failure ?? new Error("The native setup program was interrupted.");
}

/** The error `effect` fails with. */
export const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect);

/** The message of the error `effect` fails with, as the CLI would print it. */
export const failureMessage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect).pipe(
    Effect.map((error) => (error instanceof Error ? error.message : String(error))),
  );

/** A registration of the package that lists a release fingerprint but not this machine's. */
export const releaseOnlyRegistration = () => ({
  object: "android_application" as const,
  id: "androidapp_1",
  namespace: "android_app",
  package_name: "com.example.myapp",
  fingerprints: [RELEASE_FINGERPRINT],
});

/** The `keytool` command lines a run spawned. */
export const keytoolRuns = (spawned: ReadonlyArray<SpawnedCommand>) =>
  spawned.filter(({ command }) => command.endsWith("keytool"));

export const FAKE_GOOGLE_CLIENT_ID = "123456789012-fakefakefakefake.apps.googleusercontent.com";
export const FAKE_GOOGLE_CLIENT_SECRET = "GOCSPX-FAKE_SECRET_MUST_NOT_ESCAPE";

/** An in-memory Platform API config endpoint for the Google connection. */
export function fakeGoogleAPI(initial: Record<string, unknown> = { enabled: false }) {
  const state = {
    connection: { ...initial } as Record<string, unknown>,
    configVersion: "v1_1234abcd",
    events: [] as string[],
    patches: [] as Record<string, unknown>[],
    schemaMissing: false,
    noVersion: false,
    failPatch: false,
  };
  const api = {
    async fetchInstanceConfig(
      _app: string,
      _instance: string,
      keys?: string[],
    ): Promise<Record<string, unknown>> {
      if (!keys?.includes("connection_oauth_google"))
        throw new ApiAnswer(400, '{"errors":[{"message":"Unexpected keys"}]}');
      return {
        ...(state.noVersion ? {} : { config_version: state.configVersion }),
        connection_oauth_google: { ...state.connection },
      };
    },
    async fetchInstanceConfigSchema(): Promise<InstanceConfigSchema> {
      return state.schemaMissing
        ? { properties: {} }
        : {
            properties: {
              connection_oauth_google: {
                type: "object",
                properties: {
                  enabled: { type: "boolean" },
                  authenticatable: { type: "boolean" },
                  client_id: { type: "string" },
                  client_secret: { type: "string", "x-clerk-sensitive": true },
                },
              },
            },
          };
    },
    async patchInstanceConfig(
      _app: string,
      _instance: string,
      config: Record<string, unknown>,
      options: { dryRun: boolean; ifMatch: string },
    ): Promise<Record<string, unknown>> {
      state.events.push(options.dryRun ? "google-dry-run" : "google-apply");
      if (options.ifMatch !== state.configVersion)
        throw new ApiAnswer(412, '{"errors":[{"message":"If-Match mismatch"}]}');
      if (state.failPatch) throw new ApiAnswer(422, '{"errors":[{"message":"Patch refused"}]}');
      const patch = config.connection_oauth_google as Record<string, unknown>;
      const before = { ...state.connection };
      const after = { ...before, ...patch };
      if (!options.dryRun) {
        state.connection = after;
        state.configVersion = "v1_9876fedc";
        state.patches.push(patch);
      }
      return {
        dry_run: options.dryRun,
        before: { connection_oauth_google: before },
        after: { connection_oauth_google: after },
      };
    },
  };
  return { api, state };
}
