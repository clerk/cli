import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Cause, Exit } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import { _setConfigDir, type Profile } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { setLogLevel } from "../../startup/log.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  asApiFailure,
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../../test/lib/platform.ts";
import { captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import { whoamiProgram } from "./whoami.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const BAPI_URL = "https://test-bapi.clerk.com";

const linkedProfile: Profile = {
  workspaceId: "ws_123",
  appId: "app_xxx",
  appName: "MyApp",
  instances: { development: "ins_dev_xxx", production: "ins_prod_xxx" },
};

const KEYLESS_ENV_LOCAL =
  "CLERK_SECRET_KEY=sk_test_keyless\nCLERK_PUBLISHABLE_KEY=pk_test_keyless\n";

/** A publishable key whose Frontend API host is `keyless-app.clerk.accounts.dev`. */
const PK_FOR_KEYLESS_APP = `pk_test_${Buffer.from("keyless-app.clerk.accounts.dev$").toString("base64")}`;

const pathOf = (request: RecordedRequest) => new URL(request.url).pathname;

interface RunOptions {
  /** Whether a valid OAuth session is stored. */
  readonly signedIn?: boolean;
  /** A raw stored keychain value, overriding `signedIn`. */
  readonly stored?: string;
  readonly profiles?: Record<string, Profile>;
  /** Raw config file contents, overriding `profiles`. */
  readonly configFile?: string;
  /** Project files keyed by path relative to the project directory. */
  readonly project?: Record<string, string>;
  readonly env?: Record<string, string>;
  readonly respond?: (request: RecordedRequest) => Response | undefined;
  readonly mode?: "human" | "agent";
}

/** The account and keyless endpoints, answering for a working setup. */
const respondOk = (request: RecordedRequest) => {
  switch (pathOf(request)) {
    case "/oauth/userinfo":
      return jsonResponse({ sub: "user_123", email: "alice@example.com" });
    case "/v1/instance":
      return jsonResponse({ id: "ins_keyless_1", environment_type: "development" });
    case "/v1/domains":
      return jsonResponse({
        data: [{ frontend_api_url: "https://keyless-app.clerk.accounts.dev" }],
      });
  }
  return undefined;
};

/** A userinfo response carrying only `sub`. */
const noEmailUserInfo = (request: RecordedRequest) =>
  pathOf(request) === "/oauth/userinfo" ? jsonResponse({ sub: "user_123" }) : undefined;

async function runWhoami(
  options: { json?: boolean } = {},
  {
    signedIn = false,
    stored,
    profiles,
    configFile = profiles && JSON.stringify({ profiles }),
    project = {},
    env = {},
    respond = respondOk,
    mode = "human",
  }: RunOptions = {},
) {
  const storedValue = stored ?? (signedIn ? storedSession() : undefined);
  const platform = fakePlatform({
    env: { CLERK_BACKEND_API_URL: BAPI_URL, ...env },
    keychain: storedValue === undefined ? {} : { [SESSION_KEYCHAIN_KEY]: storedValue },
    files: {
      ...(configFile !== undefined && { [CONFIG_PATH]: configFile }),
      ...Object.fromEntries(
        Object.entries(project).map(([path, contents]) => [`${CWD}/${path}`, contents]),
      ),
    },
    respond,
    spawn: notARepo,
  });
  const exit = await runCommandEffect(
    whoamiProgram({ ...options, cwd: CWD }),
    platform.layer,
    mode,
  );
  return { exit, requests: platform.requests.map((r) => `${r.method} ${pathOf(r)}`) };
}

/**
 * The error the global handler would receive for a failed run.
 */
const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit));

