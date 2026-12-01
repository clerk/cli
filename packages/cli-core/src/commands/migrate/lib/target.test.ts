import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { EXIT_CODE } from "../../../startup/errors.ts";
import { toFailure } from "../../../lib/errors.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  SESSION_KEYCHAIN_KEY,
  storedSession,
  type FakePlatformOptions,
} from "../../../test/lib/platform.ts";
import { captureLog, withLogLevel } from "../../../test/lib/effect.ts";
import { drive } from "../test-helpers.ts";
import {
  describeTarget,
  fetchInstanceIdentity,
  printTarget,
  resolveClerkTarget,
  type TargetOptions,
} from "./target.ts";

const CWD = "/project";
const BAPI_URL = "https://api.clerk.test";

const platformWith = (options: Partial<FakePlatformOptions> = {}) =>
  fakePlatform({
    spawn: notARepo,
    ...options,
    env: { CLERK_CONFIG_DIR: "/fake-clerk", CLERK_BACKEND_API_URL: BAPI_URL, ...options.env },
  });

describe("printTarget", () => {
  it.effect.each([
    [
      "a linked app",
      {
        env: "production",
        appId: "app_1",
        appLabel: "My App",
        instanceId: "ins_1",
        keySource: "linked profile",
      },
      "Target: My App (app_1), production instance ins_1",
      "Key from: linked profile",
    ],
    [
      "a bare --secret-key",
      { env: "development", instanceId: "ins_2", keySource: "--secret-key" },
      "Target: development instance ins_2",
      "Key from: --secret-key",
    ],
    [
      "an exported CLERK_SECRET_KEY",
      { env: "development", instanceId: "ins_3", keySource: "CLERK_SECRET_KEY env var" },
      "Target: development instance ins_3",
      "Key from: CLERK_SECRET_KEY env var",
    ],
  ] as const)("names %s", ([, target, first, second]) =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* drive(printTarget(target), platformWith().layer);
      const lines = Bun.stripANSI(captured.err).split("\n");
      expect(lines).toEqual([first, second]);
    }),
  );

  it.effect("prints no escape codes for an agent", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* drive(
        printTarget({ env: "development", instanceId: "ins_2", keySource: "--secret-key" }),
        platformWith().layer,
        { mode: "agent" },
      );
      expect(captured.err).toBe("Target: development instance ins_2\nKey from: --secret-key");
    }),
  );

  it.effect("names an export's source platform", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* drive(printTarget({ platform: "auth0" }), platformWith().layer);
      expect(captured.err).toBe("Source: auth0");
    }),
  );

  it.effect("names the Clerk instance a Clerk export reads", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* drive(
        printTarget({ platform: "clerk", env: "production", instanceId: "ins_9" }),
        platformWith().layer,
      );
      expect(Bun.stripANSI(captured.err)).toBe("Source: Clerk, production instance ins_9");
    }),
  );
});

describe("describeTarget", () => {
  it("is one line for a list", () => {
    expect(describeTarget({ appLabel: "My App", env: "development", instanceId: "ins_1" })).toBe(
      "My App (development, ins_1)",
    );
    expect(describeTarget({ platform: "auth0" })).toBe("auth0");
  });
});

