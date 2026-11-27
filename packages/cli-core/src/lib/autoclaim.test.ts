import { afterEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { HttpClientError, HttpClientRequest } from "effect/http";
import { runCommandEffect } from "../test/lib/command.ts";
import {
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  type ProcessResult,
  type RecordedRequest,
  type SpawnedCommand,
  isClaim,
  notARepo,
} from "../test/lib/platform.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { _resetMode } from "../startup/mode.ts";
import { setLogLevel } from "../startup/log.ts";
import {
  attemptAutoclaim,
  type AutoclaimResult,
  type ClaimFailureKind,
  claimFailureKind,
  claimWarning,
  keysMismatchMessage,
  reportClaimed,
} from "./autoclaim.ts";
import {
  AuthRequiredError,
  CredentialStoreError,
  InvalidKeyFormatError,
  PlapiRequestError,
  PlapiResponseError,
  PlapiUnexpectedResponseError,
  TokenExchangeError,
} from "./errors.ts";
import type { PlapiFailure } from "./plapi.ts";

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const PROJECT = "/projects/my-app";
const BREADCRUMB_PATH = `${PROJECT}/.clerk/keyless.json`;

const CLAIMED_APP = {
  application_id: "app_claimed",
  name: "My Claimed App",
  instances: [
    {
      instance_id: "ins_dev",
      environment_type: "development",
      publishable_key: "pk_test_abc",
      secret_key: "sk_test_abc",
    },
    { instance_id: "ins_prod", environment_type: "production", publishable_key: "pk_live_abc" },
  ],
};

const MANAGED_WORKSPACE_LONG_MESSAGE =
  "This workspace is managed by Vercel. Switch to a workspace you own and claim the application there.";

const MANAGED_WORKSPACE_BODY = JSON.stringify({
  errors: [
    {
      code: "accountless_application_managed_workspace",
      message: "Cannot claim into a managed workspace",
      long_message: MANAGED_WORKSPACE_LONG_MESSAGE,
    },
  ],
});

const breadcrumb = (claimToken = "valid_token") =>
  JSON.stringify({ claimToken, createdAt: "2026-10-15T00:00:00.000Z" });

/**
 * A git checkout of {@link PROJECT}, with `remote` as its origin when given.
 */
const inRepo =
  (remote?: string) =>
  ({ args }: SpawnedCommand): ProcessResult =>
    args[0] === "rev-parse"
      ? { stdout: `${PROJECT}\n.git\n` }
      : remote
        ? { stdout: `${remote}\n` }
        : { exitCode: 2 };

/**
 * PLAPI answering the claim with `claim`, and the claimed application's keys
 * to the env pull that follows.
 */
const plapi =
  (claim: () => Response) =>
  (request: RecordedRequest): Response | undefined => {
    if (isClaim(request)) return claim();
    if (new URL(request.url).pathname === "/v1/platform/applications/app_claimed") {
      return jsonResponse(CLAIMED_APP);
    }
    return undefined;
  };

interface Scenario extends FakePlatformOptions {
  readonly claim?: () => Response;
  /**
   * The breadcrumb file's contents; `null` for a project with none.
   */
  readonly crumb?: string | null;
  /**
   * Whether the claim checks the folder's publishable keys; on unless a test turns it off.
   */
  readonly checkKeys?: boolean;
}

async function attempt(scenario: Scenario = {}) {
  const {
    claim = () => jsonResponse(CLAIMED_APP),
    crumb = breadcrumb(),
    checkKeys = true,
    files,
    env,
    ...options
  } = scenario;
  const platform = fakePlatform({
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, CLERK_PLATFORM_API_KEY: "ak_test_key", ...env },
    files: { ...(crumb !== null && { [BREADCRUMB_PATH]: crumb }), ...files },
    spawn: notARepo,
    respond: plapi(claim),
    ...options,
  });
  const exit = await runCommandEffect(
    attemptAutoclaim(PROJECT, { checkKeys }),
    platform.layer,
    "human",
  );
  if (Exit.isFailure(exit)) throw new Error(`autoclaim failed: ${String(exit.cause)}`);
  return { result: exit.value, platform };
}

