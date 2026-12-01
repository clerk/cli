import { describe, expect, it } from "@effect/vitest";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import type { Profile } from "../../startup/config.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import { captureLogAndUi, type CapturedOutput, runCommand } from "../../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { frameClose } from "../../test/lib/stubs.ts";
import { doctorProgram } from "./doctor.ts";
import { CHECK_NAME, type CheckResult, type DoctorOptions } from "./types.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const PLAPI_URL = "https://plapi.test";
const APP_URL = `${PLAPI_URL}/v1/platform/applications/app_1`;

const application = {
  application_id: "app_1",
  name: "My App",
  instances: [
    {
      instance_id: "ins_dev",
      environment_type: "development",
      publishable_key: "pk_test",
      secret_key: "sk_test",
    },
    {
      instance_id: "ins_prod",
      environment_type: "production",
      publishable_key: "pk_live",
      secret_key: "sk_live",
    },
  ],
};

const profile: Profile = {
  workspaceId: "org_1",
  appId: "app_1",
  instances: { development: "ins_dev", production: "ins_prod" },
};

const ENV_FILE = "CLERK_PUBLISHABLE_KEY=pk_test\nCLERK_SECRET_KEY=sk_test\n";

/** A Platform API that knows the linked application. */
function plapi(request: RecordedRequest): Response | undefined {
  if (request.url.startsWith(APP_URL)) return jsonResponse(application);
  if (request.url === `${PLAPI_URL}/v1/platform/applications`) return jsonResponse([]);
  return undefined;
}

interface Setup extends FakePlatformOptions {
  /** Files keyed by path relative to the project directory. */
  readonly project?: Record<string, string>;
  readonly mode?: "human" | "agent";
}

/**
 * A linked project with a Platform API key and a complete env file: every
 * check passes or only warns.
 */
const runDoctor = Effect.fn("runDoctor")(function* (
  options: DoctorOptions = {},
  setup: Setup = {},
) {
  const { project = { ".env.local": ENV_FILE }, mode = "human", files, env, ...rest } = setup;
  const platform = fakePlatform({
    env: {
      CLERK_CONFIG_DIR: CONFIG_DIR,
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_PLATFORM_API_KEY: "ak_test_key",
      ...env,
    },
    files: {
      [CONFIG_PATH]: JSON.stringify({ profiles: { [CWD]: profile } }),
      ...Object.fromEntries(Object.entries(project).map(([path, text]) => [join(CWD, path), text])),
      ...files,
    },
    respond: plapi,
    spawn: notARepo,
    ...rest,
  });
  const exit = yield* runCommand(doctorProgram({ ...options, cwd: CWD }), platform.layer, mode);
  return { exit, platform };
});

const reportedFailureOf = (exit: Exit.Exit<unknown, unknown>) => {
  const error = toFailure(failureOf(exit));
  return { message: error.message, code: error.kind === "cli" ? error.code : undefined };
};

const jsonResults = (captured: CapturedOutput) => JSON.parse(captured.out) as CheckResult[];

