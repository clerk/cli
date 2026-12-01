import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Cause, Exit } from "effect";
import { captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  fakePlatform,
  jsonResponse,
  type ProcessResult,
  type RecordedRequest,
  type SpawnedCommand,
  failureOf,
  notARepo,
} from "../../test/lib/platform.ts";
import { _resetMode } from "../../startup/mode.ts";
import { _setConfigDir, type Profile } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import { EXIT_CODE } from "../../startup/errors.ts";
import { setLogLevel } from "../../startup/log.ts";
import { envPullProgram } from "./pull.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const PLAPI_URL = "https://test-api.clerk.com";
const BAPI_URL = "https://test-bapi.clerk.com";

const mockApplication = {
  application_id: "app_1",
  instances: [
    {
      instance_id: "ins_dev",
      environment_type: "development",
      publishable_key: "pk_test_abc123",
      secret_key: "sk_test_xyz789",
    },
    {
      instance_id: "ins_prod",
      environment_type: "production",
      publishable_key: "pk_live_abc123",
      secret_key: "sk_live_xyz789",
    },
  ],
};

const devProfile: Profile = {
  workspaceId: "org_1",
  appId: "app_1",
  instances: { development: "ins_dev" },
};

const dependencies = (deps: Record<string, string>) => JSON.stringify({ dependencies: deps });

interface RunOptions {
  /** Linked profiles keyed by path, written to the config file. */
  readonly profiles?: Record<string, Profile>;
  /** Project files keyed by path relative to the project directory. */
  readonly project?: Record<string, string>;
  /** Files keyed by absolute path. */
  readonly files?: Record<string, string>;
  /** `package.json` contents; `null` leaves it out. Defaults to an Express app. */
  readonly packageJson?: string | null;
  readonly env?: Record<string, string>;
  /** Whether `CLERK_PLATFORM_API_KEY` is set. */
  readonly apiKey?: boolean;
  readonly respond?: (request: RecordedRequest) => Response | undefined;
  readonly spawn?: (command: SpawnedCommand) => ProcessResult | undefined;
  readonly mode?: "human" | "agent";
}

const respondWith = (application: unknown) => (request: RecordedRequest) =>
  request.method === "GET" && new URL(request.url).pathname === "/v1/platform/applications/app_1"
    ? jsonResponse(application)
    : undefined;

async function runPull(
  options: { app?: string; instance?: string; file?: string; cwd?: string; print?: boolean } = {},
  {
    profiles,
    project = {},
    files = {},
    packageJson = dependencies({ express: "4.0.0" }),
    env = {},
    apiKey = true,
    respond = respondWith(mockApplication),
    spawn = notARepo,
    mode = "human",
  }: RunOptions = {},
) {
  const cwd = options.cwd ?? CWD;
  const projectFiles = Object.fromEntries(
    Object.entries({
      ...(packageJson !== null && { "package.json": packageJson }),
      ...project,
    }).map(([path, contents]) => [`${cwd}/${path}`, contents]),
  );
  const platform = fakePlatform({
    env: {
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_BACKEND_API_URL: BAPI_URL,
      ...(apiKey && { CLERK_PLATFORM_API_KEY: "ak_test_key" }),
      ...env,
    },
    files: {
      ...(profiles && { [CONFIG_PATH]: JSON.stringify({ profiles }) }),
      ...projectFiles,
      ...files,
    },
    respond,
    spawn,
  });
  const exit = await runCommandEffect(envPullProgram({ ...options, cwd }), platform.layer, mode);
  return { exit, files: platform.files, requests: platform.requests };
}

/**
 * The error the global handler would receive for a failed run.
 */
const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit));

