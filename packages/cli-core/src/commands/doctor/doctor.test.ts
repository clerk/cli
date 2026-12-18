import { test, expect, describe, beforeEach, afterEach, mock } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ApiError, AuthError, CliError, ERROR_CODE, PlapiError } from "../../lib/errors.ts";
import { _setConfigDir } from "../../lib/config.ts";
import {
  credentialStoreStubs,
  gitStubs,
  tokenExchangeStubs,
  stubFetch,
} from "../../test/lib/stubs.ts";
import type {
  CheckResult,
  CheckStatus,
  DoctorContext,
  KeylessInstanceInfo,
  ResolvedProfile,
} from "./types.ts";
import type { Application } from "../../lib/plapi.ts";
import type { KeylessTarget } from "../../lib/keyless-target.ts";

let mockUserInfo: { userId: string; email: string } | null = null;
let mockUserInfoError: Error | null = null;
let mockHostStateProbe = {
  ok: true,
  failures: [] as Array<{ label: string; path: string; error: string }>,
};

mock.module("../../lib/token-exchange.ts", () => ({
  ...tokenExchangeStubs,
  fetchUserInfo: async () => {
    if (mockUserInfoError) throw mockUserInfoError;
    return mockUserInfo;
  },
}));

mock.module("../../lib/credential-store.ts", () => credentialStoreStubs);
mock.module("../../lib/git.ts", () => gitStubs);
mock.module("../../lib/host-execution.ts", () => ({
  getAgentHostStateProbe: async () => mockHostStateProbe,
  formatHostStateProbeFailures: (failures: Array<{ label: string; path: string; error: string }>) =>
    failures.map((failure) => `${failure.label}: ${failure.error} (${failure.path})`).join("\n"),
}));

const {
  checkHostExecution,
  checkLoggedIn,
  checkTokenValid,
  checkProjectLinked,
  checkLinkedAppExists,
  checkInstances,
  checkEnvVars,
  checkJwtKey,
  checkConfigFile,
  checkShellCompletion,
} = await import("./checks.ts");

const originalCwd = process.cwd;
const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

let tempDir: string;

const mockApplication: Application = {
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

type Profile = {
  workspaceId: string;
  appId: string;
  instances: { development: string; production?: string };
};

const noopFix = () => ({ label: "noop", run: async () => {} });

const mockProfile = {
  path: "github.com/org/repo",
  profile: { workspaceId: "org_1", appId: "app_1", instances: { development: "ins_dev" } },
  resolvedVia: "remote" as const,
};

function createMockContext(
  overrides: {
    token?: string | null;
    validToken?: string | null | Error;
    profile?: {
      path: string;
      profile: Profile;
      resolvedVia: "remote" | "git-common-dir" | "directory";
    };
    application?: Application | null;
    applicationError?: Error;
    accountAccess?: boolean;
    accountAccessError?: Error;
    keylessTarget?: KeylessTarget;
    keylessInstance?: KeylessInstanceInfo | null;
    claimBreadcrumb?: boolean;
    keylessKeyError?: CliError;
    accountCredentials?: boolean;
    platformAPIKey?: boolean;
    platformAPIKeyError?: Error;
  } = {},
): DoctorContext {
  return {
    hasPlatformAPIKey: () => overrides.platformAPIKey ?? false,
    hasAccountCredentials: async () => overrides.accountCredentials ?? overrides.token != null,
    verifyAccountAccess: async () => {
      if (overrides.accountAccessError) throw overrides.accountAccessError;
      if (overrides.platformAPIKeyError) throw overrides.platformAPIKeyError;
      if (!overrides.platformAPIKey && !overrides.accountAccess) {
        throw new ApiError(401, "Unauthorized");
      }
    },
    getToken: async () => overrides.token ?? null,
    getValidToken: async () => {
      if (overrides.validToken instanceof Error) throw overrides.validToken;
      return overrides.validToken !== undefined ? overrides.validToken : (overrides.token ?? null);
    },
    getProfile: async () => overrides.profile as ResolvedProfile | undefined,
    getApplication: async () => {
      if (overrides.applicationError) throw overrides.applicationError;
      return overrides.application ?? null;
    },
    getKeylessTarget: async () => overrides.keylessTarget,
    getKeylessInstance: async () => overrides.keylessInstance ?? null,
    hasClaimBreadcrumb: async () => overrides.claimBreadcrumb ?? false,
    getKeylessKeyError: async () => overrides.keylessKeyError,
    fixes: {
      login: noopFix,
      link: noopFix,
      envPull: noopFix,
    },
  };
}

const mockKeylessTarget: KeylessTarget = {
  secretKey: "sk_test_keyless",
  source: ".env.local",
};

const mockKeylessInstance: KeylessInstanceInfo = {
  id: "ins_keyless_1",
  environmentType: "development",
};

interface ExpectedCheck {
  name: string;
  status: CheckStatus;
  message?: string | string[];
  messageNot?: string | string[];
  remedy?: string;
  detail?: string;
  fix?: boolean;
}

function toArray(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function expectCheck(result: CheckResult, expected: ExpectedCheck) {
  expect(result.name).toBe(expected.name);
  expect(result.status).toBe(expected.status);

  for (const msg of toArray(expected.message)) {
    expect(result.message).toContain(msg);
  }
  for (const msg of toArray(expected.messageNot)) {
    expect(result.message).not.toContain(msg);
  }

  if (expected.remedy !== undefined) {
    expect(result.remedy).toContain(expected.remedy);
  }
  if (expected.detail !== undefined) {
    expect(result.detail).toContain(expected.detail);
  }
  if (expected.fix === true) {
    expect(result.fix).toBeDefined();
  } else if (expected.fix === false) {
    expect(result.fix).toBeUndefined();
  }
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "clerk-doctor-test-"));
  process.cwd = () => tempDir;
  process.env = { ...originalEnv };
  delete process.env.FISH_VERSION;
  process.env.CLERK_PLATFORM_API_KEY = "test_key";

  mockUserInfo = null;
  mockUserInfoError = null;
  mockHostStateProbe = { ok: true, failures: [] };

  stubFetch(async () => new Response(JSON.stringify(mockApplication), { status: 200 }));
});