describe("fetchInstanceIdentity", () => {
  const identityOf = (secretKey: string, respond: () => Response) =>
    Effect.gen(function* () {
      const platform = platformWith({ respond });
      return { exit: yield* drive(fetchInstanceIdentity(secretKey), platform.layer), platform };
    });

  it.effect("reads the instance behind the key", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit } = yield* identityOf("sk_live_x", () =>
        jsonResponse({ object: "instance", id: "ins_7", environment_type: "production" }),
      );

      expect(exit).toEqual(Exit.succeed({ instanceId: "ins_7", env: "production" }));
    }),
  );

  // Absent means Clerk did not say (an API that predates the field), which is
  // not the same as `null`, no limit.
  it.effect.each([
    [100, { maxAllowedUsers: 100 }],
    [null, { maxAllowedUsers: null }],
    [undefined, {}],
    ["100", {}],
    [-1, {}],
  ] as const)("reads max_allowed_users %p", ([maxAllowedUsers, expected]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit } = yield* identityOf("sk_test_x", () =>
        jsonResponse({
          id: "ins_7",
          environment_type: "development",
          ...(maxAllowedUsers === undefined ? {} : { max_allowed_users: maxAllowedUsers }),
        }),
      );

      expect(exit).toEqual(Exit.succeed({ instanceId: "ins_7", env: "development", ...expected }));
    }),
  );

  it.effect("retries a 429 rather than falling back", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let calls = 0;
      const { exit } = yield* identityOf("sk_test_x", () =>
        ++calls === 1
          ? new Response("{}", { status: 429, headers: { "retry-after": "1" } })
          : jsonResponse({ id: "ins_7", environment_type: "development" }),
      );

      expect(exit).toEqual(Exit.succeed({ instanceId: "ins_7", env: "development" }));
      expect(calls).toBe(2);
    }),
  );

  // The same key always addresses the same instance, so a hash still tells two
  // instances apart when the API cannot say.
  it.effect("falls back to a stable hash of the key when the instance cannot be read", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const failing = () => new Response("nope", { status: 500 });

      const first = (yield* identityOf("sk_test_a", failing)).exit;
      const again = (yield* identityOf("sk_test_a", failing)).exit;
      const other = (yield* identityOf("sk_test_b", failing)).exit;

      if (!Exit.isSuccess(first) || !Exit.isSuccess(other)) throw new Error("expected a success");
      expect(first.value.instanceId).toMatch(/^key_[0-9a-f]{16}$/);
      expect(first.value.env).toBe("development");
      expect(again).toEqual(first);
      expect(other.value.instanceId).not.toBe(first.value.instanceId);
    }),
  );

  it.effect.each([
    ["null", () => jsonResponse(null), true],
    ["not JSON", () => new Response("oops"), false],
  ] as const)("falls back to the key's hash when the instance body is %s", ([, respond, logged]) =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("debug");
      const { exit } = yield* identityOf("sk_test_a", respond);

      if (!Exit.isSuccess(exit)) throw new Error("expected a success");
      expect(exit.value.instanceId).toMatch(/^key_[0-9a-f]{16}$/);
      expect(captured.err.includes("migrate: could not read the instance behind the key")).toBe(
        logged,
      );
    }),
  );

  const refusedBy = (respond: () => Response) =>
    drive(
      fetchInstanceIdentity("sk_test_bad", "--secret-key"),
      platformWith({ respond }).layer,
    ).pipe(
      Effect.map(
        (exit) =>
          toFailure(failureOf(exit)) as {
            kind: string;
            code?: string;
            message: string;
            exitCode?: number;
            docsUrl?: string;
            examples?: unknown;
          },
      ),
    );

  // A stand-in would send the import's run checks after an instance that
  // does not matter, with advice that leads back to the same refusal.
  it.effect("fails with Clerk's error for a key Clerk refuses", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const failure = yield* refusedBy(() =>
        jsonResponse(
          {
            errors: [
              {
                code: "clerk_key_invalid",
                message: "Secret Key invalid",
                long_message: "The provided Clerk Secret Key is invalid.",
              },
            ],
          },
          401,
        ),
      );

      // As main's `CliError` with `AUTH_REQUIRED`: exit 1, no docs or examples.
      expect(failure).toEqual({
        kind: "cli",
        code: "auth_required",
        exitCode: 1,
        message:
          "Clerk rejected the secret key from --secret-key (401): The provided Clerk Secret Key is invalid.\n" +
          "Check the key, or copy a new one from the API keys page in the Clerk Dashboard.",
      });
    }),
  );

  // A proxy's page, not Clerk's JSON: its markup says nothing worth printing.
  it.effect("words a 401 with an HTML body by its status", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const failure = yield* refusedBy(
        () => new Response("<html><body>401 Authorization Required</body></html>", { status: 401 }),
      );

      expect(failure.message).toContain("Clerk returned HTTP 401 with no error details");
      expect(failure.message).not.toContain("<html>");
    }),
  );
});

const targetOf = (options: Omit<TargetOptions, "cwd">, platform = platformWith()) =>
  drive(
    resolveClerkTarget({ ...options, cwd: CWD }).pipe(Effect.map(({ target }) => target)),
    platform.layer,
  );

describe("resolveClerkTarget --instance", () => {
  const production = () => jsonResponse({ id: "ins_prod", environment_type: "production" });

  // An exported production key would otherwise win over `--instance dev`
  // without a word, and the import would write to production.
  it.effect.each([
    ["an exported key", { instance: "dev" }, "sk_live_x"],
    ["--secret-key", { instance: "dev", secretKey: "sk_live_x" }, undefined],
    ["--secret-key, with a literal ID", { instance: "ins_dev", secretKey: "sk_live_x" }, undefined],
  ] as const)("refuses %s that addresses another instance", ([, options, envKey]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* targetOf(
        options,
        platformWith({
          respond: production,
          ...(envKey ? { env: { CLERK_SECRET_KEY: envKey } } : {}),
        }),
      );

      const error = toFailure(failureOf(exit)) as { exitCode?: number; message: string };
      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain("does not match the key");
    }),
  );

  it.effect("says a literal --instance could not be verified when the lookup fails", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* targetOf(
        { instance: "ins_prod", secretKey: "sk_live_x" },
        platformWith({ respond: () => new Response("nope", { status: 500 }) }),
      );

      const error = toFailure(failureOf(exit)) as { exitCode?: number; message: string };
      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain("Could not verify");
      expect(error.message).not.toContain("does not match");
    }),
  );

  it.effect.each([["prod"], ["production"], ["ins_prod"]] as const)(
    "accepts --instance %s",
    ([instance]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const exit = yield* targetOf(
          { instance, secretKey: "sk_live_x" },
          platformWith({ respond: production }),
        );

        expect(Exit.isSuccess(exit) && exit.value.instanceId).toBe("ins_prod");
      }),
  );
});