describe("env pull (Effect)", () => {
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
    setLogLevel("info");
    _resetMode();
  });

  test.each([false, true])("warns about a missing publishable key (print: %p)", async (print) => {
    const application = {
      ...mockApplication,
      instances: [{ ...mockApplication.instances[0]!, publishable_key: undefined }],
    };

    const { exit } = await runPull(
      { print },
      { profiles: { [CWD]: devProfile }, respond: respondWith(application) },
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(captured.err).toContain("Clerk returned no publishable key");
    expect(captured.out).not.toContain("PUBLISHABLE_KEY");
  });

  describe("context resolution", () => {
    test("errors when no profile is linked", async () => {
      const { exit } = await runPull();

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining("No Clerk project linked"),
        code: "not_linked",
      });
    });

    test("errors when CLERK_PLATFORM_API_KEY is missing and no session is stored", async () => {
      const { exit } = await runPull({}, { profiles: { [CWD]: devProfile }, apiKey: false });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining("Not authenticated"),
      });
    });

    test("uses --instance prod to target production", async () => {
      const { files } = await runPull(
        { instance: "prod" },
        {
          profiles: {
            [CWD]: { ...devProfile, instances: { development: "ins_dev", production: "ins_prod" } },
          },
        },
      );

      const content = files[`${CWD}/.env.local`];
      expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_live_abc123");
      expect(content).toContain("CLERK_SECRET_KEY=sk_live_xyz789");
    });

    test("errors when the linked profile has no production instance", async () => {
      const { exit } = await runPull({ instance: "prod" }, { profiles: { [CWD]: devProfile } });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: "No production instance configured. Run `clerk link` to set one up.",
        code: "instance_not_found",
      });
    });

    test("uses --app without a linked profile", async () => {
      const { files, requests } = await runPull({ app: "app_1" });

      const content = files[`${CWD}/.env.local`];
      expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      // Resolving the context fetches the app once, and pulling fetches it again.
      expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
        "GET /v1/platform/applications/app_1",
        "GET /v1/platform/applications/app_1",
      ]);
    });

    test("errors when --app has no instance matching --instance", async () => {
      const { exit } = await runPull({ app: "app_1", instance: "ins_missing" });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: "Instance ins_missing not found in application app_1.",
        code: "instance_not_found",
      });
    });

    test("resolves the profile linked to a parent directory", async () => {
      const { files } = await runPull(
        { cwd: `${CWD}/packages/web` },
        { profiles: { [CWD]: devProfile } },
      );

      expect(files[`${CWD}/packages/web/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    });

    test("resolves the profile linked to the normalized git remote", async () => {
      const { files } = await runPull(
        {},
        {
          profiles: { "github.com/acme/web": devProfile },
          spawn: ({ args }) =>
            args[0] === "rev-parse"
              ? { stdout: `${CWD}\n.git\n` }
              : { stdout: "git@github.com:Acme/web.git\n" },
        },
      );

      expect(files[`${CWD}/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    });

    test("resolves the profile linked to the git common directory", async () => {
      const { files } = await runPull(
        {},
        {
          profiles: { [`${CWD}/.git`]: devProfile },
          spawn: ({ args }) =>
            args[0] === "rev-parse" ? { stdout: `${CWD}\n.git\n` } : { exitCode: 2 },
        },
      );

      expect(files[`${CWD}/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    });

    test("writes into the cwd option's directory, not the process directory", async () => {
      const { files } = await runPull(
        { cwd: "/elsewhere" },
        { profiles: { "/elsewhere": devProfile } },
      );

      expect(files["/elsewhere/.env.local"]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      expect(files[`${process.cwd()}/.env.local`]).toBeUndefined();
    });
  });

  describe("env file selection", () => {
    const linked = { profiles: { [CWD]: devProfile } };

    test("creates .env.local with keys when no env file exists", async () => {
      const { files } = await runPull({}, linked);

      const content = files[`${CWD}/.env.local`];
      expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    });

    test("updates existing .env.local preserving other vars", async () => {
      const { files } = await runPull(
        {},
        { ...linked, project: { ".env.local": "DB_URL=postgres://localhost\nAPP_NAME=myapp\n" } },
      );

      const content = files[`${CWD}/.env.local`];
      expect(content).toContain("DB_URL=postgres://localhost");
      expect(content).toContain("APP_NAME=myapp");
      expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    });

    test("updates existing Clerk keys in-place", async () => {
      const { files } = await runPull(
        {},
        {
          ...linked,
          project: {
            ".env.local": "CLERK_PUBLISHABLE_KEY=old_pk\nOTHER=val\nCLERK_SECRET_KEY=old_sk\n",
          },
        },
      );

      expect(files[`${CWD}/.env.local`]).toBe(
        "CLERK_PUBLISHABLE_KEY=pk_test_abc123\nOTHER=val\nCLERK_SECRET_KEY=sk_test_xyz789\n",
      );
    });

    test("falls back to .env when .env.local does not exist and .env has Clerk keys", async () => {
      const { files } = await runPull(
        {},
        { ...linked, project: { ".env": "EXISTING=value\nCLERK_SECRET_KEY=old_sk\n" } },
      );

      const content = files[`${CWD}/.env`];
      expect(content).toContain("EXISTING=value");
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      expect(files[`${CWD}/.env.local`]).toBeUndefined();
    });

    test.each([
      ["NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", { next: "14.0.0" }],
      ["VITE_CLERK_PUBLISHABLE_KEY", { react: "19.0.0" }],
    ])("falls back to .env when it contains %s", async (keyName, deps) => {
      const { files } = await runPull(
        {},
        {
          ...linked,
          packageJson: dependencies(deps),
          project: { ".env": `${keyName}=old_pk\nCLERK_SECRET_KEY=old_sk\n` },
        },
      );

      expect(files[`${CWD}/.env`]).toContain(`${keyName}=pk_test_abc123`);
      expect(files[`${CWD}/.env.local`]).toBeUndefined();
    });

    test("creates preferred file when .env exists but has no Clerk keys", async () => {
      const { files } = await runPull({}, { ...linked, project: { ".env": "EXISTING=value\n" } });

      // Express prefers .env.local; .env has no Clerk keys, so keys go to the preferred file.
      expect(files[`${CWD}/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      expect(files[`${CWD}/.env`]).toBe("EXISTING=value\n");
    });

    test("writes to .env.development.local when it exists (highest priority)", async () => {
      const { files } = await runPull(
        {},
        {
          ...linked,
          project: { ".env.local": "OTHER=1\n", ".env.development.local": "DEV_LOCAL=1\n" },
        },
      );

      expect(files[`${CWD}/.env.development.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      expect(files[`${CWD}/.env.local`]).toBe("OTHER=1\n");
    });

    test("writes to .env.development.local even when preferred file does not exist", async () => {
      const { files } = await runPull(
        {},
        { ...linked, project: { ".env.development.local": "DEV_LOCAL=1\n" } },
      );

      expect(files[`${CWD}/.env.development.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      expect(files[`${CWD}/.env.local`]).toBeUndefined();
    });

    test("uses --file flag to target specific file", async () => {
      const { files } = await runPull({ file: ".env.development" }, linked);

      expect(files[`${CWD}/.env.development`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      expect(captured.err).toContain("Environment variables written to .env.development");
    });

    test.each([
      ["with", dependencies({ express: "4.0.0" })],
      ["without", null],
    ])(
      "writes --file to an absolute path outside cwd %s a package.json",
      async (_, packageJson) => {
        const { files } = await runPull(
          { file: "/outside/clerk-dev.env" },
          { ...linked, packageJson },
        );

        const content = files["/outside/clerk-dev.env"];
        expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
        expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
        expect(files[`${CWD}/.env.local`]).toBeUndefined();
        expect(captured.err).toContain("Environment variables written to /outside/clerk-dev.env");
      },
    );
  });

  describe("framework detection", () => {
    const linked = { profiles: { [CWD]: devProfile } };

    test("detects Next.js, uses NEXT_PUBLIC_* and writes .env.local", async () => {
      const { files } = await runPull({}, { ...linked, packageJson: dependencies({ next: "14" }) });

      expect(files[`${CWD}/.env.local`]).toContain(
        "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_abc123",
      );
      expect(files[`${CWD}/.env`]).toBeUndefined();
    });

    test("Next.js writes to existing .env.local if it already has Clerk keys", async () => {
      const { files } = await runPull(
        {},
        {
          ...linked,
          packageJson: dependencies({ next: "16.0.0" }),
          project: {
            ".env.local": "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=old_pk\nCLERK_SECRET_KEY=old_sk\n",
          },
        },
      );

      const content = files[`${CWD}/.env.local`];
      expect(content).toContain("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    });

    test("detects Nuxt, writes .env and uses NUXT_CLERK_SECRET_KEY", async () => {
      const { files } = await runPull({}, { ...linked, packageJson: dependencies({ nuxt: "4" }) });

      const content = files[`${CWD}/.env`];
      expect(content).toContain("NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
      expect(content).toContain("NUXT_CLERK_SECRET_KEY=sk_test_xyz789");
      expect(content).not.toMatch(/^CLERK_SECRET_KEY=/m);
      expect(files[`${CWD}/.env.local`]).toBeUndefined();
    });

    test("Vite React writes to .env.local", async () => {
      const { files } = await runPull(
        {},
        { ...linked, packageJson: dependencies({ react: "19" }) },
      );

      expect(files[`${CWD}/.env.local`]).toContain("VITE_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
      expect(files[`${CWD}/.env`]).toBeUndefined();
    });

    test("native framework (iOS) omits the secret key entirely", async () => {
      const { files } = await runPull(
        {},
        { ...linked, packageJson: null, project: { "MyApp.xcodeproj/project.pbxproj": "" } },
      );

      const content = files[`${CWD}/.env`];
      expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
      expect(content).not.toContain("CLERK_SECRET_KEY");
    });
  });

  describe("fetching keys", () => {
    const linked = { profiles: { [CWD]: devProfile } };

    test("shows the instance label in the spinner and the written file afterwards", async () => {
      await runPull({}, linked);

      expect(uiCapture.out).toContain("Pulling env vars from development instance");
      expect(captured.err).toContain("Environment variables written to .env.local");
    });

    test("errors when instance not found in API response", async () => {
      const { exit } = await runPull(
        {},
        { profiles: { [CWD]: { ...devProfile, instances: { development: "ins_unknown" } } } },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        message: "Instance ins_unknown not found in application response.",
        code: "instance_not_found",
      });
    });

    test("reports API errors with the fetch context", async () => {
      const { exit, files } = await runPull(
        {},
        { ...linked, respond: () => new Response("Unauthorized", { status: 401 }) },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        kind: "api",
        status: 401,
        context: "Failed to fetch API keys",
        message: expect.stringContaining("Unauthorized"),
      });
      expect(files[`${CWD}/.env.local`]).toBeUndefined();
    });

    test("sends include_secret_keys=true in API request", async () => {
      const { requests } = await runPull({}, linked);

      expect(requests.map((r) => r.url)).toEqual([
        `${PLAPI_URL}/v1/platform/applications/app_1?include_secret_keys=true`,
      ]);
    });

    test("omits CLERK_SECRET_KEY when API does not return it", async () => {
      const { files } = await runPull(
        {},
        {
          ...linked,
          respond: respondWith({
            application_id: "app_1",
            instances: [
              {
                instance_id: "ins_dev",
                environment_type: "development",
                publishable_key: "pk_test_abc123",
              },
            ],
          }),
        },
      );

      const content = files[`${CWD}/.env.local`];
      expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
      expect(content).not.toContain("CLERK_SECRET_KEY");
    });

    test("omits CLERK_PUBLISHABLE_KEY when API does not return it", async () => {
      const { files } = await runPull(
        {},
        {
          ...linked,
          respond: respondWith({
            application_id: "app_1",
            instances: [
              { instance_id: "ins_dev", environment_type: "development", secret_key: "sk_test_1" },
            ],
          }),
        },
      );

      const content = files[`${CWD}/.env.local`];
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_1");
      expect(content).not.toContain("CLERK_PUBLISHABLE_KEY");
    });

    test("writes the keys in agent mode without UI chrome", async () => {
      const { files } = await runPull({}, { ...linked, mode: "agent" });

      expect(files[`${CWD}/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      expect(uiCapture.out).toBe("");
      expect(captured.err).toContain("Environment variables written to .env.local");
    });
  });

  describe("--print", () => {
    const linkedProd = {
      profiles: {
        [CWD]: { ...devProfile, instances: { development: "ins_dev", production: "ins_prod" } },
      },
    };

    test("writes KEY=value lines to stdout and no env file", async () => {
      const { exit, files } = await runPull({ instance: "prod", print: true }, linkedProd);

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(captured.out.trim()).toBe(
        "CLERK_PUBLISHABLE_KEY=pk_live_abc123\nCLERK_SECRET_KEY=sk_live_xyz789",
      );
      expect(files[`${CWD}/.env.local`]).toBeUndefined();
    });

    test("includes the secret key for native frameworks", async () => {
      const { files } = await runPull(
        { print: true },
        {
          profiles: { [CWD]: devProfile },
          packageJson: null,
          project: { "MyApp.xcodeproj/project.pbxproj": "" },
        },
      );

      expect(captured.out).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
      expect(captured.out).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      expect(files[`${CWD}/.env`]).toBeUndefined();
    });

    // A host handed only the publishable key keeps whatever secret key it
    // already has, usually development's, and the pair no longer matches.
    test("fails and prints nothing when the API returns no secret key", async () => {
      const { exit } = await runPull(
        { instance: "prod", print: true },
        {
          ...linkedProd,
          respond: respondWith({
            application_id: "app_1",
            instances: [
              {
                instance_id: "ins_prod",
                environment_type: "production",
                publishable_key: "pk_live_abc123",
              },
            ],
          }),
        },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        code: "no_secret_key",
        exitCode: EXIT_CODE.GENERAL,
      });
      expect(captured.out).toBe("");
    });

    test("cannot be combined with --file", async () => {
      const { exit, requests } = await runPull(
        { file: ".env", print: true },
        { profiles: { [CWD]: devProfile } },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        message: "--print and --file cannot be combined.",
        exitCode: EXIT_CODE.USAGE,
      });
      expect(requests).toEqual([]);
      expect(uiCapture.out).toBe("");
    });
  });

  describe("--verbose", () => {
    test("logs the git lookup once per run", async () => {
      setLogLevel("debug");

      await runPull(
        {},
        {
          profiles: { [CWD]: devProfile },
          spawn: ({ args }) =>
            args[0] === "rev-parse" ? { stdout: `${CWD}\n.git\n` } : { exitCode: 2 },
        },
      );

      const gitLines = captured.stderr.filter((line) => line.includes("git: "));
      expect(gitLines).toHaveLength(1);
      expect(gitLines[0]).toContain(`git: toplevel=${CWD}, commonDir=${CWD}/.git, remote=<none>`);
    });

    test("logs a directory that isn't a git repository", async () => {
      setLogLevel("debug");

      await runPull({}, { profiles: { [CWD]: devProfile } });

      expect(captured.err).toContain("git: not a git repository (git rev-parse failed)");
    });

    test("logs the detected framework", async () => {
      setLogLevel("debug");

      await runPull({}, { profiles: { [CWD]: devProfile } });

      expect(captured.err).toContain('framework: detected "Express" via dependency "express"');
    });
  });

  describe("keyless", () => {
    // Encodes `<host>.clerk.accounts.dev$` the way a real publishable key
    // would, so the pairing check sees the same shape it would in production.
    const encodeFapiHost = (host: string) =>
      `pk_test_${Buffer.from(`${host}.clerk.accounts.dev$`).toString("base64").replace(/=+$/, "")}`;
    const MATCHING_PK = encodeFapiHost("match");
    const MISMATCHED_PK = encodeFapiHost("other");

    const domains = (frontendApiUrl: string) => (request: RecordedRequest) =>
      request.url === `${BAPI_URL}/v1/domains`
        ? jsonResponse({ data: [{ frontend_api_url: frontendApiUrl }] })
        : undefined;

    // No linked profile and no --app is what routes env pull to the keyless
    // path; CLERK_PLATFORM_API_KEY would only matter for the account path.
    const keyless = (overrides: RunOptions = {}): RunOptions => ({
      apiKey: false,
      ...overrides,
      env: { CLERK_SECRET_KEY: "sk_test_keyless", ...overrides.env },
    });

    test("writes a matching pair", async () => {
      const { files, requests } = await runPull(
        {},
        keyless({
          env: { CLERK_PUBLISHABLE_KEY: MATCHING_PK },
          respond: domains("https://match.clerk.accounts.dev"),
        }),
      );

      const content = files[`${CWD}/.env.local`];
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_keyless");
      expect(content).toContain(`CLERK_PUBLISHABLE_KEY=${MATCHING_PK}`);
      expect(requests[0]?.headers.authorization).toBe("Bearer sk_test_keyless");
      expect(Bun.stripANSI(captured.err)).toContain(
        "Accountless application keys from `CLERK_SECRET_KEY env var` written to .env.local",
      );
    });

    test("--print prints the local pair and writes nothing", async () => {
      const { files } = await runPull(
        { print: true },
        keyless({
          env: { CLERK_PUBLISHABLE_KEY: MATCHING_PK },
          respond: domains("https://match.clerk.accounts.dev"),
        }),
      );

      expect(captured.out).toContain("CLERK_SECRET_KEY=sk_test_keyless");
      expect(captured.out).toContain(`CLERK_PUBLISHABLE_KEY=${MATCHING_PK}`);
      expect(files[`${CWD}/.env.local`]).toBeUndefined();
    });

    test("refuses to write a publishable key that addresses a different application", async () => {
      const { exit, files } = await runPull(
        {},
        keyless({
          env: { CLERK_PUBLISHABLE_KEY: MISMATCHED_PK },
          respond: domains("https://match.clerk.accounts.dev"),
        }),
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringMatching(/doesn't belong to the application/),
        code: "key_pair_mismatch",
      });
      // A partial or wrong pair on disk is worse than refusing.
      expect(files[`${CWD}/.env.local`]).toBeUndefined();
    });

    test("reports a failed pairing check with its context", async () => {
      const { exit } = await runPull(
        {},
        keyless({
          env: { CLERK_PUBLISHABLE_KEY: MATCHING_PK },
          respond: () => new Response("nope", { status: 401 }),
        }),
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        kind: "api",
        status: 401,
        context: "Failed to verify the accountless secret key from `CLERK_SECRET_KEY env var`",
      });
    });

    test("a /v1/domains body it can't read fails reading it, and writes nothing", async () => {
      const { exit, files } = await runPull(
        {},
        keyless({
          env: { CLERK_PUBLISHABLE_KEY: MATCHING_PK },
          respond: (request) =>
            request.url === `${BAPI_URL}/v1/domains` ? jsonResponse(null) : undefined,
        }),
      );

      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(TypeError);
      expect(files[`${CWD}/.env.local`]).toBeUndefined();
    });

    test("writes the secret key alone, with a warning, when no publishable key is found locally", async () => {
      const { files, requests } = await runPull({}, keyless());

      const content = files[`${CWD}/.env.local`];
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_keyless");
      expect(content).not.toContain("CLERK_PUBLISHABLE_KEY");
      expect(requests).toEqual([]);
      expect(captured.err).toContain("No publishable key found locally");
    });

    test("reads the keys from the project's env files", async () => {
      const { files } = await runPull(
        {},
        {
          apiKey: false,
          project: {
            ".env": `CLERK_SECRET_KEY=sk_test_fromfile\nCLERK_PUBLISHABLE_KEY=${MATCHING_PK}\n`,
          },
          respond: domains("https://match.clerk.accounts.dev"),
        },
      );

      expect(files[`${CWD}/.env`]).toContain("CLERK_SECRET_KEY=sk_test_fromfile");
      expect(Bun.stripANSI(captured.err)).toContain(
        "Accountless application keys from `.env` written to .env",
      );
    });

    test("falls back to the keys an SDK created for itself", async () => {
      const { files } = await runPull(
        {},
        {
          apiKey: false,
          project: {
            ".clerk/.tmp/keyless.json": JSON.stringify({
              secretKey: "sk_test_sdk",
              publishableKey: MATCHING_PK,
            }),
          },
          respond: domains("https://match.clerk.accounts.dev"),
        },
      );

      const content = files[`${CWD}/.env.local`];
      expect(content).toContain("CLERK_SECRET_KEY=sk_test_sdk");
      expect(content).toContain(`CLERK_PUBLISHABLE_KEY=${MATCHING_PK}`);
    });

    test("rejects a secret key without the sk_ prefix", async () => {
      const { exit } = await runPull({}, keyless({ env: { CLERK_SECRET_KEY: "pk_test_nope" } }));

      expect(reportedFailureOf(exit)).toMatchObject({
        message:
          "Expected a secret key starting with `sk_` in CLERK_SECRET_KEY env var, found something else.",
        code: "invalid_key_format",
      });
    });

    test("rejects --instance as a usage error", async () => {
      const { exit } = await runPull({ instance: "prod" }, keyless());

      const error = reportedFailureOf(exit);
      expect(error).toMatchObject({ kind: "cli" });
      expect(error).toMatchObject({
        message: expect.stringContaining("--instance is not supported"),
        code: "usage_error",
        exitCode: EXIT_CODE.USAGE,
      });
    });

    test("does not apply when the directory is linked", async () => {
      const { files } = await runPull(
        {},
        keyless({ profiles: { [CWD]: devProfile }, apiKey: true }),
      );

      expect(files[`${CWD}/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    });

    test("does not apply when --app is passed", async () => {
      const { files } = await runPull({ app: "app_1" }, keyless({ apiKey: true }));

      expect(files[`${CWD}/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
    });
  });
});
