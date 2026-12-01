import { describe, expect, it } from "@effect/vitest";
import { join } from "node:path";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { Profile } from "../../startup/config.ts";
import { UPDATE_CACHE_FILE } from "../../startup/constants.ts";
import type { HostStateProbeResult } from "../../startup/host-execution.ts";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import {
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../../test/lib/platform.ts";
import {
  checkCliVersion,
  checkConfigFile,
  checkEnvVars,
  checkHostExecution,
  checkInstances,
  checkLinkedAppExists,
  checkLoggedIn,
  checkProjectLinked,
  checkShellCompletion,
  checkTokenValid,
} from "./checks.ts";
import { type DoctorContext, makeDoctorContext } from "./context.ts";
import type { CheckResult, CheckStatus } from "./types.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const HOME = "/home/dev";
const PLAPI_URL = "https://plapi.test";
const BAPI_URL = "https://bapi.test";
const OAUTH_BASE = "https://oauth.test";
const APP_URL = `${PLAPI_URL}/v1/platform/applications/app_1?include_secret_keys=false`;
const APPLICATIONS_URL = `${PLAPI_URL}/v1/platform/applications`;
const USERINFO_URL = `${OAUTH_BASE}/oauth/userinfo`;
const TOKEN_URL = `${OAUTH_BASE}/oauth/token`;
const INSTANCE_URL = `${BAPI_URL}/v1/instance`;
const REGISTRY_URL = "https://registry.npmjs.org/clerk";

const application = {
  application_id: "app_1",
  name: "My App",
  instances: [
    { instance_id: "ins_dev", environment_type: "development", publishable_key: "pk_test" },
    { instance_id: "ins_prod", environment_type: "production", publishable_key: "pk_live" },
  ],
};

const devProfile: Profile = {
  workspaceId: "org_1",
  appId: "app_1",
  instances: { development: "ins_dev" },
};

const fullProfile: Profile = {
  ...devProfile,
  instances: { development: "ins_dev", production: "ins_prod" },
};

const ok = (body: unknown) => jsonResponse(body);
const status = (code: number, body = "") => new Response(body, { status: code });
/** A request that never reaches the server. */
const networkFailure = (): Response => {
  throw new TypeError("fetch failed");
};
/** A stored session whose access token has expired, so using it refreshes first. */
const expiredSession = JSON.stringify({ ...JSON.parse(storedSession()), expiresAt: -1 });

/** A server where everything the checks ask for answers successfully. */
function healthy(request: RecordedRequest): Response | undefined {
  if (request.url === APP_URL) return ok(application);
  if (request.url === APPLICATIONS_URL) return ok([]);
  if (request.url === USERINFO_URL) return ok({ sub: "user_1", email: "dev@example.com" });
  if (request.url === INSTANCE_URL) {
    return ok({ id: "ins_keyless_1", environment_type: "development" });
  }
  return undefined;
}

/** {@link healthy}, with some URLs answered differently. */
const overriding =
  (overrides: Record<string, () => Response>) =>
  (request: RecordedRequest): Response | undefined =>
    overrides[request.url]?.() ?? healthy(request);

interface Setup {
  /** `CLERK_PLATFORM_API_KEY` is set. */
  readonly apiKey?: boolean;
  /** A stored OAuth session (or any raw value) in the keychain. */
  readonly session?: string;
  /** The profile linked to the project directory. */
  readonly profile?: Profile;
  /** `CLERK_SECRET_KEY`, the local key a keyless project runs on. */
  readonly secretKey?: string;
  /** Files keyed by path relative to the project directory. */
  readonly project?: Record<string, string>;
  /** Files keyed by absolute path. */
  readonly files?: Record<string, string>;
  readonly env?: Record<string, string>;
  readonly respond?: (request: RecordedRequest) => Response | undefined;
  readonly hostStateProbe?: HostStateProbeResult;
  readonly binary?: { version?: string; isDevBuild?: boolean };
  readonly mode?: "human" | "agent";
  /** Advance the test clock until the check answers, for checks that back off. */
  readonly driveClock?: boolean;
}

/** Real time for the fake HTTP client's promises to settle between clock ticks. */
const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));

const drivingClock = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(program);
    while (fiber.pollUnsafe() === undefined) {
      yield* settle;
      yield* TestClock.adjust(100);
    }
    return yield* Fiber.join(fiber);
  });