const statusOf = (result: AutoclaimResult) => result.status;

const profilesOf = (platform: ReturnType<typeof fakePlatform>) =>
  (JSON.parse(platform.files[CONFIG_PATH] ?? '{"profiles":{}}') as { profiles: unknown }).profiles;

describe("attemptAutoclaim (Effect)", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    _resetMode();
    setLogLevel("info");
  });

  test("returns not_keyless without calling PLAPI when no breadcrumb exists", async () => {
    const { result, platform } = await attempt({ crumb: null });

    expect(result).toStrictEqual({ status: "not_keyless" });
    expect(platform.requests).toStrictEqual([]);
  });

  describe("a successful claim", () => {
    test("claims, links the project, and pulls its env vars", async () => {
      const { result, platform } = await attempt();

      expect(result).toStrictEqual({
        status: "claimed",
        app: CLAIMED_APP,
        linked: true,
        envPulled: true,
      });
      expect(profilesOf(platform)).toStrictEqual({
        [PROJECT]: {
          workspaceId: "",
          appId: "app_claimed",
          appName: "My Claimed App",
          instances: { development: "ins_dev", production: "ins_prod" },
        },
      });
      expect(platform.files[`${PROJECT}/.env.local`]).toContain(
        "CLERK_PUBLISHABLE_KEY=pk_test_abc",
      );
    });

    test("sends the claim token and the directory name as the app name", async () => {
      const { platform } = await attempt({ crumb: breadcrumb("my_claim_token") });

      const [claim] = platform.requests.filter(isClaim);
      expect(JSON.parse(claim!.body)).toStrictEqual({ token: "my_claim_token", name: "my-app" });
    });

    test("names the app after package.json when it has a name", async () => {
      const { platform } = await attempt({
        files: { [`${PROJECT}/package.json`]: JSON.stringify({ name: "  pkg-name  " }) },
      });

      const [claim] = platform.requests.filter(isClaim);
      expect(JSON.parse(claim!.body).name).toBe("pkg-name");
    });

    test("clears the breadcrumb", async () => {
      const { platform } = await attempt();

      expect(platform.files[BREADCRUMB_PATH]).toBeUndefined();
    });

    test("links under the normalized remote when the project has one", async () => {
      const { platform } = await attempt({ spawn: inRepo("git@github.com:acme/my-app.git") });

      expect(Object.keys(profilesOf(platform) as object)).toStrictEqual(["github.com/acme/my-app"]);
    });

    test("links under the repository identifier when there is no remote", async () => {
      const { platform } = await attempt({ spawn: inRepo() });

      expect(Object.keys(profilesOf(platform) as object)).toStrictEqual([`${PROJECT}/.git`]);
    });

    test("omits the production instance from the profile when the app has none", async () => {
      const app = { ...CLAIMED_APP, instances: [CLAIMED_APP.instances[0]!] };
      const { platform } = await attempt({ claim: () => jsonResponse(app) });

      expect(profilesOf(platform)).toStrictEqual({
        [PROJECT]: {
          workspaceId: "",
          appId: "app_claimed",
          appName: "My Claimed App",
          instances: { development: "ins_dev" },
        },
      });
    });

    test("an app with no development instance is claimed but not linked, and nothing is pulled", async () => {
      const app = { ...CLAIMED_APP, instances: [CLAIMED_APP.instances[1]!] };
      const { result, platform } = await attempt({ claim: () => jsonResponse(app) });

      expect(result).toMatchObject({
        status: "claimed",
        linked: false,
        linkError: "the application has no development instance",
        envPulled: false,
      });
      expect(profilesOf(platform)).toStrictEqual({});
      expect(platform.files[`${PROJECT}/.env.local`]).toBeUndefined();
    });

    test("a claim response with no instances reports a readable reason, the way clerk auth login claims", async () => {
      const app = { application_id: "app_claimed", name: "bad-agent" };
      const { result } = await attempt({ claim: () => jsonResponse(app), checkKeys: false });

      expect(result).toMatchObject({
        status: "claimed",
        app,
        linked: false,
        linkError: "the application has no development instance",
        envPulled: false,
      });
    });

    test("reports envPulled false, with the reason under --verbose, when the pull fails", async () => {
      setLogLevel("debug");
      const { result } = await attempt({
        respond: (request) =>
          isClaim(request) ? jsonResponse(CLAIMED_APP) : new Response("boom", { status: 500 }),
      });

      expect(result).toMatchObject({ status: "claimed", envPulled: false });
      expect(captured.err).toContain("Auto env pull failed: boom");
    });

    test("a failed link write is reported as not linked with its reason, and skips the pull", async () => {
      const { result, platform } = await attempt({ unwritable: [CONFIG_PATH] });

      expect(result).toMatchObject({ status: "claimed", linked: false, envPulled: false });
      if (result.status === "claimed") expect(result.linkError).toContain(CONFIG_PATH);
      expect(platform.files[`${PROJECT}/.env.local`]).toBeUndefined();
    });
  });

  describe("classifying a refused claim", () => {
    test.each([
      [404, "Not Found", "not_found"],
      [403, "Forbidden", "no_organization"],
      [
        403,
        JSON.stringify({ errors: [{ code: "authorization_invalid", message: "Not allowed" }] }),
        "no_organization",
      ],
    ])("%i %s is %s and clears the breadcrumb", async (status, body, expected) => {
      const { result, platform } = await attempt({
        claim: () => new Response(body, { status }),
      });

      expect(result).toStrictEqual({ status: expected } as AutoclaimResult);
      expect(platform.files[BREADCRUMB_PATH]).toBeUndefined();
      expect(profilesOf(platform)).toStrictEqual({});
    });

    test("403 with the managed-workspace code is managed_workspace and keeps the breadcrumb", async () => {
      const { result, platform } = await attempt({
        claim: () => new Response(MANAGED_WORKSPACE_BODY, { status: 403 }),
      });

      expect(result).toMatchObject({
        status: "managed_workspace",
        longMessage: MANAGED_WORKSPACE_LONG_MESSAGE,
        error: { _tag: "PlapiRequestError", status: 403 },
      });
      // The claim token must survive: the user switches workspace, then runs
      // `clerk auth login` again to claim the same application.
      expect(platform.files[BREADCRUMB_PATH]).toBe(breadcrumb());
      expect(profilesOf(platform)).toStrictEqual({});
    });

    test("a managed-workspace rejection without a long message carries null", async () => {
      const body = JSON.stringify({
        errors: [{ code: "accountless_application_managed_workspace", message: "managed" }],
      });
      const { result } = await attempt({ claim: () => new Response(body, { status: 403 }) });

      expect(result).toMatchObject({ status: "managed_workspace", longMessage: null });
    });

    test.each([
      [400, "Bad Request", "rejected"],
      [429, "Too Many Requests", "temporary"],
      [500, "Internal Server Error", "temporary"],
    ])("%i is failed (%s), %s, and keeps the breadcrumb", async (status, body, kind) => {
      const { result, platform } = await attempt({
        claim: () => new Response(body, { status }),
      });

      expect(result).toMatchObject({ status: "failed", kind, error: { status, body } });
      expect(platform.files[BREADCRUMB_PATH]).toBe(breadcrumb());
      expect(profilesOf(platform)).toStrictEqual({});
    });

    test("a request that never got a response is failed and keeps the breadcrumb", async () => {
      const { result, platform } = await attempt({
        claim: () => {
          throw new Error("connection refused");
        },
      });

      expect(statusOf(result)).toBe("failed");
      expect(platform.files[BREADCRUMB_PATH]).toBe(breadcrumb());
    });

    const URL = "https://api.clerk.test/v1/platform/accountless_applications/claim";
    const refused = (status: number) => new PlapiRequestError({ status, body: "", url: URL });
    const refreshRefused = (status: number) =>
      new TokenExchangeError({
        operation: "refresh",
        reason: { _tag: "Refused", status, body: "" },
      });
    const KINDS: Array<[string, PlapiFailure, boolean, ClaimFailureKind]> = [
      [
        "an expired session",
        new AuthRequiredError({ reason: "session_expired", message: undefined }),
        false,
        "sign_in",
      ],
      ["a malformed API key", new InvalidKeyFormatError({ message: "bad key" }), true, "cli"],
      [
        "an unexpected response shape",
        new PlapiUnexpectedResponseError({ resource: "Application" }),
        false,
        "cli",
      ],
      [
        "a refresh without a refresh token",
        new TokenExchangeError({ operation: "refresh", reason: { _tag: "MissingRefreshToken" } }),
        false,
        "cli",
      ],
      ["a refresh refused with 503", refreshRefused(503), false, "temporary"],
      ["a refresh refused with 429", refreshRefused(429), false, "temporary"],
      ["a refresh refused with 401", refreshRefused(401), false, "sign_in"],
      ["a refresh refused with 400", refreshRefused(400), false, "rejected"],
      [
        "a refresh that never got a response",
        new TokenExchangeError({
          operation: "refresh",
          reason: { _tag: "Failed", cause: new Error("ECONNREFUSED") },
        }),
        false,
        "temporary",
      ],
      [
        "an unreadable credentials file",
        new CredentialStoreError({ path: "/clerk/credentials", cause: new Error("EACCES") }),
        false,
        "temporary",
      ],
      [
        "an unreadable response",
        new PlapiResponseError({ url: URL, detail: "not JSON" }),
        false,
        "temporary",
      ],
      [
        "a transport failure",
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request: HttpClientRequest.post(URL),
            cause: new Error("ECONNREFUSED"),
          }),
        }),
        false,
        "temporary",
      ],
      ["a 401 without an API key", refused(401), false, "sign_in"],
      ["a 401 with an API key", refused(401), true, "api_key"],
      ["a 500", refused(500), false, "temporary"],
      ["a 422", refused(422), false, "rejected"],
    ];

    test.each(KINDS)("classifies %s", (_, error, apiKeySet, kind) => {
      expect(claimFailureKind(error, apiKeySet)).toBe(kind);
    });

    test("not being signed in is failed and keeps the breadcrumb", async () => {
      const { result, platform } = await attempt({ env: { CLERK_PLATFORM_API_KEY: "" } });

      expect(result).toMatchObject({ status: "failed", kind: "sign_in" });
      expect(platform.requests).toStrictEqual([]);
      expect(platform.files[BREADCRUMB_PATH]).toBe(breadcrumb());
    });
  });

  describe("publishable keys already in the folder", () => {
    const ENV = `${PROJECT}/.env`;
    const ENV_LOCAL = `${PROJECT}/.env.local`;
    const ENV_DEV_LOCAL = `${PROJECT}/.env.development.local`;
    const mismatch = (sources: string[]) => ({
      status: "keys_mismatch",
      app: CLAIMED_APP,
      sources,
    });

    test("a foreign key in a readable .env refuses even when .env.local can't be read", async () => {
      const { result, platform } = await attempt({
        files: {
          [ENV]: "CLERK_PUBLISHABLE_KEY=pk_test_other\n",
          [ENV_LOCAL]: "CLERK_PUBLISHABLE_KEY=pk_test_abc\n",
        },
        unreadable: [ENV_LOCAL],
      });

      expect(result).toStrictEqual(mismatch([".env"]) as AutoclaimResult);
      expect(profilesOf(platform)).toStrictEqual({});
    });

    test.each([
      ["Windows line endings", "CLERK_PUBLISHABLE_KEY=pk_test_abc\r\nOTHER=1\r\n"],
      ["a quoted value with Windows line endings", 'CLERK_PUBLISHABLE_KEY="pk_test_abc"\r\n'],
      ["an inline comment", "CLERK_PUBLISHABLE_KEY=pk_test_abc # dev key\n"],
      ["trailing spaces", "CLERK_PUBLISHABLE_KEY=pk_test_abc   \n"],
    ])("the claimed app's own key with %s links", async (_label, content) => {
      const { result, platform } = await attempt({ files: { [ENV_LOCAL]: content } });

      expect(result).toMatchObject({ status: "claimed", linked: true });
      expect(Object.keys(profilesOf(platform) as object)).toStrictEqual([PROJECT]);
    });

    test("another app's key in a file with Windows line endings refuses", async () => {
      const before = "CLERK_PUBLISHABLE_KEY=pk_test_other\r\nCLERK_SECRET_KEY=sk_test_other\r\n";
      const { result, platform } = await attempt({ files: { [ENV_LOCAL]: before } });

      expect(result).toStrictEqual(mismatch([".env.local"]) as AutoclaimResult);
      expect(profilesOf(platform)).toStrictEqual({});
      expect(platform.files[ENV_LOCAL]).toBe(before);
    });

    test.each([
      ["spaces around =", " CLERK_PUBLISHABLE_KEY = pk_test_other\n"],
      ["an indented export", "  export CLERK_PUBLISHABLE_KEY=pk_test_other\n"],
    ])("another app's key on a line with %s refuses", async (_label, content) => {
      const { result, platform } = await attempt({ files: { [ENV_LOCAL]: content } });

      expect(result).toStrictEqual(mismatch([".env.local"]) as AutoclaimResult);
      expect(profilesOf(platform)).toStrictEqual({});
      expect(platform.files[ENV_LOCAL]).toBe(content);
    });

    test("a commented-out line with another app's key doesn't refuse", async () => {
      const { result } = await attempt({
        files: {
          [ENV_LOCAL]: "# CLERK_PUBLISHABLE_KEY=pk_test_other\nCLERK_PUBLISHABLE_KEY=pk_test_abc\n",
        },
      });

      expect(statusOf(result)).toBe("claimed");
    });

    test("mismatches before and after an unreadable file are all named, and nothing is linked", async () => {
      const { result, platform } = await attempt({
        files: {
          [ENV_DEV_LOCAL]: "CLERK_PUBLISHABLE_KEY=pk_test_b\n",
          [ENV_LOCAL]: "CLERK_PUBLISHABLE_KEY=pk_test_abc\n",
          [ENV]: "CLERK_PUBLISHABLE_KEY=pk_test_c\n",
        },
        unreadable: [ENV_LOCAL],
      });

      expect(result).toStrictEqual(mismatch([".env.development.local", ".env"]) as AutoclaimResult);
      expect(profilesOf(platform)).toStrictEqual({});
    });

    test("another app's keys in .env.development.local, the file env pull writes first, refuse the claim", async () => {
      const local = "CLERK_PUBLISHABLE_KEY=pk_test_abc\nCLERK_SECRET_KEY=sk_test_abc\n";
      const devLocal = "CLERK_PUBLISHABLE_KEY=pk_test_bbb\nCLERK_SECRET_KEY=sk_test_bbb\n";
      const { result, platform } = await attempt({
        files: { [ENV_LOCAL]: local, [ENV_DEV_LOCAL]: devLocal },
      });

      expect(result).toStrictEqual(mismatch([".env.development.local"]) as AutoclaimResult);
      expect(platform.files[ENV_LOCAL]).toBe(local);
      expect(platform.files[ENV_DEV_LOCAL]).toBe(devLocal);
    });

    test("the claimed app's own key in .env.development.local links, and the pull writes that file", async () => {
      const { result, platform } = await attempt({
        files: { [ENV_DEV_LOCAL]: "CLERK_PUBLISHABLE_KEY=pk_test_abc\n" },
      });

      expect(result).toMatchObject({ status: "claimed", linked: true, envPulled: true });
      expect(platform.files[ENV_DEV_LOCAL]).toContain("CLERK_SECRET_KEY=sk_test_abc");
    });

    test("a key for another app stops before linking or pulling, and the env file is unchanged", async () => {
      const before =
        "# keep me\nCLERK_PUBLISHABLE_KEY=pk_test_other\nCLERK_SECRET_KEY=sk_test_other\n";
      const { result, platform } = await attempt({ files: { [ENV]: before } });

      expect(result).toStrictEqual(mismatch([".env"]) as AutoclaimResult);
      expect(profilesOf(platform)).toStrictEqual({});
      expect(platform.files[ENV]).toBe(before);
      expect(platform.files[ENV_LOCAL]).toBeUndefined();
      // The claim happened, so the token is spent either way.
      expect(platform.files[BREADCRUMB_PATH]).toBeUndefined();
    });

    test("an exported key for another app names the env var as the source", async () => {
      const { result, platform } = await attempt({
        env: { CLERK_PUBLISHABLE_KEY: "pk_test_other" },
      });

      expect(result).toStrictEqual(mismatch(["CLERK_PUBLISHABLE_KEY env var"]) as AutoclaimResult);
      expect(profilesOf(platform)).toStrictEqual({});
    });

    test("without the key check, a key for another app still links and pulls (clerk init, migrate, doctor)", async () => {
      const { result, platform } = await attempt({
        checkKeys: false,
        files: { [ENV]: "CLERK_PUBLISHABLE_KEY=pk_test_other\n" },
      });

      expect(result).toMatchObject({ status: "claimed", linked: true, envPulled: true });
      expect(Object.keys(profilesOf(platform) as object)).toStrictEqual([PROJECT]);
    });

    test("an unreadable .env with a foreign key exported stops with keys_mismatch and writes nothing", async () => {
      const before = "CLERK_PUBLISHABLE_KEY=pk_test_mine\n";
      const { result, platform } = await attempt({
        env: { CLERK_PUBLISHABLE_KEY: "pk_test_other" },
        files: { [ENV]: before },
        unreadable: [ENV],
      });

      expect(result).toStrictEqual(mismatch(["CLERK_PUBLISHABLE_KEY env var"]) as AutoclaimResult);
      expect(profilesOf(platform)).toStrictEqual({});
      expect(platform.files[ENV]).toBe(before);
    });

    test("an unreadable .env with no foreign key exported links the folder but writes no keys", async () => {
      const before = "CLERK_PUBLISHABLE_KEY=pk_test_mine\n";
      const { result, platform } = await attempt({ files: { [ENV]: before }, unreadable: [ENV] });

      expect(result).toMatchObject({
        status: "claimed",
        linked: true,
        envPulled: false,
        unreadableEnv: { file: ".env", reason: expect.stringContaining("PermissionDenied") },
      });
      expect(Object.keys(profilesOf(platform) as object)).toStrictEqual([PROJECT]);
      expect(platform.files[ENV]).toBe(before);
      expect(platform.files[ENV_LOCAL]).toBeUndefined();
    });

    test("the claimed app's own key links and pulls as before", async () => {
      const { result, platform } = await attempt({
        files: { [ENV]: "CLERK_PUBLISHABLE_KEY=pk_test_abc\n" },
      });

      expect(result).toMatchObject({ status: "claimed", linked: true, envPulled: true });
      expect(platform.files[ENV]).toContain("CLERK_SECRET_KEY=sk_test_abc");
    });
  });

  describe("the keyless breadcrumb", () => {
    test("malformed JSON reads as no breadcrumb and is left in place", async () => {
      const { result, platform } = await attempt({ crumb: "{not json" });

      expect(result).toStrictEqual({ status: "not_keyless" });
      expect(platform.files[BREADCRUMB_PATH]).toBe("{not json");
    });

    test("the wrong shape reads as no breadcrumb, warns, and is cleared", async () => {
      const { result, platform } = await attempt({ crumb: JSON.stringify({ claimToken: 42 }) });

      expect(result).toStrictEqual({ status: "not_keyless" });
      expect(captured.err).toContain(
        "Keyless breadcrumb file has wrong shape; clearing it to allow fresh setup.",
      );
      expect(platform.files[BREADCRUMB_PATH]).toBeUndefined();
    });
  });
});

