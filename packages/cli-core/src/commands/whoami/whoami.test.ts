import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit } from "effect";
import type { Profile } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { captureLog, captureUi, runCommand, withLogLevel } from "../../test/lib/effect.ts";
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

const runWhoami = Effect.fn("runWhoami")(function* (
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
    env: { CLERK_BACKEND_API_URL: BAPI_URL, CLERK_CONFIG_DIR: CONFIG_DIR, ...env },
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
  const exit = yield* runCommand(whoamiProgram({ ...options, cwd: CWD }), platform.layer, mode);
  return { exit, requests: platform.requests.map((r) => `${r.method} ${pathOf(r)}`) };
});

/** The `log.*` output of a test, with `ui.*` output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

/**
 * The error the global handler would receive for a failed run.
 */
const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit));

describe("whoami (Effect)", () => {
  describe("signed in", () => {
    it.effect("prints only the email on stdout, with the unlinked next steps", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami({}, { signedIn: true });

        expect(captured.out.trim()).toBe("alice@example.com");
        expect(captured.err).not.toContain("Linked to");
        expect(captured.err).toContain("to connect this directory to an application");
      }),
    );

    // OIDC only returns `email` under the `email` scope.
    it.effect("prints the user ID when the userinfo response has no email", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
          {},
          { signedIn: true, respond: (request) => noEmailUserInfo(request) ?? respondOk(request) },
        );

        expect(captured.out.trim()).toBe("user_123");
      }),
    );

    it.effect("names the linked application on stderr", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami({}, { signedIn: true, profiles: { [CWD]: linkedProfile } });

        expect(captured.out.trim()).toBe("alice@example.com");
        expect(captured.err).toContain("Linked to");
        expect(captured.err).toContain("MyApp (app_xxx)");
        expect(captured.err).toContain("to see your other applications");
      }),
    );

    it.effect("falls back to the app ID when the profile has no name", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
          {},
          { signedIn: true, profiles: { [CWD]: { ...linkedProfile, appName: undefined } } },
        );

        expect(captured.err).toContain("Linked to");
        expect(captured.err).toContain("app_xxx");
        expect(captured.err).not.toContain("MyApp");
      }),
    );

    it.effect("a config file that can't be parsed reads as unlinked", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { exit } = yield* runWhoami({}, { signedIn: true, configFile: "{not json" });

        expect(exit._tag).toBe("Success");
        expect(captured.out.trim()).toBe("alice@example.com");
        expect(captured.err).not.toContain("Linked to");
      }),
    );

    it.effect("warns when unlinked and the project holds a secret key", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
          {},
          { signedIn: true, project: { ".env.local": "CLERK_SECRET_KEY=sk_test_xxx\n" } },
        );

        expect(captured.err).toContain("isn't linked");
        expect(captured.err).toContain(".env.local");
        expect(captured.err).not.toContain("Linked to");
      }),
    );

    it.effect("warns when linked but an exported CLERK_SECRET_KEY overrides the profile", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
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
      }),
    );

    it.effect("a linked directory's env files don't trigger the override warning", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
          {},
          {
            signedIn: true,
            profiles: { [CWD]: linkedProfile },
            project: { ".env.local": "CLERK_SECRET_KEY=sk_test_xxx\n" },
          },
        );

        expect(captured.err).toContain("Linked to");
        expect(captured.err).not.toContain("overrides the linked application");
      }),
    );

    it.effect("a rejected access token reports an expired session", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { exit } = yield* runWhoami(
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
      }),
    );
  });

  describe("--json and agent mode", () => {
    it.effect("emits the linked details and no human output", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami({ json: true }, { signedIn: true, profiles: { [CWD]: linkedProfile } });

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
      }),
    );

    it.effect("sets linked to null when not linked", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami({ json: true }, { signedIn: true });

        expect(JSON.parse(captured.out)).toEqual({
          email: "alice@example.com",
          userId: "user_123",
          localSecretKeySource: null,
          linked: null,
        });
      }),
    );

    it.effect("leaves email out when the userinfo response has none", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
          { json: true },
          { signedIn: true, respond: (request) => noEmailUserInfo(request) ?? respondOk(request) },
        );

        expect(JSON.parse(captured.out)).toEqual({
          userId: "user_123",
          localSecretKeySource: null,
          linked: null,
        });
      }),
    );

    it.effect("normalizes missing optional fields to null", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
          { json: true },
          {
            signedIn: true,
            profiles: {
              [CWD]: {
                ...linkedProfile,
                appName: undefined,
                instances: { development: "ins_dev" },
              },
            },
          },
        );

        expect(JSON.parse(captured.out).linked).toMatchObject({
          appName: null,
          instances: { development: "ins_dev", production: null },
        });
      }),
    );

    it.effect("reports the override source when linked but overridden", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
          { json: true },
          {
            signedIn: true,
            profiles: { [CWD]: linkedProfile },
            env: { CLERK_SECRET_KEY: "sk_test_xxx" },
          },
        );

        expect(JSON.parse(captured.out).localSecretKeySource).toBe("CLERK_SECRET_KEY env var");
      }),
    );

    it.effect("agent mode emits JSON without --json", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami({}, { signedIn: true, profiles: { [CWD]: linkedProfile }, mode: "agent" });

        const payload = JSON.parse(captured.out);
        expect(payload.email).toBe("alice@example.com");
        expect(payload.linked.appId).toBe("app_xxx");
        expect(captured.err).not.toContain("Linked to");
      }),
    );
  });

  describe("signed out", () => {
    it.effect("no credentials and no keyless keys reports not logged in", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { exit, requests } = yield* runWhoami();

        const error = reportedFailureOf(exit);
        expect(error).toMatchObject({ kind: "cli", code: ERROR_CODE.AUTH_REQUIRED });
        expect(error.message).toMatch(/Not logged in/);
        expect(captured.out).toBe("");
        expect(requests).toEqual([]);
      }),
    );

    it.effect("stored credentials that aren't a session report an expired session", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runWhoami({}, { stored: "legacy-raw-token" });

        expect(reportedFailureOf(exit).message).toMatch(/Session expired/);
      }),
    );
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

    it.effect("reports the keyless instance when there is no account at all", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami({ json: true }, { project: keylessProject });

        expect(JSON.parse(captured.out)).toEqual({
          email: null,
          userId: null,
          linked: null,
          accountless: instance,
          keyless: instance,
        });
      }),
    );

    it.effect("reads the keys an SDK minted for itself", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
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
      }),
    );

    it.effect("authenticates the instance lookup with the local secret key", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = fakePlatform({
          env: { CLERK_BACKEND_API_URL: BAPI_URL, CLERK_CONFIG_DIR: CONFIG_DIR },
          files: { [`${CWD}/.env.local`]: KEYLESS_ENV_LOCAL },
          respond: respondOk,
          spawn: notARepo,
        });
        yield* runCommand(whoamiProgram({ json: true, cwd: CWD }), platform.layer);

        const lookup = platform.requests.find((r) => pathOf(r) === "/v1/instance");
        expect(lookup?.url).toBe(`${BAPI_URL}/v1/instance`);
        expect(lookup?.headers.authorization).toBe("Bearer sk_test_keyless");
      }),
    );

    it.effect("a matching key pair is not flagged", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
          { json: true },
          {
            project: {
              ".env.local": `CLERK_SECRET_KEY=sk_test_keyless\nCLERK_PUBLISHABLE_KEY=${PK_FOR_KEYLESS_APP}\n`,
            },
          },
        );

        expect(JSON.parse(captured.out).accountless.publishableKeyMismatch).toBe(false);
        expect(captured.err).not.toContain("doesn't belong");
      }),
    );

    it.effect(
      "warns and flags the payload when the publishable key belongs to a different app",
      () =>
        Effect.gen(function* () {
          const captured = yield* output;
          const otherApp = `pk_test_${Buffer.from("other-app.clerk.accounts.dev$").toString("base64")}`;
          yield* runWhoami(
            { json: true },
            {
              project: {
                ".env.local": `CLERK_SECRET_KEY=sk_test_keyless\nCLERK_PUBLISHABLE_KEY=${otherApp}\n`,
              },
            },
          );

          expect(JSON.parse(captured.out).accountless.publishableKeyMismatch).toBe(true);
          expect(captured.err).toContain("doesn't belong to this secret key's application");
        }),
    );

    it.effect("a failed pairing check doesn't block reporting the identity", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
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
      }),
    );

    it.effect("a /v1/domains body it can't read doesn't block reporting the identity", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* withLogLevel("debug");
        yield* runWhoami(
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
      }),
    );

    it.effect.each<readonly [string, object | string, object]>([
      [
        "fields of the wrong type pass through",
        { id: 7, environment_type: "development" },
        { instanceId: 7, environmentType: "development" },
      ],
      ["a body that isn't JSON names nothing", "oops", { instanceId: null, environmentType: null }],
    ])("/v1/instance: %s", ([, body, expected]) =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami(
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
      }),
    );

    it.effect("a null /v1/instance body fails reading it", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { exit } = yield* runWhoami(
          { json: true },
          {
            project: keylessProject,
            respond: (request) =>
              pathOf(request) === "/v1/instance" ? jsonResponse(null) : respondOk(request),
          },
        );

        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(TypeError);
        expect(captured.out).toBe("");
      }),
    );

    it.effect("no pairing check runs without a local publishable key", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { requests } = yield* runWhoami(
          { json: true },
          { project: { ".env.local": "CLERK_SECRET_KEY=sk_test_keyless\n" } },
        );

        expect(requests).toEqual(["GET /v1/instance"]);
        expect(JSON.parse(captured.out).accountless).toMatchObject({
          publishableKey: null,
          publishableKeyMismatch: false,
        });
      }),
    );

    it.effect("a rejected secret key names the key's source", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runWhoami(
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
      }),
    );

    it.effect("falls back to keyless when the stored session can no longer be refreshed", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { requests } = yield* runWhoami(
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
      }),
    );

    it.effect("an unrefreshable session with no keyless keys reports an expired session", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runWhoami(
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
      }),
    );

    it.effect("human output names the instance and where its key came from", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runWhoami({}, { project: keylessProject });

        expect(captured.out.trim()).toBe("ins_keyless_1");
        expect(captured.err).toContain("unclaimed accountless application");
        expect(captured.err).toContain(".env.local");
        expect(captured.err).toContain("to open this application's claim link");
      }),
    );

    it.effect("a linked directory never takes the keyless path", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runWhoami(
          {},
          { profiles: { [CWD]: linkedProfile }, project: keylessProject },
        );

        expect(reportedFailureOf(exit).message).toMatch(/Not logged in/);
      }),
    );
  });
});