afterEach(async () => {
  process.cwd = originalCwd;
  process.env = { ...originalEnv };
  globalThis.fetch = originalFetch;
  _setConfigDir(undefined);
  await rm(tempDir, { recursive: true, force: true });
});

describe("checkLoggedIn", () => {
  test("pass when token exists", async () => {
    const ctx = createMockContext({ token: "test_token" });
    const result = await checkLoggedIn(ctx);
    expectCheck(result, { name: "Logged in", status: "pass", message: "Logged in" });
  });

  test("pass when a Platform API key is configured without an OAuth token", async () => {
    const ctx = createMockContext({
      token: null,
      accountCredentials: true,
      platformAPIKey: true,
    });
    const result = await checkLoggedIn(ctx);
    expectCheck(result, {
      name: "Logged in",
      status: "pass",
      message: "Platform API key configured",
    });
  });

  test("does not read OAuth credentials when a Platform API key is configured", async () => {
    const getToken = mock(async () => {
      throw new Error("credential store is unavailable");
    });
    const ctx: DoctorContext = {
      ...createMockContext({
        platformAPIKey: true,
        keylessKeyError: new CliError("not a secret key", {
          code: ERROR_CODE.INVALID_KEY_FORMAT,
        }),
      }),
      getToken,
    };

    const result = await checkLoggedIn(ctx);

    expectCheck(result, {
      name: "Logged in",
      status: "warn",
      message: ["Platform API key configured", "local secret key is unusable", "not a secret key"],
      remedy: "Fix or remove the malformed secret key",
    });
    expect(getToken).not.toHaveBeenCalled();
  });

  test("fail when no token", async () => {
    const ctx = createMockContext({ token: null });
    const result = await checkLoggedIn(ctx);
    expectCheck(result, {
      name: "Logged in",
      status: "fail",
      remedy: "clerk auth login",
      fix: true,
    });
  });

  test("pass (not fail) when no token but an unclaimed keyless application is present", async () => {
    const ctx = createMockContext({
      token: null,
      keylessTarget: mockKeylessTarget,
      keylessInstance: mockKeylessInstance,
    });
    const result = await checkLoggedIn(ctx);
    expectCheck(result, {
      name: "Logged in",
      status: "pass",
      // The claim hint has to ride in the message: `detail` only renders
      // under --verbose, and guidance nobody sees by default isn't guidance.
      message: ["unclaimed accountless application", "ins_keyless_1", "Claim it"],
    });
  });

  test("fail when no token and the local secret key is malformed", async () => {
    const ctx = createMockContext({
      token: null,
      keylessKeyError: new CliError("not a secret key", { code: ERROR_CODE.INVALID_KEY_FORMAT }),
    });
    const result = await checkLoggedIn(ctx);
    expectCheck(result, {
      name: "Logged in",
      status: "fail",
      message: ["local secret key is unusable", "not a secret key"],
      remedy: "Fix or remove the malformed key",
    });
  });

  test("warn when a stored token exists but the local secret key is malformed", async () => {
    const ctx = createMockContext({
      token: "test_token",
      keylessKeyError: new CliError("not a secret key", { code: ERROR_CODE.INVALID_KEY_FORMAT }),
    });
    const result = await checkLoggedIn(ctx);
    expectCheck(result, {
      name: "Logged in",
      status: "warn",
      message: ["Logged in", "local secret key is unusable", "not a secret key"],
      remedy: "Fix or remove the malformed key",
    });
  });
});

describe("checkHostExecution", () => {
  test("pass when not in agent mode", async () => {
    process.env.CLERK_MODE = "human";
    const result = await checkHostExecution();
    expectCheck(result, {
      name: "Host execution",
      status: "pass",
      message: "Skipped (human mode)",
    });
  });

  test("pass when agent mode has writable host state", async () => {
    process.env.CLERK_MODE = "agent";
    mockHostStateProbe = { ok: true, failures: [] };

    const result = await checkHostExecution();
    expectCheck(result, {
      name: "Host execution",
      status: "pass",
      message: "writable in agent mode",
    });
  });

  test("warn when agent mode cannot write host state", async () => {
    process.env.CLERK_MODE = "agent";
    mockHostStateProbe = {
      ok: false,
      failures: [
        {
          label: "CLI config directory",
          path: "/Users/test/Library/Preferences/clerk-cli/.clerk-write-probe-1",
          error: "EPERM: operation not permitted",
        },
      ],
    };

    const result = await checkHostExecution();
    expectCheck(result, {
      name: "Host execution",
      status: "warn",
      message: "not writable in agent mode",
      remedy: "Re-run the command on the host shell",
      detail: "EPERM: operation not permitted",
      fix: false,
    });
  });
});