describe("resolveClerkTarget key source", () => {
  const development = () => jsonResponse({ id: "ins_1", environment_type: "development" });

  // A key in `.env` may be any app's, an account's included.
  it.effect("names a key from .env by its file, not as an accountless app", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* targetOf(
        {},
        platformWith({
          respond: development,
          files: { [`${CWD}/.env`]: "CLERK_SECRET_KEY=sk_test_x\n" },
        }),
      );

      expect(Exit.isSuccess(exit) && exit.value.keySource).toBe(".env");
      expect(Exit.isSuccess(exit) && exit.value.appLabel).toBeUndefined();
    }),
  );

  it.effect("names the SDK's own keyless file as an accountless app", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* targetOf(
        {},
        platformWith({
          respond: development,
          files: {
            [`${CWD}/.clerk/.tmp/keyless.json`]: JSON.stringify({
              secretKey: "sk_test_x",
              publishableKey: "pk_test_x",
            }),
          },
        }),
      );

      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        keySource: "accountless app (.clerk/.tmp/keyless.json)",
        appLabel: "accountless app",
      });
    }),
  );
});

const PLAPI_URL = "https://plapi.test";

/**
 * A signed-in platform whose Platform API holds `app`, and whose
 * `GET /v1/instance` fails.
 */
const withApp = (app: Record<string, unknown>, options: Partial<FakePlatformOptions> = {}) =>
  platformWith({
    keychain: { [SESSION_KEYCHAIN_KEY]: storedSession() },
    respond: (request) => {
      const url = new URL(request.url);
      if (
        url.origin === PLAPI_URL &&
        url.pathname === `/v1/platform/applications/${String(app.application_id)}`
      ) {
        return jsonResponse(app);
      }
      return new Response("nope", { status: 500 });
    },
    ...options,
    env: { CLERK_PLATFORM_API_URL: PLAPI_URL, ...options.env },
  });

// The profile names the instance; a stand-in would leave `runs` nothing it
// can pass back with `--instance`.
describe("resolveClerkTarget from a linked profile while GET /v1/instance fails", () => {
  const app = {
    application_id: "app_1",
    name: "My App",
    instances: [
      {
        instance_id: "ins_prod",
        environment_type: "production",
        publishable_key: "pk_live_x",
        secret_key: "sk_live_x",
      },
    ],
  };
  const linked = () =>
    withApp(app, {
      files: {
        "/fake-clerk/config.json": JSON.stringify({
          profiles: {
            [CWD]: {
              workspaceId: "org_1",
              appId: "app_1",
              appName: "My App",
              instances: { development: "ins_dev", production: "ins_prod" },
            },
          },
        }),
      },
    });

  it.effect("records the profile's instance", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* targetOf({ instance: "prod" }, linked());
      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        instanceId: "ins_prod",
        env: "production",
        keySource: "linked profile",
      });
    }),
  );

  // The profile labels a literal ID with itself, which is no environment,
  // and the key prefix would only guess one: a staging key is `sk_live_`.
  it.effect("records the environment as unknown for a literal --instance", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* targetOf({ instance: "ins_prod" }, linked());
      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        instanceId: "ins_prod",
        env: "unknown",
      });
    }),
  );
});

// A stand-in is no ID `--app --instance` can resolve again, so a run recorded
// under one would suggest commands that fail, or reach another instance.
describe("resolveClerkTarget --app", () => {
  it.effect("records the instance the Platform API named when GET /v1/instance fails", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* targetOf(
        { app: "app_123", instance: "ins_staging" },
        withApp({
          application_id: "app_123",
          name: "My App",
          instances: [
            {
              instance_id: "ins_staging",
              environment_type: "staging",
              publishable_key: "pk_test_x",
              secret_key: "sk_test_x",
            },
          ],
        }),
      );
      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        instanceId: "ins_staging",
        env: "staging",
        keySource: "--app",
      });
    }),
  );
});