describe("whoami (Effect)", () => {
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

  describe("signed in", () => {
    test("prints only the email on stdout, with the unlinked next steps", async () => {
      await runWhoami({}, { signedIn: true });

      expect(captured.out.trim()).toBe("alice@example.com");
      expect(captured.err).not.toContain("Linked to");
      expect(captured.err).toContain("to connect this directory to an application");
    });

    // OIDC only returns `email` under the `email` scope.
    test("prints the user ID when the userinfo response has no email", async () => {
      await runWhoami(
        {},
        { signedIn: true, respond: (request) => noEmailUserInfo(request) ?? respondOk(request) },
      );

      expect(captured.out.trim()).toBe("user_123");
    });

    test("names the linked application on stderr", async () => {
      await runWhoami({}, { signedIn: true, profiles: { [CWD]: linkedProfile } });

      expect(captured.out.trim()).toBe("alice@example.com");
      expect(captured.err).toContain("Linked to");
      expect(captured.err).toContain("MyApp (app_xxx)");
      expect(captured.err).toContain("to see your other applications");
    });

    test("falls back to the app ID when the profile has no name", async () => {
      await runWhoami(
        {},
        { signedIn: true, profiles: { [CWD]: { ...linkedProfile, appName: undefined } } },
      );

      expect(captured.err).toContain("Linked to");
      expect(captured.err).toContain("app_xxx");
      expect(captured.err).not.toContain("MyApp");
    });

    test("a config file that can't be parsed reads as unlinked", async () => {
      const { exit } = await runWhoami({}, { signedIn: true, configFile: "{not json" });

      expect(exit._tag).toBe("Success");
      expect(captured.out.trim()).toBe("alice@example.com");
      expect(captured.err).not.toContain("Linked to");
    });

    test("warns when unlinked and the project holds a secret key", async () => {
      await runWhoami(
        {},
        { signedIn: true, project: { ".env.local": "CLERK_SECRET_KEY=sk_test_xxx\n" } },
      );

      expect(captured.err).toContain("isn't linked");
      expect(captured.err).toContain(".env.local");
      expect(captured.err).not.toContain("Linked to");
    });

    test("warns when linked but an exported CLERK_SECRET_KEY overrides the profile", async () => {
      await runWhoami(
        {},
        {
          signedIn: true,
          profiles: { [CWD]: linkedProfile },
          env: { CLERK_SECRET_KEY: "sk_test_xxx" },
        },
      );

      expect(captured.err).toContain("Linked to");
      expect(captured.err).toContain("overrides the linked application");
      expect(captured.err).toContain("CLERK_SECRET_KEY env var");
    });

    test("a linked directory's env files don't trigger the override warning", async () => {
      await runWhoami(
        {},
        {
          signedIn: true,
          profiles: { [CWD]: linkedProfile },
          project: { ".env.local": "CLERK_SECRET_KEY=sk_test_xxx\n" },
        },
      );

      expect(captured.err).toContain("Linked to");
      expect(captured.err).not.toContain("overrides the linked application");
    });

    test("a rejected access token reports an expired session", async () => {
      const { exit } = await runWhoami(
        {},
        {
          signedIn: true,
          respond: (request) =>
            pathOf(request) === "/oauth/userinfo"
              ? new Response("unauthorized", { status: 401 })
              : undefined,
        },
      );

      const error = reportedFailureOf(exit);
      expect(error).toMatchObject({ kind: "cli", code: ERROR_CODE.AUTH_REQUIRED });
      expect(error.message).toMatch(/Session expired/);
      expect(captured.out).toBe("");
    });
  });

  describe("--json and agent mode", () => {
    test("emits the linked details and no human output", async () => {
      await runWhoami({ json: true }, { signedIn: true, profiles: { [CWD]: linkedProfile } });

      expect(JSON.parse(captured.out)).toEqual({
        email: "alice@example.com",
        userId: "user_123",
        localSecretKeySource: null,
        linked: {
          appId: "app_xxx",
          appName: "MyApp",
          instances: { development: "ins_dev_xxx", production: "ins_prod_xxx" },
          resolvedVia: "directory",
          path: CWD,
        },
      });
      expect(captured.err).not.toContain("→");
      expect(captured.err).not.toContain("Linked to");
    });

    test("sets linked to null when not linked", async () => {
      await runWhoami({ json: true }, { signedIn: true });

      expect(JSON.parse(captured.out)).toEqual({
        email: "alice@example.com",
        userId: "user_123",
        localSecretKeySource: null,
        linked: null,
      });
    });

    test("leaves email out when the userinfo response has none", async () => {
      await runWhoami(
        { json: true },
        { signedIn: true, respond: (request) => noEmailUserInfo(request) ?? respondOk(request) },
      );

      expect(JSON.parse(captured.out)).toEqual({
        userId: "user_123",
        localSecretKeySource: null,
        linked: null,
      });
    });

    test("normalizes missing optional fields to null", async () => {
      await runWhoami(
        { json: true },
        {
          signedIn: true,
          profiles: {
            [CWD]: { ...linkedProfile, appName: undefined, instances: { development: "ins_dev" } },
          },
        },
      );

      expect(JSON.parse(captured.out).linked).toMatchObject({
        appName: null,
        instances: { development: "ins_dev", production: null },
      });
    });

    test("reports the override source when linked but overridden", async () => {
      await runWhoami(
        { json: true },
        {
          signedIn: true,
          profiles: { [CWD]: linkedProfile },
          env: { CLERK_SECRET_KEY: "sk_test_xxx" },
        },
      );

      expect(JSON.parse(captured.out).localSecretKeySource).toBe("CLERK_SECRET_KEY env var");
    });

    test("agent mode emits JSON without --json", async () => {
      await runWhoami({}, { signedIn: true, profiles: { [CWD]: linkedProfile }, mode: "agent" });

      const payload = JSON.parse(captured.out);
      expect(payload.email).toBe("alice@example.com");
      expect(payload.linked.appId).toBe("app_xxx");
      expect(captured.err).not.toContain("Linked to");
    });
  });

  describe("signed out", () => {
    test("no credentials and no keyless keys reports not logged in", async () => {
      const { exit, requests } = await runWhoami();

      const error = reportedFailureOf(exit);
      expect(error).toMatchObject({ kind: "cli", code: ERROR_CODE.AUTH_REQUIRED });
      expect(error.message).toMatch(/Not logged in/);
      expect(captured.out).toBe("");
      expect(requests).toEqual([]);
    });

    test("stored credentials that aren't a session report an expired session", async () => {
      const { exit } = await runWhoami({}, { stored: "legacy-raw-token" });

      expect(reportedFailureOf(exit).message).toMatch(/Session expired/);
    });
  });

  describe("keyless", () => {
    const keylessProject = { ".env.local": KEYLESS_ENV_LOCAL };
    const instance = {
      instanceId: "ins_keyless_1",
      environmentType: "development",
      publishableKey: "pk_test_keyless",
      publishableKeyMismatch: false,
      keySource: ".env.local",
    };

    test("reports the keyless instance when there is no account at all", async () => {
      await runWhoami({ json: true }, { project: keylessProject });

      expect(JSON.parse(captured.out)).toEqual({
        email: null,
        userId: null,
        linked: null,
        accountless: instance,
        keyless: instance,
      });
    });

    test("reads the keys an SDK minted for itself", async () => {
      await runWhoami(
        { json: true },
        {
          project: {
            ".clerk/.tmp/keyless.json": JSON.stringify({
              secretKey: "sk_test_sdk",
              publishableKey: "pk_test_sdk",
            }),
          },
        },
      );

      expect(JSON.parse(captured.out).accountless).toMatchObject({
        instanceId: "ins_keyless_1",
        publishableKey: "pk_test_sdk",
        keySource: ".clerk/.tmp/keyless.json",
      });
    });

    test("authenticates the instance lookup with the local secret key", async () => {
      const platform = fakePlatform({
        env: { CLERK_BACKEND_API_URL: BAPI_URL },
        files: { [`${CWD}/.env.local`]: KEYLESS_ENV_LOCAL },
        respond: respondOk,
        spawn: notARepo,
      });
      await runCommandEffect(whoamiProgram({ json: true, cwd: CWD }), platform.layer, "human");

      const lookup = platform.requests.find((r) => pathOf(r) === "/v1/instance");
      expect(lookup?.url).toBe(`${BAPI_URL}/v1/instance`);
      expect(lookup?.headers.authorization).toBe("Bearer sk_test_keyless");
    });

    test("a matching key pair is not flagged", async () => {
      await runWhoami(
        { json: true },
        {
          project: {
            ".env.local": `CLERK_SECRET_KEY=sk_test_keyless\nCLERK_PUBLISHABLE_KEY=${PK_FOR_KEYLESS_APP}\n`,
          },
        },
      );

      expect(JSON.parse(captured.out).accountless.publishableKeyMismatch).toBe(false);
      expect(captured.err).not.toContain("doesn't belong");
    });

    test("warns and flags the payload when the publishable key belongs to a different app", async () => {
      const otherApp = `pk_test_${Buffer.from("other-app.clerk.accounts.dev$").toString("base64")}`;
      await runWhoami(
        { json: true },
        {
          project: {
            ".env.local": `CLERK_SECRET_KEY=sk_test_keyless\nCLERK_PUBLISHABLE_KEY=${otherApp}\n`,
          },
        },
      );

      expect(JSON.parse(captured.out).accountless.publishableKeyMismatch).toBe(true);
      expect(captured.err).toContain("doesn't belong to this secret key's application");
    });

    test("a failed pairing check doesn't block reporting the identity", async () => {
      await runWhoami(
        { json: true },
        {
          project: {
            ".env.local": `CLERK_SECRET_KEY=sk_test_keyless\nCLERK_PUBLISHABLE_KEY=${PK_FOR_KEYLESS_APP}\n`,
          },
          respond: (request) =>
            pathOf(request) === "/v1/domains"
              ? new Response("unavailable", { status: 503 })
              : respondOk(request),
        },
      );

      expect(JSON.parse(captured.out).accountless).toMatchObject({
        instanceId: "ins_keyless_1",
        publishableKeyMismatch: false,
      });
    });

    test("a /v1/domains body it can't read doesn't block reporting the identity", async () => {
      setLogLevel("debug");
      await runWhoami(
        { json: true },
        {
          project: {
            ".env.local": `CLERK_SECRET_KEY=sk_test_keyless\nCLERK_PUBLISHABLE_KEY=${PK_FOR_KEYLESS_APP}\n`,
          },
          respond: (request) =>
            pathOf(request) === "/v1/domains" ? jsonResponse(null) : respondOk(request),
        },
      );

      expect(JSON.parse(captured.out).accountless).toMatchObject({
        instanceId: "ins_keyless_1",
        publishableKeyMismatch: false,
      });
      expect(captured.err).toContain("whoami: key pairing check failed (");
    });

    test.each([
      [
        "fields of the wrong type pass through",
        { id: 7, environment_type: "development" },
        { instanceId: 7, environmentType: "development" },
      ],
      ["a body that isn't JSON names nothing", "oops", { instanceId: null, environmentType: null }],
    ])("/v1/instance: %s", async (_, body, expected) => {
      await runWhoami(
        { json: true },
        {
          project: keylessProject,
          respond: (request) =>
            pathOf(request) === "/v1/instance"
              ? typeof body === "string"
                ? new Response(body)
                : jsonResponse(body)
              : respondOk(request),
        },
      );

      expect(JSON.parse(captured.out).accountless).toMatchObject(expected);
    });

    test("a null /v1/instance body fails reading it", async () => {
      const { exit } = await runWhoami(
        { json: true },
        {
          project: keylessProject,
          respond: (request) =>
            pathOf(request) === "/v1/instance" ? jsonResponse(null) : respondOk(request),
        },
      );

      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(TypeError);
      expect(captured.out).toBe("");
    });

    test("no pairing check runs without a local publishable key", async () => {
      const { requests } = await runWhoami(
        { json: true },
        { project: { ".env.local": "CLERK_SECRET_KEY=sk_test_keyless\n" } },
      );

      expect(requests).toEqual(["GET /v1/instance"]);
      expect(JSON.parse(captured.out).accountless).toMatchObject({
        publishableKey: null,
        publishableKeyMismatch: false,
      });
    });

    test("a rejected secret key names the key's source", async () => {
      const { exit } = await runWhoami(
        { json: true },
        {
          project: keylessProject,
          respond: (request) =>
            pathOf(request) === "/v1/instance"
              ? jsonResponse({ errors: [{ message: "invalid key" }] }, 401)
              : undefined,
        },
      );

      const error = reportedFailureOf(exit);
      expect(asApiFailure(error).context).toBe(
        "Failed to read the accountless secret key from `.env.local`",
      );
    });

    test("falls back to keyless when the stored session can no longer be refreshed", async () => {
      const { requests } = await runWhoami(
        { json: true },
        {
          stored: JSON.stringify({
            accessToken: "oat_expired",
            refreshToken: "ort_spent",
            expiresAt: -1,
            tokenType: "Bearer",
          }),
          project: keylessProject,
          respond: (request) =>
            pathOf(request) === "/oauth/token"
              ? new Response('{"error":"invalid_request"}', { status: 400 })
              : respondOk(request),
        },
      );

      expect(JSON.parse(captured.out)).toMatchObject({
        email: null,
        accountless: { instanceId: "ins_keyless_1" },
      });
      expect(requests).not.toContain("GET /oauth/userinfo");
    });

    test("an unrefreshable session with no keyless keys reports an expired session", async () => {
      const { exit } = await runWhoami(
        {},
        {
          stored: JSON.stringify({
            accessToken: "oat_expired",
            refreshToken: "ort_spent",
            expiresAt: -1,
            tokenType: "Bearer",
          }),
          respond: (request) =>
            pathOf(request) === "/oauth/token"
              ? new Response('{"error":"invalid_request"}', { status: 400 })
              : undefined,
        },
      );

      expect(reportedFailureOf(exit).message).toMatch(/Session expired/);
    });

    test("human output names the instance and where its key came from", async () => {
      await runWhoami({}, { project: keylessProject });

      expect(captured.out.trim()).toBe("ins_keyless_1");
      expect(captured.err).toContain("unclaimed accountless application");
      expect(captured.err).toContain(".env.local");
      expect(captured.err).toContain("to open this application's claim link");
    });

    test("a linked directory never takes the keyless path", async () => {
      const { exit } = await runWhoami(
        {},
        { profiles: { [CWD]: linkedProfile }, project: keylessProject },
      );

      expect(reportedFailureOf(exit).message).toMatch(/Not logged in/);
    });
  });
});
