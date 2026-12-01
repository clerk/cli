import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit } from "effect";
import { captureLog, captureUi, runCommand, withLogLevel } from "../../test/lib/effect.ts";
import {
  fakePlatform,
  jsonResponse,
  type ProcessResult,
  type RecordedRequest,
  type SpawnedCommand,
  failureOf,
  notARepo,
} from "../../test/lib/platform.ts";
import type { Profile } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import { EXIT_CODE } from "../../startup/errors.ts";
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

const runPull = Effect.fn("runPull")(function* (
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
      CLERK_CONFIG_DIR: CONFIG_DIR,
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
  const exit = yield* runCommand(envPullProgram({ ...options, cwd }), platform.layer, mode);
  return { exit, files: platform.files, requests: platform.requests };
});

/** The `log.*` and `ui.*` output of a test, kept off the terminal. */
const output = Effect.gen(function* () {
  const ui = yield* captureUi;
  const log = yield* captureLog;
  return { log, ui };
});

/**
 * The error the global handler would receive for a failed run.
 */
const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit));

describe("env pull (Effect)", () => {
  it.effect.each([false, true])("warns about a missing publishable key (print: %s)", (print) =>
    Effect.gen(function* () {
      const { log } = yield* output;
      const application = {
        ...mockApplication,
        instances: [{ ...mockApplication.instances[0]!, publishable_key: undefined }],
      };

      const { exit } = yield* runPull(
        { print },
        { profiles: { [CWD]: devProfile }, respond: respondWith(application) },
      );

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(log.err).toContain("Clerk returned no publishable key");
      expect(log.out).not.toContain("PUBLISHABLE_KEY");
    }),
  );

  describe("context resolution", () => {
    it.effect("errors when no profile is linked", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runPull();

        expect(reportedFailureOf(exit)).toMatchObject({
          message: expect.stringContaining("No Clerk project linked"),
          code: "not_linked",
        });
      }),
    );

    it.effect("errors when CLERK_PLATFORM_API_KEY is missing and no session is stored", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runPull({}, { profiles: { [CWD]: devProfile }, apiKey: false });

        expect(reportedFailureOf(exit)).toMatchObject({
          message: expect.stringContaining("Not authenticated"),
        });
      }),
    );

    it.effect("uses --instance prod to target production", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          { instance: "prod" },
          {
            profiles: {
              [CWD]: {
                ...devProfile,
                instances: { development: "ins_dev", production: "ins_prod" },
              },
            },
          },
        );

        const content = files[`${CWD}/.env.local`];
        expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_live_abc123");
        expect(content).toContain("CLERK_SECRET_KEY=sk_live_xyz789");
      }),
    );

    it.effect("errors when the linked profile has no production instance", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runPull({ instance: "prod" }, { profiles: { [CWD]: devProfile } });

        expect(reportedFailureOf(exit)).toMatchObject({
          message: "No production instance configured. Run `clerk link` to set one up.",
          code: "instance_not_found",
        });
      }),
    );

    it.effect("uses --app without a linked profile", () =>
      Effect.gen(function* () {
        yield* output;
        const { files, requests } = yield* runPull({ app: "app_1" });

        const content = files[`${CWD}/.env.local`];
        expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
        expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
        // Resolving the context fetches the app once, and pulling fetches it again.
        expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
          "GET /v1/platform/applications/app_1",
          "GET /v1/platform/applications/app_1",
        ]);
      }),
    );

    it.effect("errors when --app has no instance matching --instance", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runPull({ app: "app_1", instance: "ins_missing" });

        expect(reportedFailureOf(exit)).toMatchObject({
          message: "Instance ins_missing not found in application app_1.",
          code: "instance_not_found",
        });
      }),
    );

    it.effect("resolves the profile linked to a parent directory", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          { cwd: `${CWD}/packages/web` },
          { profiles: { [CWD]: devProfile } },
        );

        expect(files[`${CWD}/packages/web/.env.local`]).toContain(
          "CLERK_SECRET_KEY=sk_test_xyz789",
        );
      }),
    );

    it.effect("resolves the profile linked to the normalized git remote", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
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
      }),
    );

    it.effect("resolves the profile linked to the git common directory", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          {
            profiles: { [`${CWD}/.git`]: devProfile },
            spawn: ({ args }) =>
              args[0] === "rev-parse" ? { stdout: `${CWD}\n.git\n` } : { exitCode: 2 },
          },
        );

        expect(files[`${CWD}/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      }),
    );

    it.effect("writes into the cwd option's directory, not the process directory", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          { cwd: "/elsewhere" },
          { profiles: { "/elsewhere": devProfile } },
        );

        expect(files["/elsewhere/.env.local"]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
        expect(files[`${process.cwd()}/.env.local`]).toBeUndefined();
      }),
    );
  });

  describe("env file selection", () => {
    const linked = { profiles: { [CWD]: devProfile } };

    it.effect("creates .env.local with keys when no env file exists", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull({}, linked);

        const content = files[`${CWD}/.env.local`];
        expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
        expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      }),
    );

    it.effect("updates existing .env.local preserving other vars", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          { ...linked, project: { ".env.local": "DB_URL=postgres://localhost\nAPP_NAME=myapp\n" } },
        );

        const content = files[`${CWD}/.env.local`];
        expect(content).toContain("DB_URL=postgres://localhost");
        expect(content).toContain("APP_NAME=myapp");
        expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
        expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      }),
    );

    it.effect("updates existing Clerk keys in-place", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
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
      }),
    );

    it.effect("falls back to .env when .env.local does not exist and .env has Clerk keys", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          { ...linked, project: { ".env": "EXISTING=value\nCLERK_SECRET_KEY=old_sk\n" } },
        );

        const content = files[`${CWD}/.env`];
        expect(content).toContain("EXISTING=value");
        expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
        expect(files[`${CWD}/.env.local`]).toBeUndefined();
      }),
    );

    it.effect.each([
      ["NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", { next: "14.0.0" }],
      ["VITE_CLERK_PUBLISHABLE_KEY", { react: "19.0.0" }],
    ] as const)("falls back to .env when it contains %s", ([keyName, deps]) =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          {
            ...linked,
            packageJson: dependencies(deps),
            project: { ".env": `${keyName}=old_pk\nCLERK_SECRET_KEY=old_sk\n` },
          },
        );

        expect(files[`${CWD}/.env`]).toContain(`${keyName}=pk_test_abc123`);
        expect(files[`${CWD}/.env.local`]).toBeUndefined();
      }),
    );

    it.effect("creates preferred file when .env exists but has no Clerk keys", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          { ...linked, project: { ".env": "EXISTING=value\n" } },
        );

        // Express prefers .env.local; .env has no Clerk keys, so keys go to the preferred file.
        expect(files[`${CWD}/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
        expect(files[`${CWD}/.env`]).toBe("EXISTING=value\n");
      }),
    );

    it.effect("writes to .env.development.local when it exists (highest priority)", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          {
            ...linked,
            project: { ".env.local": "OTHER=1\n", ".env.development.local": "DEV_LOCAL=1\n" },
          },
        );

        expect(files[`${CWD}/.env.development.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
        expect(files[`${CWD}/.env.local`]).toBe("OTHER=1\n");
      }),
    );

    it.effect("writes to .env.development.local even when preferred file does not exist", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          { ...linked, project: { ".env.development.local": "DEV_LOCAL=1\n" } },
        );

        expect(files[`${CWD}/.env.development.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
        expect(files[`${CWD}/.env.local`]).toBeUndefined();
      }),
    );

    it.effect("uses --file flag to target specific file", () =>
      Effect.gen(function* () {
        const { log: captured } = yield* output;
        const { files } = yield* runPull({ file: ".env.development" }, linked);

        expect(files[`${CWD}/.env.development`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
        expect(captured.err).toContain("Environment variables written to .env.development");
      }),
    );

    it.effect.each([
      ["with", dependencies({ express: "4.0.0" })],
      ["without", null],
    ] as const)(
      "writes --file to an absolute path outside cwd %s a package.json",
      ([, packageJson]) =>
        Effect.gen(function* () {
          const { log: captured } = yield* output;
          const { files } = yield* runPull(
            { file: "/outside/clerk-dev.env" },
            { ...linked, packageJson },
          );

          const content = files["/outside/clerk-dev.env"];
          expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
          expect(content).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
          expect(files[`${CWD}/.env.local`]).toBeUndefined();
          expect(captured.err).toContain("Environment variables written to /outside/clerk-dev.env");
        }),
    );
  });

  describe("framework detection", () => {
    const linked = { profiles: { [CWD]: devProfile } };

    it.effect("detects Next.js, uses NEXT_PUBLIC_* and writes .env.local", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          { ...linked, packageJson: dependencies({ next: "14" }) },
        );

        expect(files[`${CWD}/.env.local`]).toContain(
          "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_abc123",
        );
        expect(files[`${CWD}/.env`]).toBeUndefined();
      }),
    );

    it.effect("Next.js writes to existing .env.local if it already has Clerk keys", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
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
      }),
    );

    it.effect("detects Nuxt, writes .env and uses NUXT_CLERK_SECRET_KEY", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          { ...linked, packageJson: dependencies({ nuxt: "4" }) },
        );

        const content = files[`${CWD}/.env`];
        expect(content).toContain("NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
        expect(content).toContain("NUXT_CLERK_SECRET_KEY=sk_test_xyz789");
        expect(content).not.toMatch(/^CLERK_SECRET_KEY=/m);
        expect(files[`${CWD}/.env.local`]).toBeUndefined();
      }),
    );

    it.effect("Vite React writes to .env.local", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          { ...linked, packageJson: dependencies({ react: "19" }) },
        );

        expect(files[`${CWD}/.env.local`]).toContain("VITE_CLERK_PUBLISHABLE_KEY=pk_test_abc123");
        expect(files[`${CWD}/.env`]).toBeUndefined();
      }),
    );

    it.effect("native framework (iOS) omits the secret key entirely", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          { ...linked, packageJson: null, project: { "MyApp.xcodeproj/project.pbxproj": "" } },
        );

        const content = files[`${CWD}/.env`];
        expect(content).toContain("CLERK_PUBLISHABLE_KEY=pk_test_abc123");
        expect(content).not.toContain("CLERK_SECRET_KEY");
      }),
    );
  });

  describe("fetching keys", () => {
    const linked = { profiles: { [CWD]: devProfile } };

    it.effect("shows the instance label in the spinner and the written file afterwards", () =>
      Effect.gen(function* () {
        const { log: captured, ui: uiCapture } = yield* output;
        yield* runPull({}, linked);

        expect(uiCapture.out).toContain("Pulling env vars from development instance");
        expect(captured.err).toContain("Environment variables written to .env.local");
      }),
    );

    it.effect("errors when instance not found in API response", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runPull(
          {},
          { profiles: { [CWD]: { ...devProfile, instances: { development: "ins_unknown" } } } },
        );

        expect(reportedFailureOf(exit)).toMatchObject({
          message: "Instance ins_unknown not found in application response.",
          code: "instance_not_found",
        });
      }),
    );

    it.effect("reports API errors with the fetch context", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit, files } = yield* runPull(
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
      }),
    );

    it.effect("sends include_secret_keys=true in API request", () =>
      Effect.gen(function* () {
        yield* output;
        const { requests } = yield* runPull({}, linked);

        expect(requests.map((r) => r.url)).toEqual([
          `${PLAPI_URL}/v1/platform/applications/app_1?include_secret_keys=true`,
        ]);
      }),
    );

    it.effect("omits CLERK_SECRET_KEY when API does not return it", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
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
      }),
    );

    it.effect("omits CLERK_PUBLISHABLE_KEY when API does not return it", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          {
            ...linked,
            respond: respondWith({
              application_id: "app_1",
              instances: [
                {
                  instance_id: "ins_dev",
                  environment_type: "development",
                  secret_key: "sk_test_1",
                },
              ],
            }),
          },
        );

        const content = files[`${CWD}/.env.local`];
        expect(content).toContain("CLERK_SECRET_KEY=sk_test_1");
        expect(content).not.toContain("CLERK_PUBLISHABLE_KEY");
      }),
    );

    it.effect("writes the keys in agent mode without UI chrome", () =>
      Effect.gen(function* () {
        const { log: captured, ui: uiCapture } = yield* output;
        const { files } = yield* runPull({}, { ...linked, mode: "agent" });

        expect(files[`${CWD}/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
        expect(uiCapture.out).toBe("");
        expect(captured.err).toContain("Environment variables written to .env.local");
      }),
    );
  });

  describe("--print", () => {
    const linkedProd = {
      profiles: {
        [CWD]: { ...devProfile, instances: { development: "ins_dev", production: "ins_prod" } },
      },
    };

    it.effect("writes KEY=value lines to stdout and no env file", () =>
      Effect.gen(function* () {
        const { log: captured } = yield* output;
        const { exit, files } = yield* runPull({ instance: "prod", print: true }, linkedProd);

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(captured.out.trim()).toBe(
          "CLERK_PUBLISHABLE_KEY=pk_live_abc123\nCLERK_SECRET_KEY=sk_live_xyz789",
        );
        expect(files[`${CWD}/.env.local`]).toBeUndefined();
      }),
    );

    it.effect("includes the secret key for native frameworks", () =>
      Effect.gen(function* () {
        const { log: captured } = yield* output;
        const { files } = yield* runPull(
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
      }),
    );

    // A host handed only the publishable key keeps whatever secret key it
    // already has, usually development's, and the pair no longer matches.
    it.effect("fails and prints nothing when the API returns no secret key", () =>
      Effect.gen(function* () {
        const { log: captured } = yield* output;
        const { exit } = yield* runPull(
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
      }),
    );

    it.effect("cannot be combined with --file", () =>
      Effect.gen(function* () {
        const { ui: uiCapture } = yield* output;
        const { exit, requests } = yield* runPull(
          { file: ".env", print: true },
          { profiles: { [CWD]: devProfile } },
        );

        expect(reportedFailureOf(exit)).toMatchObject({
          message: "--print and --file cannot be combined.",
          exitCode: EXIT_CODE.USAGE,
        });
        expect(requests).toEqual([]);
        expect(uiCapture.out).toBe("");
      }),
    );
  });

  describe("--verbose", () => {
    it.effect("logs the git lookup once per run", () =>
      Effect.gen(function* () {
        const { log: captured } = yield* output;
        yield* withLogLevel("debug");

        yield* runPull(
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
      }),
    );

    it.effect("logs a directory that isn't a git repository", () =>
      Effect.gen(function* () {
        const { log: captured } = yield* output;
        yield* withLogLevel("debug");

        yield* runPull({}, { profiles: { [CWD]: devProfile } });

        expect(captured.err).toContain("git: not a git repository (git rev-parse failed)");
      }),
    );

    it.effect("logs the detected framework", () =>
      Effect.gen(function* () {
        const { log: captured } = yield* output;
        yield* withLogLevel("debug");

        yield* runPull({}, { profiles: { [CWD]: devProfile } });

        expect(captured.err).toContain('framework: detected "Express" via dependency "express"');
      }),
    );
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

    it.effect("writes a matching pair", () =>
      Effect.gen(function* () {
        const { log: captured } = yield* output;
        const { files, requests } = yield* runPull(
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
      }),
    );

    it.effect("--print prints the local pair and writes nothing", () =>
      Effect.gen(function* () {
        const { log: captured } = yield* output;
        const { files } = yield* runPull(
          { print: true },
          keyless({
            env: { CLERK_PUBLISHABLE_KEY: MATCHING_PK },
            respond: domains("https://match.clerk.accounts.dev"),
          }),
        );

        expect(captured.out).toContain("CLERK_SECRET_KEY=sk_test_keyless");
        expect(captured.out).toContain(`CLERK_PUBLISHABLE_KEY=${MATCHING_PK}`);
        expect(files[`${CWD}/.env.local`]).toBeUndefined();
      }),
    );

    it.effect("refuses to write a publishable key that addresses a different application", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit, files } = yield* runPull(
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
      }),
    );

    it.effect("reports a failed pairing check with its context", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runPull(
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
      }),
    );

    it.effect("a /v1/domains body it can't read fails reading it, and writes nothing", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit, files } = yield* runPull(
          {},
          keyless({
            env: { CLERK_PUBLISHABLE_KEY: MATCHING_PK },
            respond: (request) =>
              request.url === `${BAPI_URL}/v1/domains` ? jsonResponse(null) : undefined,
          }),
        );

        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(TypeError);
        expect(files[`${CWD}/.env.local`]).toBeUndefined();
      }),
    );

    it.effect(
      "writes the secret key alone, with a warning, when no publishable key is found locally",
      () =>
        Effect.gen(function* () {
          const { log: captured } = yield* output;
          const { files, requests } = yield* runPull({}, keyless());

          const content = files[`${CWD}/.env.local`];
          expect(content).toContain("CLERK_SECRET_KEY=sk_test_keyless");
          expect(content).not.toContain("CLERK_PUBLISHABLE_KEY");
          expect(requests).toEqual([]);
          expect(captured.err).toContain("No publishable key found locally");
        }),
    );

    it.effect("reads the keys from the project's env files", () =>
      Effect.gen(function* () {
        const { log: captured } = yield* output;
        const { files } = yield* runPull(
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
      }),
    );

    it.effect("falls back to the keys an SDK created for itself", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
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
      }),
    );

    it.effect("rejects a secret key without the sk_ prefix", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runPull({}, keyless({ env: { CLERK_SECRET_KEY: "pk_test_nope" } }));

        expect(reportedFailureOf(exit)).toMatchObject({
          message:
            "Expected a secret key starting with `sk_` in CLERK_SECRET_KEY env var, found something else.",
          code: "invalid_key_format",
        });
      }),
    );

    it.effect("rejects --instance as a usage error", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runPull({ instance: "prod" }, keyless());

        const error = reportedFailureOf(exit);
        expect(error).toMatchObject({ kind: "cli" });
        expect(error).toMatchObject({
          message: expect.stringContaining("--instance is not supported"),
          code: "usage_error",
          exitCode: EXIT_CODE.USAGE,
        });
      }),
    );

    it.effect("does not apply when the directory is linked", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull(
          {},
          keyless({ profiles: { [CWD]: devProfile }, apiKey: true }),
        );

        expect(files[`${CWD}/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      }),
    );

    it.effect("does not apply when --app is passed", () =>
      Effect.gen(function* () {
        yield* output;
        const { files } = yield* runPull({ app: "app_1" }, keyless({ apiKey: true }));

        expect(files[`${CWD}/.env.local`]).toContain("CLERK_SECRET_KEY=sk_test_xyz789");
      }),
    );
  });
});