const runCheck = Effect.fn("runCheck")(function* (
  check: (ctx: DoctorContext) => Effect.Effect<CheckResult, unknown, unknown>,
  setup: Setup = {},
) {
  yield* captureLog;
  const platform = fakePlatform({
    env: {
      HOME,
      CLERK_CONFIG_DIR: CONFIG_DIR,
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_BACKEND_API_URL: BAPI_URL,
      CLERK_OAUTH_BASE_URL: OAUTH_BASE,
      ...(setup.apiKey && { CLERK_PLATFORM_API_KEY: "ak_test_key" }),
      ...(setup.secretKey && { CLERK_SECRET_KEY: setup.secretKey }),
      ...setup.env,
    },
    files: {
      ...(setup.profile && {
        [CONFIG_PATH]: JSON.stringify({ profiles: { [CWD]: setup.profile } }),
      }),
      ...Object.fromEntries(
        Object.entries(setup.project ?? {}).map(([path, contents]) => [join(CWD, path), contents]),
      ),
      ...setup.files,
    },
    keychain: setup.session ? { [SESSION_KEYCHAIN_KEY]: setup.session } : {},
    respond: setup.respond ?? healthy,
    spawn: notARepo,
    hostStateProbe: setup.hostStateProbe,
    binary: setup.binary,
  });
  const program = Effect.flatMap(makeDoctorContext(CWD), check) as Effect.Effect<
    CheckResult,
    unknown,
    never
  >;
  const exit = yield* runCommand(
    setup.driveClock ? drivingClock(program) : program,
    platform.layer,
    setup.mode ?? "human",
  );
  if (!Exit.isSuccess(exit)) {
    return yield* Effect.die(new Error(`check did not answer: ${String(exit.cause)}`));
  }
  return { result: exit.value, requests: platform.requests, files: platform.files };
});

interface ExpectedCheck {
  name: string;
  status: CheckStatus;
  message?: string | string[];
  remedy?: string;
  detail?: string;
  fix?: boolean;
}

function expectCheck(result: CheckResult, expected: ExpectedCheck) {
  expect(result.name).toBe(expected.name);
  expect(result.status).toBe(expected.status);
  for (const message of [expected.message ?? []].flat()) {
    expect(result.message).toContain(message);
  }
  if (expected.remedy !== undefined) expect(result.remedy).toContain(expected.remedy);
  if (expected.detail !== undefined) expect(result.detail).toContain(expected.detail);
  if (expected.fix === true) expect(result.fix).toBeDefined();
  if (expected.fix === false) expect(result.fix).toBeUndefined();
}

