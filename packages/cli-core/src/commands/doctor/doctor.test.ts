import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Exit } from "effect";
import { _setConfigDir, type Profile } from "../../startup/config.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import { _resetMode } from "../../startup/mode.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { captureUi, frameClose, useCaptureLog } from "../../test/lib/stubs.ts";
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
async function runDoctor(options: DoctorOptions = {}, setup: Setup = {}) {
  const { project = { ".env.local": ENV_FILE }, mode = "human", files, env, ...rest } = setup;
  const platform = fakePlatform({
    env: {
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
  const exit = await runCommandEffect(
    doctorProgram({ ...options, cwd: CWD }),
    platform.layer,
    mode,
  );
  return { exit, platform };
}

const reportedFailureOf = (exit: Exit.Exit<unknown, unknown>) => {
  const error = toFailure(failureOf(exit));
  return { message: error.message, code: error.kind === "cli" ? error.code : undefined };
};

describe("doctor", () => {
  const captured = useCaptureLog();
  let uiCapture: ReturnType<typeof captureUi>;

  beforeEach(() => {
    _setConfigDir(CONFIG_DIR);
    uiCapture = captureUi();
    uiCapture.install();
  });

  afterEach(() => {
    uiCapture.teardown();
    _setConfigDir(undefined);
    _resetMode();
  });

  const jsonResults = () => JSON.parse(captured.out) as CheckResult[];

  test("a run with no failing check succeeds and closes the frame as passing", async () => {
    const { exit } = await runDoctor();

    expect(exit).toStrictEqual(Exit.succeed(undefined));
    expect(uiCapture.out).toContain("Running diagnostics");
    expect(frameClose(uiCapture.out)).toBe("All checks passing");
    expect(captured.err).toContain("Linked via directory");
  });

  test("a check that found a problem fails with doctor_failed", async () => {
    const { exit } = await runDoctor({}, { files: { [CONFIG_PATH]: "{}" }, project: {} });

    expect(reportedFailureOf(exit)).toStrictEqual({
      message: "Doctor found issues with your Clerk integration",
      code: ERROR_CODE.DOCTOR_FAILED,
    });
    expect(captured.err).toContain("Not linked to a Clerk application");
    // The frame is left open for the error that lists the failing checks.
    expect(uiCapture.out).toContain("Running diagnostics");
    expect(frameClose(uiCapture.out)).toBeUndefined();
  });

  test("a crashed check is named on screen and fails with doctor_check_crashed", async () => {
    const { exit } = await runDoctor({}, { unreadable: [CONFIG_PATH] });

    const failure = reportedFailureOf(exit);
    expect(failure.code).toBe(ERROR_CODE.DOCTOR_CHECK_CRASHED);
    // The message must not send the reader to their project for a CLI bug.
    expect(failure.message).toContain("bug in the Clerk CLI");
    expect(captured.err).toContain(`${CHECK_NAME.configFile} check crashed:`);
  });

  test("other checks still answer when one crashes", async () => {
    await runDoctor({ json: true }, { unreadable: [CONFIG_PATH] });

    const results = jsonResults();
    expect(results.find((r) => r.name === CHECK_NAME.configFile)).toMatchObject({
      status: "fail",
      crashed: true,
    });
    expect(results.find((r) => r.name === CHECK_NAME.shellCompletion)?.crashed).toBeUndefined();
  });

  test("an agent gets the host execution check first; a human does not get it", async () => {
    await runDoctor({ json: true }, { mode: "agent" });
    const agentNames = jsonResults().map((r) => r.name);
    captured.clear();
    await runDoctor({ json: true });
    const humanNames = jsonResults().map((r) => r.name);

    expect(agentNames[0]).toBe(CHECK_NAME.hostExecution);
    expect(agentNames).toHaveLength(Object.keys(CHECK_NAME).length);
    expect(humanNames).toEqual(agentNames.slice(1));
  });

  test("--json prints every result with fix labels, and no frame", async () => {
    await runDoctor({ json: true }, { project: {} });

    const envVars = jsonResults().find((r) => r.name === CHECK_NAME.envVars);
    expect(envVars).toMatchObject({ status: "warn", fix: "Pull env vars with clerk env pull" });
    expect(uiCapture.out).not.toContain("All checks passing");
  });

  test("--spotlight leaves passing results out", async () => {
    await runDoctor({ json: true, spotlight: true });

    const results = jsonResults();
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.status !== "pass")).toBe(true);
  });

  test("--verbose shows each result's detail", async () => {
    await runDoctor({ verbose: true });

    expect(captured.err).toContain("Dev instance: ins_dev");
  });

  describe("pinned JWT keys", () => {
    const keyFile = "CLERK_JWT_KEY=not-for-output";
    const projectManifest = JSON.stringify({
      dependencies: { next: "15.0.0", "@clerk/nextjs": "6.0.0" },
    });
    const backendPath = "node_modules/@clerk/backend/package.json";
    const manifest = (version: string) => JSON.stringify({ version });

    async function result(setup: Setup) {
      await runDoctor({ json: true }, setup);
      return jsonResults().find((check) => check.name === CHECK_NAME.jwtKey);
    }

    test.each([
      { version: "1.99.0", status: "warn", upgrade: "Clerk SDK built on" },
      { version: "2.34.0", status: "warn", upgrade: "2.35.0+" },
      { version: "2.35.0", status: "pass", upgrade: undefined },
      { version: "3.35.0", status: "warn", upgrade: "3.36.0+" },
      { version: "3.36.0", status: "pass", upgrade: undefined },
      { version: "4.0.0", status: "pass", upgrade: undefined },
    ])("reports $status for backend $version", async ({ version, status, upgrade }) => {
      const check = await result({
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
    });

    test("skips when there are no nonempty JWT keys", async () => {
      expect(await result({ project: { ".env": "CLERK_JWT_KEY=" } })).toMatchObject({
        status: "pass",
        message: expect.stringContaining("no pinned JWT key"),
      });
    });

    test("skips non-JavaScript projects", async () => {
      expect(await result({ project: { ".env": keyFile } })).toMatchObject({
        status: "pass",
        message: expect.stringContaining("no package.json"),
      });
    });

    test("reports unknown version for a JavaScript project without the SDK installed", async () => {
      expect(await result({ project: { ".env": keyFile, "package.json": "{}" } })).toMatchObject({
        status: "warn",
        message: expect.stringContaining("version could not be determined"),
      });
    });

    test("includes prefixed process-env keys but not their values", async () => {
      const name = "NUXT_PUBLIC_CLERK_JWT_KEY";
      const original = process.env[name];
      process.env[name] = "hidden-env-value";
      try {
        const check = await result({ project: { ".env": keyFile, "package.json": "{}" } });
        expect(check?.message).toContain(`CLERK_JWT_KEY, ${name}`);
        expect(JSON.stringify(check)).not.toContain("hidden-env-value");
      } finally {
        if (original === undefined) delete process.env[name];
        else process.env[name] = original;
      }
    });

    test("finds the backend hoisted in a parent directory", async () => {
      expect(
        await result({
          project: { ".env": keyFile, "package.json": projectManifest },
          files: { [join("/", backendPath)]: manifest("3.36.0") },
        }),
      ).toMatchObject({ status: "pass", message: expect.stringContaining("3.36.0") });
    });

    test.each([CWD, "/"])("prefers the npm copy nested under an SDK at %s", async (base) => {
      const sdk = join(base, "node_modules/@clerk/nextjs");
      expect(
        await result({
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
    });

    test("prefers the copy beside the SDK in a pnpm store", async () => {
      const store = join(CWD, "node_modules/.pnpm/@clerk+nextjs@6.0.0");
      const sdkPath = join("node_modules", "@clerk", "nextjs");
      expect(
        await result({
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
    });
  });

  describe("native Apple projects", () => {
    const names = () => jsonResults().map((r) => r.name);

    // `ios.test.ts` covers the Apple checks themselves; here the project
    // directory has no Xcode project, so they answer with that failure.
    const xcodeProject = () => jsonResults().find((r) => r.name === "Xcode project");

    test("an Xcode selection adds the Apple checks and skips the env file check", async () => {
      await runDoctor({ json: true, xcodeTarget: "MyApp" }, { xcode: true });

      expect(xcodeProject()).toMatchObject({
        status: "fail",
        message: expect.stringContaining("could not be inspected"),
      });
      expect(names()).not.toContain(CHECK_NAME.envVars);
      expect(names()).not.toContain(CHECK_NAME.jwtKey);
    });

    test("an Xcode project in the directory is detected without a selection", async () => {
      await runDoctor(
        { json: true },
        { xcode: true, files: { [`${CWD}/App.xcodeproj/project.pbxproj`]: "" } },
      );

      expect(xcodeProject()).toBeDefined();
      expect(names()).not.toContain(CHECK_NAME.envVars);
    });

    test("without Xcode, an iOS project keeps the env file check init falls back to", async () => {
      await runDoctor({ json: true, xcodeTarget: "MyApp" });

      expect(names()).toContain(CHECK_NAME.envVars);
      expect(xcodeProject()).toMatchObject({
        status: "warn",
        message: "Checking an Xcode project needs Xcode on macOS.",
      });
    });

    test("a native check that crashes is reported as the crashed Xcode check", async () => {
      // The Apple checks resolve the linked profile through git first.
      const { exit } = await runDoctor(
        { json: true, xcodeTarget: "MyApp" },
        {
          xcode: true,
          spawn: () => {
            throw new Error("git blew up");
          },
        },
      );

      expect(jsonResults().at(-1)).toMatchObject({
        name: "Xcode project",
        message: "Xcode project check crashed: git blew up",
        crashed: true,
      });
      expect(reportedFailureOf(exit).code).toBe(ERROR_CODE.DOCTOR_CHECK_CRASHED);
    });

    test("--app-id-prefix selects the Apple checks like the Xcode flags", async () => {
      await runDoctor({ json: true, appIdPrefix: "LEGACY1234" }, { xcode: true });

      expect(xcodeProject()).toBeDefined();
      expect(names()).not.toContain(CHECK_NAME.envVars);
    });

    test("--app-id-prefix must be a 10-character App ID Prefix", async () => {
      const { exit } = await runDoctor(
        { xcodeTarget: "MyApp", appIdPrefix: "short", json: true },
        { xcode: true },
      );

      expect(reportedFailureOf(exit)).toStrictEqual({
        message: "--app-id-prefix must be the 10-character App ID Prefix from Apple Developer.",
        code: ERROR_CODE.USAGE_ERROR,
      });
    });

    test("other projects keep the usual checks", async () => {
      await runDoctor({ json: true }, { xcode: true });

      expect(names()).toContain(CHECK_NAME.envVars);
      expect(xcodeProject()).toBeUndefined();
    });
  });

  describe("native Android projects", () => {
    const names = () => jsonResults().map((r) => r.name);

    // `android.test.ts` covers the Android checks themselves; here the project
    // directory has no Gradle project, so they answer with that failure.
    const androidProject = () => jsonResults().find((r) => r.name === "Android project");

    test("an Android selection adds the Android checks and skips the env file check", async () => {
      await runDoctor({ json: true, androidModule: "app", androidPackage: "com.example.app" });

      expect(androidProject()).toMatchObject({ status: "fail" });
      expect(names()).not.toContain(CHECK_NAME.envVars);
      expect(names()).not.toContain(CHECK_NAME.jwtKey);
      expect(names()).not.toContain("Xcode project");
    });

    test("a detected Android project gets the same checks", async () => {
      await runDoctor(
        { json: true },
        { files: { [`${CWD}/app/src/main/AndroidManifest.xml`]: "<manifest />" } },
      );

      expect(androidProject()).toBeDefined();
      expect(names()).not.toContain(CHECK_NAME.envVars);
      expect(names()).not.toContain(CHECK_NAME.jwtKey);
    });

    test("other projects keep the usual checks", async () => {
      await runDoctor({ json: true });

      expect(names()).toContain(CHECK_NAME.envVars);
      expect(androidProject()).toBeUndefined();
    });
  });

  test("an agent without --json gets the report with no escape codes", async () => {
    // A failing check (not linked) and a warning (no env file), both styled for a person.
    const { exit } = await runDoctor(
      {},
      { mode: "agent", files: { [CONFIG_PATH]: "{}" }, project: {} },
    );

    expect(reportedFailureOf(exit).code).toBe(ERROR_CODE.DOCTOR_FAILED);
    expect(captured.err).toContain("Not linked to a Clerk application");
    expect(captured.err).toContain("No .env.local or .env file found");
    expect(captured.err).not.toContain("\x1b");
  });

  describe("--fix", () => {
    test("runs an accepted fix, then verifies with a fresh pass", async () => {
      const { exit, platform } = await runDoctor({ fix: true }, { project: {}, confirms: [true] });

      expect(platform.prompted).toEqual([
        'Fix "Environment variables"? (Pull env vars with clerk env pull)',
      ]);
      expect(platform.files[join(CWD, ".env.local")]).toContain("CLERK_PUBLISHABLE_KEY=pk_test");
      expect(captured.err).toContain("Environment variables fixed");
      expect(captured.err).toContain(
        ".env.local contains CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY",
      );
      expect(exit).toStrictEqual(Exit.succeed(undefined));
    });

    test("a declined fix is not run", async () => {
      const { platform } = await runDoctor({ fix: true }, { project: {}, confirms: [false] });

      expect(platform.files[join(CWD, ".env.local")]).toBeUndefined();
      expect(captured.err).not.toContain("fixed");
    });

    test("a failed fix is reported, and the verify pass decides the outcome", async () => {
      const { exit } = await runDoctor(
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
    });

    test("fails when a check still fails after the fixes", async () => {
      const { exit } = await runDoctor(
        { fix: true },
        { files: { [CONFIG_PATH]: "{}" }, project: {}, confirms: [false, false] },
      );

      expect(reportedFailureOf(exit)).toStrictEqual({
        message: "Some checks still failing after auto-fix",
        code: ERROR_CODE.DOCTOR_FAILED,
      });
    });

    test("offers each distinct fix once", async () => {
      const { platform } = await runDoctor(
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
    });

    test.each([
      ["agent mode", {}, "agent"],
      ["--json", { json: true }, "human"],
    ] as const)("is ignored in %s", async (_label, options, mode) => {
      const { platform } = await runDoctor({ fix: true, ...options }, { project: {}, mode });

      expect(platform.prompted).toEqual([]);
    });
  });
});