describe("checkTokenValid", () => {
  test("passes when a read-only request verifies the Platform API key", async () => {
    const ctx = createMockContext({
      token: null,
      accountCredentials: true,
      platformAPIKey: true,
    });
    const result = await checkTokenValid(ctx);
    expectCheck(result, {
      name: "Authentication valid",
      status: "pass",
      message: "Platform API key access verified",
    });
  });

  test("does not validate stale OAuth when PLAPI will use a Platform API key", async () => {
    const ctx = createMockContext({
      token: "stale-oauth-token",
      validToken: new AuthError({ reason: "session_expired" }),
      accountCredentials: true,
      platformAPIKey: true,
    });
    const result = await checkTokenValid(ctx);
    expectCheck(result, {
      name: "Authentication valid",
      status: "pass",
      message: "Platform API key access verified",
    });
  });

  for (const status of [401, 403]) {
    test(`fails when the Platform API rejects the key with ${status}`, async () => {
      const ctx = createMockContext({
        platformAPIKey: true,
        platformAPIKeyError: new ApiError(status, "Unauthorized"),
      });

      const result = await checkTokenValid(ctx);

      expectCheck(result, {
        name: "Authentication valid",
        status: "fail",
        message: ["Platform API key", "invalid", "applications:read"],
        remedy: "CLERK_PLATFORM_API_KEY",
        fix: false,
      });
    });
  }

  test("warns when a network failure prevents Platform API key verification", async () => {
    const ctx = createMockContext({
      platformAPIKey: true,
      platformAPIKeyError: new TypeError("fetch failed"),
    });

    const result = await checkTokenValid(ctx);

    expectCheck(result, {
      name: "Authentication valid",
      status: "warn",
      message: "Could not reach Clerk",
      detail: "fetch failed",
      remedy: "network connection",
      fix: false,
    });
  });

  test("warns when Clerk is unavailable during Platform API key verification", async () => {
    const ctx = createMockContext({
      platformAPIKey: true,
      platformAPIKeyError: new ApiError(503, "Service unavailable"),
    });

    const result = await checkTokenValid(ctx);

    expectCheck(result, {
      name: "Authentication valid",
      status: "warn",
      message: "Could not reach Clerk",
      detail: "Service unavailable",
      fix: false,
    });
  });

  test("pass with valid token", async () => {
    mockUserInfo = { userId: "user_1", email: "dev@example.com" };
    const ctx = createMockContext({ token: "test_token" });
    const result = await checkTokenValid(ctx);
    expectCheck(result, {
      name: "Authentication valid",
      status: "pass",
      message: "dev@example.com",
    });
  });

  test("fail when token is expired (401)", async () => {
    mockUserInfoError = new ApiError(401, "Unauthorized");
    const ctx = createMockContext({ token: "expired_token" });
    const result = await checkTokenValid(ctx);
    expectCheck(result, {
      name: "Authentication valid",
      status: "fail",
      message: "expired or invalid",
      remedy: "clerk auth login",
      fix: true,
    });
  });

  test("passes when userinfo rejects a credential that the account-scoped API accepts", async () => {
    mockUserInfoError = new ApiError(401, "Unauthorized");
    const ctx = createMockContext({ token: "local_token", accountAccess: true });
    const result = await checkTokenValid(ctx);
    expectCheck(result, {
      name: "Authentication valid",
      status: "pass",
      message: "verified through the Clerk API",
    });
  });

  test.each([
    { name: "401", error: new ApiError(401, "Unauthorized") },
    { name: "403", error: new ApiError(403, "Forbidden") },
    { name: "an outage", error: PlapiError.fromBody(503, "Service unavailable") },
    { name: "a network failure", error: new TypeError("fetch failed") },
  ])(
    "keeps the expired result when the account-scoped fallback fails with $name",
    async ({ error }) => {
      mockUserInfoError = new ApiError(401, "Unauthorized");
      const ctx = createMockContext({ token: "expired_token", accountAccessError: error });
      const result = await checkTokenValid(ctx);
      expectCheck(result, {
        name: "Authentication valid",
        status: "fail",
        message: "expired or invalid",
        remedy: "clerk auth login",
        fix: true,
      });
    },
  );

  test("fail when refreshing the stored session requires re-authentication", async () => {
    const ctx = createMockContext({
      token: "expired_token",
      validToken: new AuthError({ reason: "session_expired" }),
    });
    const result = await checkTokenValid(ctx);
    expectCheck(result, {
      name: "Authentication valid",
      status: "fail",
      message: "expired or invalid",
      remedy: "clerk auth login",
      fix: true,
    });
  });

  test("warn when network is unreachable", async () => {
    mockUserInfoError = new TypeError("fetch failed");
    const ctx = createMockContext({ token: "test_token" });
    const result = await checkTokenValid(ctx);
    expectCheck(result, {
      name: "Authentication valid",
      status: "warn",
      message: ["Could not reach Clerk", "network issue"],
      detail: "likely still valid",
      fix: false,
    });
  });

  test("warn+skip when no token", async () => {
    const ctx = createMockContext({ token: null });
    const result = await checkTokenValid(ctx);
    expectCheck(result, { name: "Authentication valid", status: "warn", message: "Skipped" });
  });

  test("pass (not skip) when no token but an unclaimed keyless application is present", async () => {
    const ctx = createMockContext({ token: null, keylessTarget: mockKeylessTarget });
    const result = await checkTokenValid(ctx);
    expectCheck(result, {
      name: "Authentication valid",
      status: "pass",
      message: "No account session",
    });
  });

  test("warn (not fail) when token is expired but a keyless application is present", async () => {
    mockUserInfoError = new ApiError(401, "Unauthorized");
    const ctx = createMockContext({ token: "expired_token", keylessTarget: mockKeylessTarget });
    const result = await checkTokenValid(ctx);
    expectCheck(result, {
      name: "Authentication valid",
      status: "warn",
      message: ["Stored session is expired", "accountless application"],
      remedy: "clerk auth login",
      fix: false,
    });
  });
});