describe("doctor", () => {
  it.effect("a run with no failing check succeeds and closes the frame as passing", () =>
    Effect.gen(function* () {
      const { captured, uiCapture } = yield* captureLogAndUi;
      const { exit } = yield* runDoctor();

      expect(exit).toStrictEqual(Exit.succeed(undefined));
      expect(uiCapture.out).toContain("Running diagnostics");
      expect(frameClose(uiCapture.out)).toBe("All checks passing");
      expect(captured.err).toContain("Linked via directory");
    }),
  );

  it.effect("a check that found a problem fails with doctor_failed", () =>
    Effect.gen(function* () {
      const { captured, uiCapture } = yield* captureLogAndUi;
      const { exit } = yield* runDoctor({}, { files: { [CONFIG_PATH]: "{}" }, project: {} });

      expect(reportedFailureOf(exit)).toStrictEqual({
        message: "Doctor found issues with your Clerk integration",
        code: ERROR_CODE.DOCTOR_FAILED,
      });
      expect(captured.err).toContain("Not linked to a Clerk application");
      // The frame is left open for the error that lists the failing checks.
      expect(uiCapture.out).toContain("Running diagnostics");
      expect(frameClose(uiCapture.out)).toBeUndefined();
    }),
  );

  it.effect("a crashed check is named on screen and fails with doctor_check_crashed", () =>
    Effect.gen(function* () {
      const { captured } = yield* captureLogAndUi;
      const { exit } = yield* runDoctor({}, { unreadable: [CONFIG_PATH] });

      const failure = reportedFailureOf(exit);
      expect(failure.code).toBe(ERROR_CODE.DOCTOR_CHECK_CRASHED);
      // The message must not send the reader to their project for a CLI bug.
      expect(failure.message).toContain("bug in the Clerk CLI");
      expect(captured.err).toContain(`${CHECK_NAME.configFile} check crashed:`);
    }),
  );

  it.effect("other checks still answer when one crashes", () =>
    Effect.gen(function* () {
      const { captured } = yield* captureLogAndUi;
      yield* runDoctor({ json: true }, { unreadable: [CONFIG_PATH] });

      const results = jsonResults(captured);
      expect(results.find((r) => r.name === CHECK_NAME.configFile)).toMatchObject({
        status: "fail",
        crashed: true,
      });
      expect(results.find((r) => r.name === CHECK_NAME.shellCompletion)?.crashed).toBeUndefined();
    }),
  );

  it.effect("an agent gets the host execution check first; a human does not get it", () =>
    Effect.gen(function* () {
      const { captured } = yield* captureLogAndUi;
      yield* runDoctor({ json: true }, { mode: "agent" });
      const agentNames = jsonResults(captured).map((r) => r.name);
      captured.clear();
      yield* runDoctor({ json: true });
      const humanNames = jsonResults(captured).map((r) => r.name);

      expect(agentNames[0]).toBe(CHECK_NAME.hostExecution);
      expect(agentNames).toHaveLength(Object.keys(CHECK_NAME).length);
      expect(humanNames).toEqual(agentNames.slice(1));
    }),
  );

  it.effect("--json prints every result with fix labels, and no frame", () =>
    Effect.gen(function* () {
      const { captured, uiCapture } = yield* captureLogAndUi;
      yield* runDoctor({ json: true }, { project: {} });

      const envVars = jsonResults(captured).find((r) => r.name === CHECK_NAME.envVars);
      expect(envVars).toMatchObject({ status: "warn", fix: "Pull env vars with clerk env pull" });
      expect(uiCapture.out).not.toContain("All checks passing");
    }),
  );

  it.effect("--spotlight leaves passing results out", () =>
    Effect.gen(function* () {
      const { captured } = yield* captureLogAndUi;
      yield* runDoctor({ json: true, spotlight: true });

      const results = jsonResults(captured);
      expect(results.length).toBeGreaterThan(0);
      expect(results.every((r) => r.status !== "pass")).toBe(true);
    }),
  );

  it.effect("--verbose shows each result's detail", () =>
    Effect.gen(function* () {
      const { captured } = yield* captureLogAndUi;
      yield* runDoctor({ verbose: true });

      expect(captured.err).toContain("Dev instance: ins_dev");
    }),
  );

  describe("pinned JWT keys", () => {
    const keyFile = "CLERK_JWT_KEY=not-for-output";
    const projectManifest = JSON.stringify({
      dependencies: { next: "15.0.0", "@clerk/nextjs": "6.0.0" },
    });
    const backendPath = "node_modules/@clerk/backend/package.json";
    const manifest = (version: string) => JSON.stringify({ version });

    const result = Effect.fn("pinnedJwtKeyResult")(function* (setup: Setup) {
      const { captured } = yield* captureLogAndUi;
      yield* runDoctor({ json: true }, setup);
      return jsonResults(captured).find((check) => check.name === CHECK_NAME.jwtKey);
    });

    it.effect.each([
      { version: "1.99.0", status: "warn", upgrade: "Clerk SDK built on" },
      { version: "2.34.0", status: "warn", upgrade: "2.35.0+" },
      { version: "2.35.0", status: "pass", upgrade: undefined },
      { version: "3.35.0", status: "warn", upgrade: "3.36.0+" },
      { version: "3.36.0", status: "pass", upgrade: undefined },
      { version: "4.0.0", status: "pass", upgrade: undefined },
    ])("reports $status for backend $version", ({ version, status, upgrade }) =>
      Effect.gen(function* () {
        const check = yield* result({
          project: {
            ".env": keyFile,
            ".env.local": ENV_FILE,
            "package.json": projectManifest,
            [backendPath]: manifest(version),
          },
        });
        expect(check).toMatchObject({ status, message: expect.stringContaining(version) });
        expect(JSON.stringify(check)).not.toContain("not-for-output");
        if (upgrade) {
          expect(check?.remedy).toContain(upgrade);
          expect(check?.remedy).toContain("remove CLERK_JWT_KEY");
        }
      }),
    );

    it.effect("skips when there are no nonempty JWT keys", () =>
      Effect.gen(function* () {
        expect(yield* result({ project: { ".env": "CLERK_JWT_KEY=" } })).toMatchObject({
          status: "pass",
          message: expect.stringContaining("no pinned JWT key"),
        });
      }),
    );

    it.effect("skips non-JavaScript projects", () =>
      Effect.gen(function* () {
        expect(yield* result({ project: { ".env": keyFile } })).toMatchObject({
          status: "pass",
          message: expect.stringContaining("no package.json"),
        });
      }),
    );

    it.effect("reports unknown version for a JavaScript project without the SDK installed", () =>
      Effect.gen(function* () {
        expect(yield* result({ project: { ".env": keyFile, "package.json": "{}" } })).toMatchObject(
          {
            status: "warn",
            message: expect.stringContaining("version could not be determined"),
          },
        );
      }),
    );

    it.effect("includes prefixed process-env keys but not their values", () =>
      Effect.gen(function* () {
        const name = "NUXT_PUBLIC_CLERK_JWT_KEY";
        const original = process.env[name];
        process.env[name] = "hidden-env-value";
        try {
          const check = yield* result({ project: { ".env": keyFile, "package.json": "{}" } });
          expect(check?.message).toContain(`CLERK_JWT_KEY, ${name}`);
          expect(JSON.stringify(check)).not.toContain("hidden-env-value");
        } finally {
          if (original === undefined) delete process.env[name];
          else process.env[name] = original;
        }
      }),
    );

    it.effect("finds the backend hoisted in a parent directory", () =>
      Effect.gen(function* () {
        expect(
          yield* result({
            project: { ".env": keyFile, "package.json": projectManifest },
            files: { [join("/", backendPath)]: manifest("3.36.0") },
          }),
        ).toMatchObject({ status: "pass", message: expect.stringContaining("3.36.0") });
      }),
    );

    it.effect.each([CWD, "/"])("prefers the npm copy nested under an SDK at %s", (base) =>
      Effect.gen(function* () {
        const sdk = join(base, "node_modules/@clerk/nextjs");
        expect(
          yield* result({
            project: {
              ".env": keyFile,
              "package.json": projectManifest,
              [backendPath]: manifest("3.36.0"),
            },
            files: {
              [join(sdk, "package.json")]: "{}",
              [join(sdk, backendPath)]: manifest("3.20.0"),
            },
          }),
        ).toMatchObject({ status: "warn", message: expect.stringContaining("3.20.0") });
      }),
    );

    it.effect("prefers the copy beside the SDK in a pnpm store", () =>
      Effect.gen(function* () {
        const store = join(CWD, "node_modules/.pnpm/@clerk+nextjs@6.0.0");
        const sdkPath = join("node_modules", "@clerk", "nextjs");
        expect(
          yield* result({
            project: {
              ".env": keyFile,
              "package.json": projectManifest,
              [backendPath]: manifest("3.36.0"),
            },
            files: {
              [join(store, sdkPath, "package.json")]: "{}",
              [join(store, backendPath)]: manifest("3.20.0"),
            },
            links: { [join(CWD, sdkPath)]: join(store, sdkPath) },
          }),
        ).toMatchObject({ status: "warn", message: expect.stringContaining("3.20.0") });
      }),
    );
  });

  describe("native Apple projects", () => {
    const names = (captured: CapturedOutput) => jsonResults(captured).map((r) => r.name);

    // `ios.test.ts` covers the Apple checks themselves; here the project
    // directory has no Xcode project, so they answer with that failure.
    const xcodeProject = (captured: CapturedOutput) =>
      jsonResults(captured).find((r) => r.name === "Xcode project");

    it.effect("an Xcode selection adds the Apple checks and skips the env file check", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        yield* runDoctor({ json: true, xcodeTarget: "MyApp" }, { xcode: true });

        expect(xcodeProject(captured)).toMatchObject({
          status: "fail",
          message: expect.stringContaining("could not be inspected"),
        });
        expect(names(captured)).not.toContain(CHECK_NAME.envVars);
        expect(names(captured)).not.toContain(CHECK_NAME.jwtKey);
      }),
    );

    it.effect("an Xcode project in the directory is detected without a selection", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        yield* runDoctor(
          { json: true },
          { xcode: true, files: { [`${CWD}/App.xcodeproj/project.pbxproj`]: "" } },
        );

        expect(xcodeProject(captured)).toBeDefined();
        expect(names(captured)).not.toContain(CHECK_NAME.envVars);
      }),
    );

    it.effect("without Xcode, an iOS project keeps the env file check init falls back to", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        yield* runDoctor({ json: true, xcodeTarget: "MyApp" });

        expect(names(captured)).toContain(CHECK_NAME.envVars);
        expect(xcodeProject(captured)).toMatchObject({
          status: "warn",
          message: "Checking an Xcode project needs Xcode on macOS.",
        });
      }),
    );

    it.effect("a native check that crashes is reported as the crashed Xcode check", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        // The Apple checks resolve the linked profile through git first.
        const { exit } = yield* runDoctor(
          { json: true, xcodeTarget: "MyApp" },
          {
            xcode: true,
            spawn: () => {
              throw new Error("git blew up");
            },
          },
        );

        expect(jsonResults(captured).at(-1)).toMatchObject({
          name: "Xcode project",
          message: "Xcode project check crashed: git blew up",
          crashed: true,
        });
        expect(reportedFailureOf(exit).code).toBe(ERROR_CODE.DOCTOR_CHECK_CRASHED);
      }),
    );

    it.effect("--app-id-prefix selects the Apple checks like the Xcode flags", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        yield* runDoctor({ json: true, appIdPrefix: "LEGACY1234" }, { xcode: true });

        expect(xcodeProject(captured)).toBeDefined();
        expect(names(captured)).not.toContain(CHECK_NAME.envVars);
      }),
    );

    it.effect("--app-id-prefix must be a 10-character App ID Prefix", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit } = yield* runDoctor(
          { xcodeTarget: "MyApp", appIdPrefix: "short", json: true },
          { xcode: true },
        );

        expect(reportedFailureOf(exit)).toStrictEqual({
          message: "--app-id-prefix must be the 10-character App ID Prefix from Apple Developer.",
          code: ERROR_CODE.USAGE_ERROR,
        });
      }),
    );

    it.effect("other projects keep the usual checks", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        yield* runDoctor({ json: true }, { xcode: true });

        expect(names(captured)).toContain(CHECK_NAME.envVars);
        expect(xcodeProject(captured)).toBeUndefined();
      }),
    );
  });

  describe("native Android projects", () => {
    const names = (captured: CapturedOutput) => jsonResults(captured).map((r) => r.name);

    // `android.test.ts` covers the Android checks themselves; here the project
    // directory has no Gradle project, so they answer with that failure.
    const androidProject = (captured: CapturedOutput) =>
      jsonResults(captured).find((r) => r.name === "Android project");

    it.effect("an Android selection adds the Android checks and skips the env file check", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        yield* runDoctor({ json: true, androidModule: "app", androidPackage: "com.example.app" });

        expect(androidProject(captured)).toMatchObject({ status: "fail" });
        expect(names(captured)).not.toContain(CHECK_NAME.envVars);
        expect(names(captured)).not.toContain(CHECK_NAME.jwtKey);
        expect(names(captured)).not.toContain("Xcode project");
      }),
    );

    it.effect("a detected Android project gets the same checks", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        yield* runDoctor(
          { json: true },
          { files: { [`${CWD}/app/src/main/AndroidManifest.xml`]: "<manifest />" } },
        );

        expect(androidProject(captured)).toBeDefined();
        expect(names(captured)).not.toContain(CHECK_NAME.envVars);
        expect(names(captured)).not.toContain(CHECK_NAME.jwtKey);
      }),
    );

    it.effect("other projects keep the usual checks", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        yield* runDoctor({ json: true });

        expect(names(captured)).toContain(CHECK_NAME.envVars);
        expect(androidProject(captured)).toBeUndefined();
      }),
    );
  });

  it.effect("an agent without --json gets the report with no escape codes", () =>
    Effect.gen(function* () {
      const { captured } = yield* captureLogAndUi;
      // A failing check (not linked) and a warning (no env file), both styled for a person.
      const { exit } = yield* runDoctor(
        {},
        { mode: "agent", files: { [CONFIG_PATH]: "{}" }, project: {} },
      );

      expect(reportedFailureOf(exit).code).toBe(ERROR_CODE.DOCTOR_FAILED);
      expect(captured.err).toContain("Not linked to a Clerk application");
      expect(captured.err).toContain("No .env.local or .env file found");
      expect(captured.err).not.toContain("\x1b");
    }),
  );

  describe("--fix", () => {
    it.effect("runs an accepted fix, then verifies with a fresh pass", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { exit, platform } = yield* runDoctor(
          { fix: true },
          { project: {}, confirms: [true] },
        );

        expect(platform.prompted).toEqual([
          'Fix "Environment variables"? (Pull env vars with clerk env pull)',
        ]);
        expect(platform.files[join(CWD, ".env.local")]).toContain("CLERK_PUBLISHABLE_KEY=pk_test");
        expect(captured.err).toContain("Environment variables fixed");
        expect(captured.err).toContain(
          ".env.local contains CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY",
        );
        expect(exit).toStrictEqual(Exit.succeed(undefined));
      }),
    );

    it.effect("a declined fix is not run", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { platform } = yield* runDoctor({ fix: true }, { project: {}, confirms: [false] });

        expect(platform.files[join(CWD, ".env.local")]).toBeUndefined();
        expect(captured.err).not.toContain("fixed");
      }),
    );

    it.effect("a failed fix is reported, and the verify pass decides the outcome", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { exit } = yield* runDoctor(
          { fix: true },
          {
            project: {},
            confirms: [true],
            respond: (request) =>
              request.url === `${APP_URL}?include_secret_keys=true`
                ? new Response("boom", { status: 500 })
                : plapi(request),
          },
        );

        expect(captured.err).toContain("Fix failed: boom");
        // The env file is still missing, but that only warns.
        expect(exit).toStrictEqual(Exit.succeed(undefined));
      }),
    );

    it.effect("fails when a check still fails after the fixes", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit } = yield* runDoctor(
          { fix: true },
          { files: { [CONFIG_PATH]: "{}" }, project: {}, confirms: [false, false] },
        );

        expect(reportedFailureOf(exit)).toStrictEqual({
          message: "Some checks still failing after auto-fix",
          code: ERROR_CODE.DOCTOR_FAILED,
        });
      }),
    );

    it.effect("offers each distinct fix once", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { platform } = yield* runDoctor(
          { fix: true },
          {
            env: { CLERK_PLATFORM_API_KEY: "" },
            files: { [CONFIG_PATH]: "" },
            project: {},
            confirms: [false, false, false],
          },
        );

        // Not logged in and the unparseable config file both offer login.
        expect(platform.prompted).toEqual([
          'Fix "Logged in"? (Log in with clerk auth login)',
          'Fix "Project linked"? (Link project with clerk link)',
          'Fix "Environment variables"? (Pull env vars with clerk env pull)',
        ]);
      }),
    );

    it.effect.each([
      ["agent mode", {}, "agent"],
      ["--json", { json: true }, "human"],
    ] as const)("is ignored in %s", ([, options, mode]) =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { platform } = yield* runDoctor({ fix: true, ...options }, { project: {}, mode });

        expect(platform.prompted).toEqual([]);
      }),
    );
  });
});