describe("doctor checks", () => {
  describe("checkLoggedIn", () => {
    it.effect("passes when a session is stored", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkLoggedIn, { session: storedSession() });

        expectCheck(result, { name: "Logged in", status: "pass", message: "Logged in" });
      }),
    );

    it.effect("passes with a Platform API key and no session", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkLoggedIn, { apiKey: true });

        expectCheck(result, {
          name: "Logged in",
          status: "pass",
          message: "Platform API key configured",
        });
      }),
    );

    it.effect("warns when a Platform API key is set but the local secret key is malformed", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkLoggedIn, { apiKey: true, secretKey: "pk_oops" });

        expectCheck(result, {
          name: "Logged in",
          status: "warn",
          message: ["Platform API key configured", "local secret key is unusable", "sk_"],
          remedy: "Fix or remove the malformed secret key",
          fix: false,
        });
      }),
    );

    it.effect("fails with the login fix when nothing is stored", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkLoggedIn);

        expectCheck(result, {
          name: "Logged in",
          status: "fail",
          message: "Not logged in",
          remedy: "clerk auth login",
          fix: true,
        });
        expect(result.fix?.label).toBe("Log in with clerk auth login");
      }),
    );

    it.effect("passes on an unclaimed keyless application, naming its instance", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkLoggedIn, { secretKey: "sk_test_keyless" });

        expectCheck(result, {
          name: "Logged in",
          status: "pass",
          // The claim hint has to ride in the message: `detail` only renders
          // under --verbose, and guidance nobody sees by default isn't guidance.
          message: [
            "unclaimed accountless application",
            "`ins_keyless_1` (development)",
            "Claim it from the Clerk Dashboard",
          ],
        });
      }),
    );

    it.effect("points at `clerk auth login` to claim when init left a breadcrumb", () =>
      Effect.gen(function* () {
        const { result, files } = yield* runCheck(checkLoggedIn, {
          secretKey: "sk_test_keyless",
          project: {
            ".clerk/keyless.json": JSON.stringify({ claimToken: "tok", createdAt: "2026-01-01" }),
          },
        });

        expectCheck(result, {
          name: "Logged in",
          status: "pass",
          message: "Run `clerk auth login`",
        });
        expect(files[join(CWD, ".clerk/keyless.json")]).toBeDefined();
      }),
    );

    it.effect("leaves a malformed breadcrumb in place", () =>
      Effect.gen(function* () {
        const { files } = yield* runCheck(checkLoggedIn, {
          secretKey: "sk_test_keyless",
          project: { ".clerk/keyless.json": JSON.stringify({ wrong: true }) },
        });

        expect(files[join(CWD, ".clerk/keyless.json")]).toBe(JSON.stringify({ wrong: true }));
      }),
    );

    it.effect.each([
      ["can't be read", () => status(500)],
      ["answers a null body", () => jsonResponse(null)],
    ] as const)("names the keyless application generically when its instance %s", ([, respond]) =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkLoggedIn, {
          secretKey: "sk_test_keyless",
          respond: overriding({ [INSTANCE_URL]: respond }),
        });

        expectCheck(result, { name: "Logged in", status: "pass", message: "this application" });
      }),
    );

    it.effect("fails when nothing is stored and the local secret key is malformed", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkLoggedIn, { secretKey: "pk_oops" });

        expectCheck(result, {
          name: "Logged in",
          status: "fail",
          message: ["local secret key is unusable", "sk_"],
          remedy: "Fix or remove the malformed key",
          fix: false,
        });
      }),
    );

    it.effect("warns when a session is stored but the local secret key is malformed", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkLoggedIn, {
          session: storedSession(),
          secretKey: "pk_oops",
        });

        expectCheck(result, {
          name: "Logged in",
          status: "warn",
          message: ["Logged in", "local secret key is unusable"],
          remedy: "Fix or remove the malformed key",
        });
      }),
    );
  });

  describe("checkHostExecution", () => {
    it.effect("passes as skipped in human mode", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkHostExecution);

        expectCheck(result, {
          name: "Host execution",
          status: "pass",
          message: "Skipped (human mode)",
        });
      }),
    );

    it.effect("passes when an agent can write host state", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkHostExecution, { mode: "agent" });

        expectCheck(result, {
          name: "Host execution",
          status: "pass",
          message: "writable in agent mode",
        });
      }),
    );

    it.effect("warns with the probe failures when an agent cannot write host state", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkHostExecution, {
          mode: "agent",
          hostStateProbe: {
            ok: false,
            failures: [
              {
                label: "CLI config directory",
                path: "/Users/test/.config/clerk/.clerk-write-probe-1",
                error: "EPERM: operation not permitted",
              },
            ],
          },
        });

        expectCheck(result, {
          name: "Host execution",
          status: "warn",
          message: "not writable in agent mode",
          remedy: "Re-run the command on the host shell",
          detail: "CLI config directory: EPERM: operation not permitted",
          fix: false,
        });
      }),
    );
  });

  describe("checkTokenValid", () => {
    it.effect("passes when the Platform API accepts the key", () =>
      Effect.gen(function* () {
        const { result, requests } = yield* runCheck(checkTokenValid, { apiKey: true });

        expectCheck(result, {
          name: "Authentication valid",
          status: "pass",
          message: "Platform API key access verified",
        });
        expect(requests.map((r) => r.url)).toEqual([APPLICATIONS_URL]);
      }),
    );

    it.effect("does not validate a stored session when a Platform API key is set", () =>
      Effect.gen(function* () {
        const { requests } = yield* runCheck(checkTokenValid, {
          apiKey: true,
          session: storedSession(),
        });

        expect(requests.map((r) => r.url)).not.toContain(USERINFO_URL);
      }),
    );

    it.effect.each([401, 403])("fails when the Platform API rejects the key with %d", (code) =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, {
          apiKey: true,
          respond: overriding({ [APPLICATIONS_URL]: () => status(code, "Unauthorized") }),
        });

        expectCheck(result, {
          name: "Authentication valid",
          status: "fail",
          message: ["Platform API key", "invalid", "applications:read"],
          remedy: "CLERK_PLATFORM_API_KEY",
          fix: false,
        });
      }),
    );

    it.effect("fails when the Platform API key has the wrong prefix", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, {
          env: { CLERK_PLATFORM_API_KEY: "sk_not_a_platform_key" },
        });

        expectCheck(result, { name: "Authentication valid", status: "fail", fix: false });
      }),
    );

    it.effect("warns when Clerk is unavailable to verify the Platform API key", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, {
          apiKey: true,
          respond: overriding({ [APPLICATIONS_URL]: () => status(503, "Service unavailable") }),
        });

        expectCheck(result, {
          name: "Authentication valid",
          status: "warn",
          message: "Could not reach Clerk",
          detail: "Service unavailable",
          remedy: "network connection",
          fix: false,
        });
      }),
    );

    it.effect("warns when a network failure prevents Platform API key verification", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, {
          apiKey: true,
          respond: overriding({ [APPLICATIONS_URL]: networkFailure }),
        });

        expectCheck(result, {
          name: "Authentication valid",
          status: "warn",
          message: "Could not reach Clerk",
          detail: "fetch failed",
          remedy: "network connection",
          fix: false,
        });
      }),
    );

    it.effect("passes with the session's user", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, { session: storedSession() });

        expectCheck(result, {
          name: "Authentication valid",
          status: "pass",
          message: "Authenticated as dev@example.com",
        });
      }),
    );

    // OIDC only returns `email` under the `email` scope.
    it.effect("passes when the userinfo response has no email", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, {
          session: storedSession(),
          respond: overriding({ [USERINFO_URL]: () => ok({ sub: "user_dev" }) }),
        });

        expectCheck(result, {
          name: "Authentication valid",
          status: "pass",
          message: "Authenticated as user_dev",
        });
      }),
    );

    it.effect("fails with the login fix when userinfo rejects the session", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, {
          session: storedSession(),
          respond: overriding({
            [USERINFO_URL]: () => status(401),
            [APPLICATIONS_URL]: () => status(401),
          }),
        });

        expectCheck(result, {
          name: "Authentication valid",
          status: "fail",
          message: "expired or invalid",
          remedy: "clerk auth login",
          fix: true,
        });
      }),
    );

    it.effect("passes when userinfo rejects a session the account-scoped API accepts", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, {
          session: storedSession(),
          respond: overriding({ [USERINFO_URL]: () => status(401) }),
        });

        expectCheck(result, {
          name: "Authentication valid",
          status: "pass",
          message: "verified through the Clerk API",
        });
      }),
    );

    it.effect.each([
      { name: "401", answer: () => status(401, "Unauthorized") },
      { name: "403", answer: () => status(403, "Forbidden") },
      { name: "an outage", answer: () => status(503, "Service unavailable") },
      { name: "a network failure", answer: networkFailure },
    ])("keeps the expired result when the account-scoped fallback fails with $name", ({ answer }) =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, {
          session: storedSession(),
          respond: overriding({ [USERINFO_URL]: () => status(401), [APPLICATIONS_URL]: answer }),
        });

        expectCheck(result, {
          name: "Authentication valid",
          status: "fail",
          message: "expired or invalid",
          remedy: "clerk auth login",
          fix: true,
        });
      }),
    );

    it.effect("fails with the login fix when refreshing the stored session is refused", () =>
      Effect.gen(function* () {
        const { result, requests } = yield* runCheck(checkTokenValid, {
          session: expiredSession,
          driveClock: true,
          respond: overriding({
            [TOKEN_URL]: () => status(400, JSON.stringify({ error: "invalid_grant" })),
          }),
        });

        expect(requests.map((r) => r.url)).toContain(TOKEN_URL);
        expectCheck(result, {
          name: "Authentication valid",
          status: "fail",
          message: "expired or invalid",
          remedy: "clerk auth login",
          fix: true,
        });
      }),
    );

    it.effect("fails when the stored value is not a session", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, { session: "a-raw-legacy-token" });

        expectCheck(result, {
          name: "Authentication valid",
          status: "fail",
          message: "expired or invalid",
        });
      }),
    );

    it.effect("warns about the network when userinfo can't be reached", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, {
          session: storedSession(),
          respond: overriding({ [USERINFO_URL]: () => status(503) }),
        });

        expectCheck(result, {
          name: "Authentication valid",
          status: "warn",
          message: ["Could not reach Clerk", "network issue"],
          detail: "likely still valid",
          fix: false,
        });
      }),
    );

    it.effect("is skipped when nothing is stored", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid);

        expectCheck(result, {
          name: "Authentication valid",
          status: "warn",
          message: "Skipped (no token)",
        });
      }),
    );

    it.effect("passes without a session on a keyless application", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, { secretKey: "sk_test_keyless" });

        expectCheck(result, {
          name: "Authentication valid",
          status: "pass",
          message: "No account session",
        });
      }),
    );

    it.effect("warns (not fails) on an expired session when a keyless application is present", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkTokenValid, {
          session: storedSession(),
          secretKey: "sk_test_keyless",
          respond: overriding({
            [USERINFO_URL]: () => status(401),
            [APPLICATIONS_URL]: () => status(401),
          }),
        });

        expectCheck(result, {
          name: "Authentication valid",
          status: "warn",
          message: ["Stored session is expired", "accountless application"],
          remedy: "clerk auth login",
          fix: false,
        });
      }),
    );
  });

  describe("checkProjectLinked", () => {
    it.effect("passes with how the profile was found", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkProjectLinked, { profile: devProfile });

        expectCheck(result, {
          name: "Project linked",
          status: "pass",
          message: `Linked via directory (${CWD})`,
          detail: "Prod instance: (not set)",
        });
      }),
    );

    it.effect("fails with the link fix when nothing is linked", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkProjectLinked);

        expectCheck(result, {
          name: "Project linked",
          status: "fail",
          remedy: "clerk link",
          fix: true,
        });
        expect(result.fix?.label).toBe("Link project with clerk link");
      }),
    );

    it.effect("passes when unlinked on an unclaimed keyless application", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkProjectLinked, { secretKey: "sk_test_keyless" });

        expectCheck(result, {
          name: "Project linked",
          status: "pass",
          message: ["unclaimed accountless application", "ins_keyless_1", "Claim it"],
        });
      }),
    );

    it.effect("warns when signed in but falling back to a keyless application", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkProjectLinked, {
          secretKey: "sk_test_keyless",
          session: storedSession(),
        });

        expectCheck(result, {
          name: "Project linked",
          status: "warn",
          message: "covers fewer settings",
          remedy: "clerk link",
          fix: true,
        });
      }),
    );
  });

  describe("checkLinkedAppExists", () => {
    it.effect("passes when the linked application is reachable, without its secret keys", () =>
      Effect.gen(function* () {
        const { result, requests } = yield* runCheck(checkLinkedAppExists, {
          apiKey: true,
          profile: devProfile,
        });

        expectCheck(result, {
          name: "Application reachable",
          status: "pass",
          message: 'Application "My App" (app_1) is reachable',
        });
        expect(requests.map((r) => r.url)).toEqual([APP_URL]);
      }),
    );

    it.effect("fails when the application is gone", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkLinkedAppExists, {
          apiKey: true,
          profile: devProfile,
          respond: overriding({ [APP_URL]: () => status(404) }),
        });

        expectCheck(result, {
          name: "Application reachable",
          status: "fail",
          message: "Application app_1 not found on Clerk",
          fix: true,
        });
      }),
    );

    it.effect("fails without a fix on any other error", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkLinkedAppExists, {
          apiKey: true,
          profile: devProfile,
          respond: overriding({ [APP_URL]: () => status(500, "boom") }),
        });

        expectCheck(result, {
          name: "Application reachable",
          status: "fail",
          message: "Could not reach Clerk to verify application",
          fix: false,
        });
      }),
    );

    it.effect.each([
      [{}, "Skipped (not authenticated)"],
      [{ secretKey: "sk_test_keyless" }, "accountless application, no linked app to verify"],
      [{ apiKey: true }, "Skipped (no project linked)"],
    ] as const)("is skipped with %o", ([setup, message]) =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkLinkedAppExists, setup);

        expectCheck(result, { name: "Application reachable", status: "warn", message });
      }),
    );
  });

  describe("checkInstances", () => {
    it.effect("passes when both linked instances exist", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkInstances, { apiKey: true, profile: fullProfile });

        expectCheck(result, {
          name: "Instance IDs",
          status: "pass",
          message: "Instance IDs: development (ins_dev), production (ins_prod)",
        });
      }),
    );

    it.effect("warns when production isn't configured", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkInstances, { apiKey: true, profile: devProfile });

        expectCheck(result, {
          name: "Instance IDs",
          status: "warn",
          message: "production not configured",
        });
      }),
    );

    it.effect("fails with the link fix when a linked instance is stale", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkInstances, {
          apiKey: true,
          profile: { ...devProfile, instances: { development: "ins_gone" } },
        });

        expectCheck(result, {
          name: "Instance IDs",
          status: "fail",
          message: "development (ins_gone) not found in application",
          fix: true,
        });
      }),
    );

    it.effect("fails without a fix when the application can't be fetched", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkInstances, {
          apiKey: true,
          profile: devProfile,
          respond: overriding({ [APP_URL]: () => status(500, "boom") }),
        });

        expectCheck(result, {
          name: "Instance IDs",
          status: "fail",
          message: "Could not verify instances",
          fix: false,
        });
      }),
    );

    it.effect("is skipped for a keyless application", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkInstances, { secretKey: "sk_test_keyless" });

        expectCheck(result, {
          name: "Instance IDs",
          status: "warn",
          message: "accountless application, no linked instances to verify",
        });
      }),
    );
  });

  describe("checkEnvVars", () => {
    it.effect("passes, naming the instance the keys belong to", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkEnvVars, {
          apiKey: true,
          profile: devProfile,
          project: { ".env.local": "CLERK_PUBLISHABLE_KEY=pk_test\nCLERK_SECRET_KEY=sk_test\n" },
        });

        expectCheck(result, {
          name: "Environment variables",
          status: "pass",
          message:
            ".env.local contains CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY (development instance)",
        });
      }),
    );

    it.effect("passes without an instance when the application can't be fetched", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkEnvVars, {
          apiKey: true,
          profile: devProfile,
          project: { ".env": "CLERK_PUBLISHABLE_KEY=pk_test\nCLERK_SECRET_KEY=sk_test\n" },
          respond: overriding({ [APP_URL]: () => status(500) }),
        });

        expect(result.message).toBe(".env contains CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY");
      }),
    );

    it.effect("uses the framework's key names", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkEnvVars, {
          project: {
            "package.json": JSON.stringify({ dependencies: { next: "15.0.0" } }),
            ".env.local": "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test\nCLERK_SECRET_KEY=sk_test\n",
          },
        });

        expectCheck(result, {
          name: "Environment variables",
          status: "pass",
          message: "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
        });
      }),
    );

    it.effect("reads .env.local over .env", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkEnvVars, {
          project: {
            ".env.local": "CLERK_PUBLISHABLE_KEY=pk_test\n",
            ".env": "CLERK_PUBLISHABLE_KEY=pk_test\nCLERK_SECRET_KEY=sk_test\n",
          },
        });

        expectCheck(result, {
          name: "Environment variables",
          status: "warn",
          message: ".env.local is missing: CLERK_SECRET_KEY",
        });
      }),
    );

    it.effect("does not read .env.development.local", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkEnvVars, {
          project: {
            ".env.development.local": "CLERK_PUBLISHABLE_KEY=pk_test\nCLERK_SECRET_KEY=sk_test\n",
          },
        });

        expectCheck(result, {
          name: "Environment variables",
          status: "warn",
          message: "No .env.local or .env file found",
        });
      }),
    );

    it.effect("warns with the env pull fix when a key is missing", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkEnvVars, {
          project: { ".env.local": "CLERK_PUBLISHABLE_KEY=pk_test\n" },
        });

        expectCheck(result, {
          name: "Environment variables",
          status: "warn",
          message: ".env.local is missing: CLERK_SECRET_KEY",
          fix: true,
        });
        expect(result.fix?.label).toBe("Pull env vars with clerk env pull");
      }),
    );

    it.effect("warns with the env pull fix when there is no env file", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkEnvVars);

        expectCheck(result, {
          name: "Environment variables",
          status: "warn",
          message: "No .env.local or .env file found",
          fix: true,
        });
      }),
    );
  });

  describe("checkConfigFile", () => {
    it.effect("passes with what the config holds", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkConfigFile, { profile: devProfile });

        expectCheck(result, {
          name: "CLI configuration",
          status: "pass",
          message: `${CONFIG_PATH} is valid (1 profile, auth: no)`,
        });
      }),
    );

    it.effect("warns with the login fix when there is no config file", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkConfigFile);

        expectCheck(result, {
          name: "CLI configuration",
          status: "warn",
          message: `${CONFIG_PATH} does not exist`,
          fix: true,
        });
      }),
    );

    it.effect("fails when the config isn't JSON", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkConfigFile, { files: { [CONFIG_PATH]: "{oops" } });

        expectCheck(result, {
          name: "CLI configuration",
          status: "fail",
          message: `${CONFIG_PATH} failed to parse`,
          remedy: "Check the JSON syntax",
        });
        expect(result.detail).toBeDefined();
      }),
    );
  });

  describe("checkCliVersion", () => {
    const registry = (latest: string) => (request: RecordedRequest) =>
      request.url === REGISTRY_URL ? ok({ "dist-tags": { latest } }) : undefined;

    it.effect("passes for a development build without asking the registry", () =>
      Effect.gen(function* () {
        const { result, requests } = yield* runCheck(checkCliVersion, {
          binary: { isDevBuild: true },
        });

        expectCheck(result, { name: "CLI version", status: "pass", message: "development build" });
        expect(requests).toEqual([]);
      }),
    );

    it.effect("passes when up to date, caching the registry's answer", () =>
      Effect.gen(function* () {
        const { result, files } = yield* runCheck(checkCliVersion, { respond: registry("1.0.0") });

        expectCheck(result, { name: "CLI version", status: "pass", message: "Up to date (1.0.0)" });
        expect(JSON.parse(files[UPDATE_CACHE_FILE]!)).toMatchObject({
          latest: "1.0.0",
          distTag: "latest",
        });
      }),
    );

    it.effect("warns when an update is available", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkCliVersion, { respond: registry("2.0.0") });

        expectCheck(result, {
          name: "CLI version",
          status: "warn",
          message: "Update available: 1.0.0 → 2.0.0",
          remedy: "Run `clerk update` to update",
        });
      }),
    );

    it.effect("warns when the registry can't be reached", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkCliVersion, { respond: () => status(503) });

        expectCheck(result, {
          name: "CLI version",
          status: "warn",
          message: "Could not reach npm registry",
          fix: false,
        });
      }),
    );
  });

  describe("checkShellCompletion", () => {
    it.effect("passes as skipped when the shell can't be detected", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkShellCompletion, { env: { SHELL: "/bin/tcsh" } });

        expectCheck(result, {
          name: "Shell completion",
          status: "pass",
          message: "could not detect shell",
        });
      }),
    );

    it.effect.each([
      ["zsh", { [`${HOME}/.zshrc`]: 'eval "$(clerk completion zsh)"' }],
      ["zsh", { [`${HOME}/.zfunc/_clerk`]: "" }],
      ["bash", { [`${HOME}/.bash_profile`]: 'eval "$(clerk completion bash)"' }],
      ["fish", { [`${HOME}/.config/fish/completions/clerk.fish`]: "" }],
    ] as const)("passes when installed for %s", ([shell, files]) =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkShellCompletion, {
          env: { SHELL: `/bin/${shell}` },
          files,
        });

        expectCheck(result, {
          name: "Shell completion",
          status: "pass",
          message: `installed for ${shell}`,
        });
      }),
    );

    it.effect.each([
      ["zsh", 'eval "$(clerk completion zsh)"'],
      ["bash", 'eval "$(clerk completion bash)"'],
      ["fish", "mkdir -p ~/.config/fish/completions"],
    ])("warns without a fix when not installed for %s", ([shell, remedy]) =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkShellCompletion, {
          env: { SHELL: `/bin/${shell}` },
        });

        expectCheck(result, {
          name: "Shell completion",
          status: "warn",
          message: `not installed for ${shell}`,
          remedy,
          fix: false,
        });
      }),
    );

    it.effect("detects fish from FISH_VERSION over SHELL", () =>
      Effect.gen(function* () {
        const { result } = yield* runCheck(checkShellCompletion, {
          env: { SHELL: "/bin/zsh", FISH_VERSION: "3.7.0" },
        });

        expect(result.message).toContain("fish");
      }),
    );
  });
});