describe("checkProjectLinked", () => {
  test("pass when profile exists", async () => {
    const ctx = createMockContext({
      profile: mockProfile,
    });
    const result = await checkProjectLinked(ctx);
    expectCheck(result, {
      name: "Project linked",
      status: "pass",
      message: ["Linked", "via git remote"],
    });
  });

  test("fail when no profile", async () => {
    const ctx = createMockContext();
    const result = await checkProjectLinked(ctx);
    expectCheck(result, {
      name: "Project linked",
      status: "fail",
      remedy: "clerk link",
      fix: true,
    });
  });

  test("pass (not fail) when unlinked but running an unclaimed keyless application", async () => {
    delete process.env.CLERK_PLATFORM_API_KEY; // no account credentials at all
    const ctx = createMockContext({
      keylessTarget: mockKeylessTarget,
      keylessInstance: mockKeylessInstance,
    });
    const result = await checkProjectLinked(ctx);
    expectCheck(result, {
      name: "Project linked",
      status: "pass",
      // The claim hint has to ride in the message: `detail` only renders
      // under --verbose, and guidance nobody sees by default isn't guidance.
      message: ["unclaimed accountless application", "ins_keyless_1", "Claim it"],
    });
  });

  test("warn (not fail) when signed in but unlinked, falling back to a keyless application", async () => {
    // The directory has account credentials, so it could reach the full
    // account configuration by linking.
    const ctx = createMockContext({
      accountCredentials: true,
      keylessTarget: mockKeylessTarget,
      keylessInstance: mockKeylessInstance,
    });
    const result = await checkProjectLinked(ctx);
    expectCheck(result, {
      name: "Project linked",
      status: "warn",
      message: ["accountless application", "fewer settings"],
      remedy: "clerk link",
      fix: true,
    });
  });
});

describe("checkLinkedAppExists", () => {
  test("pass when app is reachable", async () => {
    const ctx = createMockContext({
      token: "test_token",
      profile: mockProfile,
      application: mockApplication,
    });
    const result = await checkLinkedAppExists(ctx);
    expectCheck(result, {
      name: "Application reachable",
      status: "pass",
      message: ["My App", "app_1", "is reachable"],
    });
  });

  test("fail when app not found (404)", async () => {
    const { PlapiError } = await import("../../lib/errors.ts");
    const ctx = createMockContext({
      token: "test_token",
      profile: mockProfile,
      applicationError: PlapiError.fromBody(404, "Not found"),
    });
    const result = await checkLinkedAppExists(ctx);
    expectCheck(result, {
      name: "Application reachable",
      status: "fail",
      message: "not found on Clerk",
      remedy: "doesn't exist or may have been deleted",
      fix: true,
    });
  });

  test("fail with generic error on non-404", async () => {
    const ctx = createMockContext({
      token: "test_token",
      profile: mockProfile,
      applicationError: new Error("Connection timeout"),
    });
    const result = await checkLinkedAppExists(ctx);
    expectCheck(result, {
      name: "Application reachable",
      status: "fail",
      message: "Could not reach Clerk to verify application",
      fix: false,
    });
  });

  test("warn when not authenticated", async () => {
    const ctx = createMockContext({ token: null });
    const result = await checkLinkedAppExists(ctx);
    expectCheck(result, { name: "Application reachable", status: "warn", message: "Skipped" });
  });

  test("warn when no project linked", async () => {
    const ctx = createMockContext({ token: "test_token" });
    const result = await checkLinkedAppExists(ctx);
    expectCheck(result, { name: "Application reachable", status: "warn", message: "Skipped" });
  });

  test("skip reason names the keyless application instead of implying a problem", async () => {
    const ctx = createMockContext({ token: null, keylessTarget: mockKeylessTarget });
    const result = await checkLinkedAppExists(ctx);
    expectCheck(result, {
      name: "Application reachable",
      status: "warn",
      message: ["Skipped", "accountless application"],
    });
  });
});

describe("checkInstances", () => {
  test("pass when dev and prod match API", async () => {
    const ctx = createMockContext({
      token: "test_token",
      profile: {
        path: "github.com/org/repo",
        profile: {
          workspaceId: "org_1",
          appId: "app_1",
          instances: { development: "ins_dev", production: "ins_prod" },
        },
        resolvedVia: "remote",
      },
      application: mockApplication,
    });
    const result = await checkInstances(ctx);
    expectCheck(result, {
      name: "Instance IDs",
      status: "pass",
      message: ["ins_dev", "ins_prod"],
    });
  });

  test("warn when production not configured", async () => {
    const ctx = createMockContext({
      token: "test_token",
      profile: mockProfile,
      application: mockApplication,
    });
    const result = await checkInstances(ctx);
    expectCheck(result, {
      name: "Instance IDs",
      status: "warn",
      message: "production not configured",
    });
  });

  test("fail when stored instance ID is stale", async () => {
    const ctx = createMockContext({
      token: "test_token",
      profile: {
        path: "github.com/org/repo",
        profile: { workspaceId: "org_1", appId: "app_1", instances: { development: "ins_old" } },
        resolvedVia: "remote",
      },
      application: mockApplication,
    });
    const result = await checkInstances(ctx);
    expectCheck(result, {
      name: "Instance IDs",
      status: "fail",
      message: ["mismatch", "ins_old", "not found in application"],
      fix: true,
    });
  });

  test("warn when not authenticated", async () => {
    const ctx = createMockContext({ token: null });
    const result = await checkInstances(ctx);
    expectCheck(result, { name: "Instance IDs", status: "warn", message: "Skipped" });
  });

  test("warn when no project linked", async () => {
    const ctx = createMockContext({ token: "test_token" });
    const result = await checkInstances(ctx);
    expectCheck(result, { name: "Instance IDs", status: "warn", message: "Skipped" });
  });

  test("skip reason names the keyless application instead of implying a problem", async () => {
    const ctx = createMockContext({ token: null, keylessTarget: mockKeylessTarget });
    const result = await checkInstances(ctx);
    expectCheck(result, {
      name: "Instance IDs",
      status: "warn",
      message: ["Skipped", "accountless application"],
    });
  });
});