describe("keysMismatchMessage", () => {
  const app = CLAIMED_APP;

  test("names the one source holding the other app's key", () => {
    expect(keysMismatchMessage({ status: "keys_mismatch", app, sources: [".env"] })).toBe(
      "Claimed application `My Claimed App` (app_claimed) into your account, but .env holds a publishable key for a different application, " +
        "so this folder wasn't linked and its keys weren't changed. " +
        "Run `clerk link --app <app_id>` with the application this folder should use.",
    );
  });

  test("lists several sources", () => {
    expect(
      keysMismatchMessage({ status: "keys_mismatch", app, sources: [".env", ".env.local"] }),
    ).toContain("but .env and .env.local hold publishable keys for a different application");
  });

  test("is the warning clerk auth login prints for the mismatch", () => {
    const result = { status: "keys_mismatch" as const, app, sources: [".env"] };
    expect(claimWarning(result)).toBe(keysMismatchMessage(result));
  });
});

describe("reportClaimed", () => {
  const captured = useCaptureLog();
  const app = CLAIMED_APP;

  afterEach(() => {
    _resetMode();
  });

  const report = async (...args: Parameters<typeof reportClaimed>) => {
    const exit = await runCommandEffect(reportClaimed(...args), fakePlatform().layer, "human");
    expect(Exit.isSuccess(exit)).toBe(true);
  };

  test("a linked claim prints the claim line and where the app now lives", async () => {
    await report({ status: "claimed", app, linked: true, envPulled: true });

    expect(captured.err).toContain("Claimed and linked application: `My Claimed App`");
    expect(captured.err).toMatch(
      /Your app now lives in your Clerk account:\n[^\n]*? {2}https:\/\/dashboard\.clerk\.com\/apps\/app_claimed\/instances\/ins_dev/,
    );
  });

  test("an unlinked claim says so, with the caller's hint", async () => {
    await report(
      { status: "claimed", app, linked: false, linkError: "disk full", envPulled: false },
      { unlinkedHint: "Run `clerk link` to finish setup." },
    );

    expect(captured.err).toContain("Claimed application: `My Claimed App`");
    expect(captured.err).not.toContain("Claimed and linked");
    expect(captured.err).toContain(
      "This folder wasn't linked: disk full. Run `clerk link` to finish setup.",
    );
  });

  test("an unlinked claim without a hint prints no warning, for clerk link to link it", async () => {
    await report({
      status: "claimed",
      app,
      linked: false,
      linkError: "disk full",
      envPulled: false,
    });

    expect(captured.err).not.toContain("wasn't linked");
  });

  test("an unreadable env file names the file and the reason, and says to pull later", async () => {
    await report({
      status: "claimed",
      app,
      linked: true,
      envPulled: false,
      unreadableEnv: { file: ".env", reason: "EACCES: permission denied" },
    });

    expect(captured.err).toContain(
      "Couldn't read .env to check its publishable key (EACCES: permission denied), so this folder's keys weren't written. " +
        "Run `clerk env pull` once the file is fixed.",
    );
  });
});