describe("checkEnvVars", () => {
  test("pass with environment label when keys match an instance", async () => {
    await Bun.write(
      join(tempDir, ".env.local"),
      "CLERK_PUBLISHABLE_KEY=pk_test\nCLERK_SECRET_KEY=sk_test\n",
    );
    const ctx = createMockContext({
      token: "test_token",
      profile: mockProfile,
      application: mockApplication,
    });
    const result = await checkEnvVars(ctx);
    expectCheck(result, {
      name: "Environment variables",
      status: "pass",
      message: ["CLERK_PUBLISHABLE_KEY", "development instance"],
    });
  });

  test("pass without environment label when app not available", async () => {
    await Bun.write(
      join(tempDir, ".env.local"),
      "CLERK_PUBLISHABLE_KEY=pk_test\nCLERK_SECRET_KEY=sk_test\n",
    );
    const ctx = createMockContext();
    const result = await checkEnvVars(ctx);
    expectCheck(result, {
      name: "Environment variables",
      status: "pass",
      message: ["CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY"],
      messageNot: "instance",
    });
  });

  test("identifies environment via secret key when publishable key doesn't match", async () => {
    await Bun.write(
      join(tempDir, ".env.local"),
      "CLERK_PUBLISHABLE_KEY=pk_test_unknown\nCLERK_SECRET_KEY=sk_test\n",
    );
    const ctx = createMockContext({
      token: "test_token",
      profile: mockProfile,
      application: mockApplication,
    });
    const result = await checkEnvVars(ctx);
    expectCheck(result, {
      name: "Environment variables",
      status: "pass",
      message: "development instance",
    });
  });

  test("pass without environment label when neither key matches any instance", async () => {
    await Bun.write(
      join(tempDir, ".env.local"),
      "CLERK_PUBLISHABLE_KEY=pk_test_unknown\nCLERK_SECRET_KEY=sk_test_unknown\n",
    );
    const ctx = createMockContext({
      token: "test_token",
      profile: mockProfile,
      application: mockApplication,
    });
    const result = await checkEnvVars(ctx);
    expectCheck(result, {
      name: "Environment variables",
      status: "pass",
      messageNot: "instance",
    });
  });

  test("detects framework-specific key name for Next.js", async () => {
    await Bun.write(
      join(tempDir, "package.json"),
      JSON.stringify({ dependencies: { next: "14" } }),
    );
    await Bun.write(
      join(tempDir, ".env.local"),
      "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test\nCLERK_SECRET_KEY=sk_test\n",
    );
    const ctx = createMockContext({
      token: "test_token",
      profile: mockProfile,
      application: mockApplication,
    });
    const result = await checkEnvVars(ctx);
    expectCheck(result, {
      name: "Environment variables",
      status: "pass",
      message: ["NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "development instance"],
    });
  });

  test("pass without environment label when getApplication throws", async () => {
    await Bun.write(
      join(tempDir, ".env.local"),
      "CLERK_PUBLISHABLE_KEY=pk_test\nCLERK_SECRET_KEY=sk_test\n",
    );
    const ctx = createMockContext({
      applicationError: new Error("Network timeout"),
    });
    const result = await checkEnvVars(ctx);
    expectCheck(result, {
      name: "Environment variables",
      status: "pass",
      messageNot: "instance",
    });
  });

  test("falls back to .env when .env.local does not exist", async () => {
    await Bun.write(
      join(tempDir, ".env"),
      "CLERK_PUBLISHABLE_KEY=pk_test\nCLERK_SECRET_KEY=sk_test\n",
    );
    const ctx = createMockContext({ application: mockApplication });
    const result = await checkEnvVars(ctx);
    expectCheck(result, {
      name: "Environment variables",
      status: "pass",
      message: ".env contains",
    });
  });

  test("warn when keys missing", async () => {
    await Bun.write(join(tempDir, ".env.local"), "OTHER=value\n");
    const ctx = createMockContext();
    const result = await checkEnvVars(ctx);
    expectCheck(result, {
      name: "Environment variables",
      status: "warn",
      message: "missing",
      remedy: "clerk env pull",
      fix: true,
    });
  });

  test("warn when no env file", async () => {
    const ctx = createMockContext();
    const result = await checkEnvVars(ctx);
    expectCheck(result, {
      name: "Environment variables",
      status: "warn",
      message: "No .env.local or .env file found",
      fix: true,
    });
  });
});

describe("checkConfigFile", () => {
  test("pass when config is valid", async () => {
    _setConfigDir(tempDir);
    await Bun.write(
      join(tempDir, "config.json"),
      JSON.stringify({ profiles: { "/a": {} }, auth: { userId: "u_1" } }),
    );
    const ctx = createMockContext();
    const result = await checkConfigFile(ctx);
    expectCheck(result, {
      name: "CLI configuration",
      status: "pass",
      message: ["valid", "1 profile"],
    });
  });

  test("warn when config file does not exist", async () => {
    _setConfigDir(join(tempDir, "nonexistent"));
    const ctx = createMockContext();
    const result = await checkConfigFile(ctx);
    expectCheck(result, {
      name: "CLI configuration",
      status: "warn",
      message: "does not exist",
      fix: true,
    });
  });

  test("fail when config has invalid JSON", async () => {
    _setConfigDir(tempDir);
    await Bun.write(join(tempDir, "config.json"), "{ invalid json }");
    const ctx = createMockContext();
    const result = await checkConfigFile(ctx);
    expectCheck(result, {
      name: "CLI configuration",
      status: "fail",
      message: "failed to parse",
      fix: true,
    });
  });
});

describe("checkShellCompletion", () => {
  test("pass when shell cannot be detected", async () => {
    process.env.SHELL = "";
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "pass",
      message: "skipped",
    });
  });

  test("warn when zsh completion not installed", async () => {
    process.env.SHELL = "/bin/zsh";
    process.env.HOME = tempDir;
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "warn",
      message: "zsh",
      remedy: "clerk completion zsh",
    });
  });

  test("pass when zsh completion is installed via zshrc", async () => {
    process.env.SHELL = "/bin/zsh";
    process.env.HOME = tempDir;
    await Bun.write(join(tempDir, ".zshrc"), 'eval "$(clerk completion zsh)"\n');
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "pass",
      message: "zsh",
    });
  });

  test("pass when zsh completion is installed via fpath", async () => {
    process.env.SHELL = "/bin/zsh";
    process.env.HOME = tempDir;
    await Bun.write(join(tempDir, ".zfunc/_clerk"), "#compdef clerk\n");
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "pass",
      message: "zsh",
    });
  });

  test("warn when bash completion not installed", async () => {
    process.env.SHELL = "/bin/bash";
    process.env.HOME = tempDir;
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "warn",
      message: "bash",
      remedy: "clerk completion bash",
    });
  });

  test("pass when bash completion is in bashrc", async () => {
    process.env.SHELL = "/bin/bash";
    process.env.HOME = tempDir;
    await Bun.write(join(tempDir, ".bashrc"), 'eval "$(clerk completion bash)"\n');
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "pass",
      message: "bash",
    });
  });

  test("warn when fish completion file missing", async () => {
    process.env.SHELL = "/usr/bin/fish";
    process.env.HOME = tempDir;
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "warn",
      message: "fish",
      remedy: "clerk completion fish",
    });
  });

  test("pass when fish completion file exists", async () => {
    process.env.SHELL = "/usr/bin/fish";
    process.env.HOME = tempDir;
    const fishDir = join(tempDir, ".config/fish/completions");
    await Bun.write(join(fishDir, "clerk.fish"), "# completion script\n");
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "pass",
      message: "fish",
    });
  });

  test("detects fish via FISH_VERSION when SHELL is unset", async () => {
    process.env.SHELL = "";
    process.env.FISH_VERSION = "3.7.0";
    process.env.HOME = tempDir;
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "warn",
      message: "fish",
      remedy: "clerk completion fish",
    });
  });

  test("prefers FISH_VERSION over SHELL when both are set", async () => {
    process.env.SHELL = "/bin/zsh";
    process.env.FISH_VERSION = "3.7.0";
    process.env.HOME = tempDir;
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "warn",
      message: "fish",
      remedy: "clerk completion fish",
    });
  });

  test("skips when SHELL points to an unrecognized shell", async () => {
    process.env.SHELL = "/bin/csh";
    process.env.HOME = tempDir;
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "pass",
      message: "skipped",
    });
  });

  test("no fix action attached (completions are not auto-fixable)", async () => {
    process.env.SHELL = "/bin/zsh";
    process.env.HOME = tempDir;
    const result = await checkShellCompletion();
    expectCheck(result, {
      name: "Shell completion",
      status: "warn",
      fix: false,
    });
  });

  test("zsh remedy leads with the eval form (safe on fresh systems)", async () => {
    process.env.SHELL = "/bin/zsh";
    process.env.HOME = tempDir;
    const result = await checkShellCompletion();
    expect(result.remedy).toContain('eval "$(clerk completion zsh)"');
    // The raw fpath one-liner was unsafe — it fails when ~/.zfunc doesn't exist
    // and silently no-ops without fpath/compinit setup in ~/.zshrc.
    expect(result.remedy).not.toMatch(/clerk completion zsh > ~\/\.zfunc\/_clerk/);
  });

  test("fish remedy creates the completions directory before writing", async () => {
    process.env.SHELL = "/usr/bin/fish";
    process.env.HOME = tempDir;
    const result = await checkShellCompletion();
    expect(result.remedy).toContain("mkdir -p ~/.config/fish/completions");
  });
});

describe("checkJwtKey", () => {
  const PEM = "-----BEGIN PUBLIC KEY-----\\nMIIBIjAN-secret-ish\\n-----END PUBLIC KEY-----";

  beforeEach(() => {
    // The preload clears CLERK_* but not prefixed names, so a key exported in
    // the developer's shell would otherwise decide the "skipped" cases.
    for (const key of Object.keys(process.env)) {
      if (key.endsWith("CLERK_JWT_KEY")) delete process.env[key];
    }
  });

  async function writeNextApp(dir: string) {
    await Bun.write(
      join(dir, "package.json"),
      JSON.stringify({ dependencies: { next: "15.0.0", "@clerk/nextjs": "6.0.0" } }),
    );
  }

  async function writeBackend(dir: string, version: string) {
    await Bun.write(
      join(dir, "node_modules", "@clerk", "backend", "package.json"),
      JSON.stringify({ name: "@clerk/backend", version }),
    );
  }

  test("passes as skipped when no pinned key is configured", async () => {
    await Bun.write(join(tempDir, ".env.local"), "CLERK_SECRET_KEY=sk_test_x\n");
    const result = await checkJwtKey();
    expectCheck(result, { name: "Pinned JWT key", status: "pass", message: "Skipped" });
  });

  test("treats an empty value as not pinned", async () => {
    await Bun.write(join(tempDir, ".env.local"), "CLERK_JWT_KEY=\n");
    const result = await checkJwtKey();
    expectCheck(result, { name: "Pinned JWT key", status: "pass", message: "Skipped" });
  });

  const VERSION_CASES: Array<[string, CheckStatus]> = [
    ["3.36.0", "pass"],
    ["3.40.2", "pass"],
    ["3.35.9", "warn"],
    ["3.36.0-canary.v20261201", "warn"],
    ["3.36.1-canary.v20261201", "pass"],
    ["2.35.0", "pass"],
    ["2.34.9", "warn"],
    ["1.34.0", "warn"],
    ["0.38.0", "warn"],
    ["4.0.0", "pass"],
  ];

  test.each(VERSION_CASES)("@clerk/backend %s -> %s", async (version, status) => {
    await Bun.write(join(tempDir, ".env"), `CLERK_JWT_KEY="${PEM}"\n`);
    await writeBackend(tempDir, version);
    const result = await checkJwtKey();
    expectCheck(result, { name: "Pinned JWT key", status, message: version, fix: false });
  });

  const MULTIPLE_VERSION_CASES: Array<[string, CheckStatus]> = [
    ["2.35.0", "warn"],
    ["2.36.0", "pass"],
    ["3.37.9", "warn"],
    ["3.38.0-canary.1", "warn"],
    ["3.38.0", "pass"],
    ["4.0.0", "pass"],
  ];

  test.each(MULTIPLE_VERSION_CASES)(
    "checks multiple pinned keys against %s",
    async (version, status) => {
      process.env.CLERK_JWT_KEY = `${PEM},${PEM}`;
      await writeBackend(tempDir, version);
      const result = await checkJwtKey();
      expect(result.status).toBe(status);
      expect(result.message).toContain("multiple pinned keys");
      expect(JSON.stringify(result)).not.toContain("secret-ish");
    },
  );

  test("checks multiple keys from an env file even with a single exported key", async () => {
    await Bun.write(join(tempDir, ".env"), `CLERK_JWT_KEY="${PEM},${PEM}"\n`);
    process.env.CLERK_JWT_KEY = PEM;
    await writeBackend(tempDir, "2.35.0");
    const result = await checkJwtKey();
    expect(result.status).toBe("warn");
    expect(result.remedy).toContain("2.36.0+");
  });

  test("reads multiple keys from a quoted env value that spans lines", async () => {
    const pem = "-----BEGIN PUBLIC KEY-----\nMIIBIjAN-secret-ish\n-----END PUBLIC KEY-----";
    await Bun.write(join(tempDir, ".env"), `CLERK_JWT_KEY="${pem},${pem}"\n`);
    await writeBackend(tempDir, "3.37.0");
    const result = await checkJwtKey();
    expect(result.status).toBe("warn");
    expect(result.message).toContain("multiple pinned keys");
    expect(result.remedy).toContain("3.38.0+");
    expect(JSON.stringify(result)).not.toContain("secret-ish");
  });

  test.each([
    ["3.37.9", "upgrade to `@clerk/backend` 3.38.0+"],
    ["2.35.0", "upgrade to `@clerk/backend` 2.36.0+"],
    ["3.38.0", "pin both keys and deploy"],
    ["2.36.0", "pin both keys and deploy"],
  ])("one pinned key on %s shows the next rotation step", async (version, step) => {
    await Bun.write(join(tempDir, ".env"), `CLERK_JWT_KEY="${PEM}"\n`);
    await writeBackend(tempDir, version);
    const result = await checkJwtKey();
    expect(result.status).toBe("pass");
    expect(result.message).toContain(step);
  });

  test("multiple keys with an unknown SDK version name the minimums", async () => {
    process.env.CLERK_JWT_KEY = `${PEM},${PEM}`;
    await writeNextApp(tempDir);
    const result = await checkJwtKey();
    expect(result.status).toBe("warn");
    expect(result.remedy).toContain("3.38.0+ (Core 3) or 2.36.0+ (Core 2)");
  });

  test("an outdated 2.x points at the Core 2 release and the JWKS fallback", async () => {
    await Bun.write(join(tempDir, ".env"), `CLERK_JWT_KEY="${PEM}"\n`);
    await writeBackend(tempDir, "2.20.0");
    const result = await checkJwtKey();
    expectCheck(result, {
      name: "Pinned JWT key",
      status: "warn",
      message: "3072-bit",
      remedy: "2.35.0+",
      detail: "newer instances use 3072-bit keys",
    });
    expect(result.remedy).toContain("remove CLERK_JWT_KEY");
  });

  test("1.x is told to move to a newer major, since 1.x has no fixed release", async () => {
    await Bun.write(join(tempDir, ".env"), `CLERK_JWT_KEY="${PEM}"\n`);
    await writeBackend(tempDir, "1.34.0");
    const result = await checkJwtKey();
    expect(result.remedy).toContain("Clerk SDK built on `@clerk/backend` 3.36.0+");
  });

  test("detects a framework-prefixed key from process.env", async () => {
    process.env.NEXT_PUBLIC_CLERK_JWT_KEY = PEM;
    await writeBackend(tempDir, "3.10.0");
    const result = await checkJwtKey();
    expectCheck(result, {
      name: "Pinned JWT key",
      status: "warn",
      message: "NEXT_PUBLIC_CLERK_JWT_KEY",
    });
  });

  test("never prints the key value", async () => {
    await Bun.write(join(tempDir, ".env.local"), `CLERK_JWT_KEY="${PEM}"\n`);
    process.env.NUXT_PUBLIC_CLERK_JWT_KEY = PEM;
    await writeBackend(tempDir, "3.0.0");
    const result = await checkJwtKey();
    const output = JSON.stringify(result);
    expect(output).not.toContain("BEGIN PUBLIC KEY");
    expect(output).not.toContain("secret-ish");
    expect(result.message).toContain("CLERK_JWT_KEY, NUXT_PUBLIC_CLERK_JWT_KEY");
  });

  test("passes as skipped for a project without a package.json", async () => {
    await Bun.write(join(tempDir, ".env"), `CLERK_JWT_KEY="${PEM}"\n`);
    const result = await checkJwtKey();
    expectCheck(result, { name: "Pinned JWT key", status: "pass", message: "no package.json" });
  });

  test("warns for a JavaScript project whose package.json lists no @clerk/* SDK", async () => {
    await Bun.write(
      join(tempDir, "package.json"),
      JSON.stringify({ dependencies: { "@acme/auth": "1.0.0" } }),
    );
    await Bun.write(join(tempDir, ".env"), `CLERK_JWT_KEY="${PEM}"\n`);
    const result = await checkJwtKey();
    expectCheck(result, {
      name: "Pinned JWT key",
      status: "warn",
      message: "could not be determined",
    });
  });

  test("reads a key from .env when .env.local also exists", async () => {
    await Bun.write(join(tempDir, ".env.local"), "CLERK_SECRET_KEY=sk_test_x\n");
    await Bun.write(join(tempDir, ".env"), `CLERK_JWT_KEY="${PEM}"\n`);
    await writeBackend(tempDir, "3.20.0");
    const result = await checkJwtKey();
    expectCheck(result, { name: "Pinned JWT key", status: "warn", message: "CLERK_JWT_KEY" });
  });

  test("warns when @clerk/backend is not installed", async () => {
    await writeNextApp(tempDir);
    await Bun.write(join(tempDir, ".env"), `CLERK_JWT_KEY="${PEM}"\n`);
    const result = await checkJwtKey();
    expectCheck(result, {
      name: "Pinned JWT key",
      status: "warn",
      message: "could not be determined",
      remedy: "3.36.0+",
    });
  });

  test("finds @clerk/backend hoisted in a parent directory", async () => {
    const app = join(tempDir, "apps", "web");
    await mkdir(app, { recursive: true });
    await Bun.write(join(app, ".env"), `CLERK_JWT_KEY="${PEM}"\n`);
    await writeBackend(tempDir, "3.36.0");
    process.cwd = () => app;
    const result = await checkJwtKey();
    expectCheck(result, { name: "Pinned JWT key", status: "pass", message: "3.36.0" });
  });

  test("prefers the copy nested under the framework SDK (npm)", async () => {
    await writeNextApp(tempDir);
    await Bun.write(join(tempDir, ".env.local"), `CLERK_JWT_KEY="${PEM}"\n`);
    const sdkDir = join(tempDir, "node_modules", "@clerk", "nextjs");
    await Bun.write(join(sdkDir, "package.json"), "{}");
    await writeBackend(sdkDir, "3.20.0");
    await writeBackend(tempDir, "3.40.0");
    const result = await checkJwtKey();
    expectCheck(result, { name: "Pinned JWT key", status: "warn", message: "3.20.0" });
  });

  test("finds the copy nested under a framework SDK hoisted to the workspace root", async () => {
    const app = join(tempDir, "apps", "web");
    await writeNextApp(app);
    await Bun.write(join(app, ".env.local"), `CLERK_JWT_KEY="${PEM}"\n`);
    const sdkDir = join(tempDir, "node_modules", "@clerk", "nextjs");
    await Bun.write(join(sdkDir, "package.json"), "{}");
    await writeBackend(sdkDir, "3.20.0");
    await writeBackend(tempDir, "3.40.0");
    process.cwd = () => app;
    const result = await checkJwtKey();
    expectCheck(result, { name: "Pinned JWT key", status: "warn", message: "3.20.0" });
  });

  test("prefers the copy beside the framework SDK in a pnpm store", async () => {
    await writeNextApp(tempDir);
    await Bun.write(join(tempDir, ".env.local"), `CLERK_JWT_KEY="${PEM}"\n`);
    const store = join(tempDir, "node_modules", ".pnpm", "@clerk+nextjs@6.0.0", "node_modules");
    await Bun.write(join(store, "@clerk", "nextjs", "package.json"), "{}");
    await writeBackend(join(tempDir, "node_modules", ".pnpm", "@clerk+nextjs@6.0.0"), "3.20.0");
    // A newer top-level copy that the SDK doesn't load must not mask the old one.
    await writeBackend(tempDir, "3.40.0");
    await symlink(
      join(store, "@clerk", "nextjs"),
      join(tempDir, "node_modules", "@clerk", "nextjs"),
    );
    const result = await checkJwtKey();
    expectCheck(result, { name: "Pinned JWT key", status: "warn", message: "3.20.0" });
  });
});
