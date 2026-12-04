import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Option } from "effect";
import { captureLog, forceMode, runCommand } from "../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  notARepo,
  type RecordedRequest,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../test/lib/platform.ts";
import type { Profile } from "../startup/config.ts";
import { BapiRequestError, toFailure } from "./errors.ts";
import {
  findLocalPublishableKey,
  findLocalSecretKey,
  hasKeyPairMismatch,
  resolveInstanceTarget,
  resolveKeylessTarget,
} from "./keyless-target.ts";
import type { MainServices } from "./runtime.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const SECRET_KEY = "sk_test_keyless";

const profile: Profile = {
  workspaceId: "org_1",
  appId: "app_1",
  appName: "My SaaS App",
  instances: { development: "ins_dev", production: "ins_prod" },
};

const APPLICATION = {
  application_id: "app_2",
  name: "Other App",
  instances: [
    {
      instance_id: "ins_other",
      environment_type: "development",
      publishable_key: "pk_test_other",
    },
  ],
};

const NOT_LINKED_WARNING = "This directory isn't linked to an application";

interface Scenario extends FakePlatformOptions {
  readonly profiles?: Record<string, Profile>;
  readonly envFile?: string;
}

/**
 * Resolves the target over a fake platform, with the log captured. Returns
 * the exit, the HTTP requests made and the captured log.
 */
const resolve = Effect.fn("resolve")(function* (
  options: { app?: string; instance?: string } = {},
  { profiles = {}, envFile, files = {}, env, ...rest }: Scenario = {},
) {
  const captured = yield* captureLog;
  const platform = fakePlatform({
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, ...env },
    files: {
      [CONFIG_PATH]: JSON.stringify({ profiles }),
      ...(envFile !== undefined && { [`${CWD}/.env`]: envFile }),
      ...files,
    },
    spawn: notARepo,
    respond: (request) =>
      new URL(request.url).pathname === "/v1/platform/applications/app_2"
        ? jsonResponse(APPLICATION)
        : undefined,
    ...rest,
  });
  // `toFailure` reads the mode as the handler would after a human run.
  yield* forceMode("human");
  const exit = yield* runCommand(resolveInstanceTarget({ ...options, cwd: CWD }), platform.layer);
  return { exit, requests: platform.requests, captured };
});

const targetOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isFailure(exit)) throw new Error(`program failed: ${String(exit.cause)}`);
  return exit.value;
};

describe("resolveInstanceTarget (Effect)", () => {
  it.effect("a linked directory targets the profile's development instance", () =>
    Effect.gen(function* () {
      const { exit, requests } = yield* resolve({}, { profiles: { [CWD]: profile } });

      expect(targetOf(exit)).toEqual({
        kind: "account",
        ctx: {
          appId: "app_1",
          appLabel: "My SaaS App",
          instanceId: "ins_dev",
          instanceLabel: "development",
        },
        label: "My SaaS App (development)",
      });
      expect(requests).toEqual([]);
    }),
  );

  it.effect("--instance picks another instance of the linked profile", () =>
    Effect.gen(function* () {
      const { exit } = yield* resolve({ instance: "prod" }, { profiles: { [CWD]: profile } });

      expect(targetOf(exit)).toMatchObject({
        kind: "account",
        ctx: { instanceId: "ins_prod" },
        label: "My SaaS App (production)",
      });
    }),
  );

  it.effect("a linked profile wins over a secret key on disk", () =>
    Effect.gen(function* () {
      const { exit } = yield* resolve(
        {},
        { profiles: { [CWD]: profile }, envFile: `CLERK_SECRET_KEY=${SECRET_KEY}\n` },
      );

      expect(targetOf(exit).kind).toBe("account");
    }),
  );

  it.effect("--app targets that application, even with a secret key on disk", () =>
    Effect.gen(function* () {
      const { exit, requests } = yield* resolve(
        { app: "app_2" },
        {
          envFile: `CLERK_SECRET_KEY=${SECRET_KEY}\n`,
          env: { CLERK_PLATFORM_API_KEY: "ak_test_key" },
        },
      );

      expect(targetOf(exit)).toEqual({
        kind: "account",
        ctx: {
          appId: "app_2",
          appLabel: "Other App",
          instanceId: "ins_other",
          instanceLabel: "development",
        },
        label: "Other App (development)",
      });
      expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
        "/v1/platform/applications/app_2",
      ]);
    }),
  );

  it.effect("an unlinked directory with a secret key on disk is a keyless target", () =>
    Effect.gen(function* () {
      const { exit, requests } = yield* resolve(
        {},
        { envFile: `CLERK_SECRET_KEY=${SECRET_KEY}\n` },
      );

      expect(targetOf(exit)).toEqual({
        kind: "keyless",
        keyless: { secretKey: SECRET_KEY, source: ".env" },
        label: "this accountless application (secret key from .env)",
      });
      expect(requests).toEqual([]);
    }),
  );

  it.effect("says nothing about linking when there is no account at all", () =>
    Effect.gen(function* () {
      const { captured } = yield* resolve({}, { envFile: `CLERK_SECRET_KEY=${SECRET_KEY}\n` });

      expect(captured.err).not.toContain(NOT_LINKED_WARNING);
    }),
  );

  it.effect("with a platform API key, says the keyless view covers less", () =>
    Effect.gen(function* () {
      const { captured } = yield* resolve(
        {},
        {
          envFile: `CLERK_SECRET_KEY=${SECRET_KEY}\n`,
          env: { CLERK_PLATFORM_API_KEY: "ak_test_key" },
        },
      );

      expect(captured.err).toContain(
        `${NOT_LINKED_WARNING} — using the secret key from .env, which covers fewer settings.`,
      );
      expect(captured.err).toContain("Run `clerk link` (or pass --app <app_id>)");
    }),
  );

  it.effect("with a stored session, says the keyless view covers less", () =>
    Effect.gen(function* () {
      const { captured } = yield* resolve(
        {},
        {
          envFile: `CLERK_SECRET_KEY=${SECRET_KEY}\n`,
          keychain: { [SESSION_KEYCHAIN_KEY]: storedSession() },
        },
      );

      expect(captured.err).toContain(`${NOT_LINKED_WARNING} — using the secret key from .env`);
      expect(captured.err).not.toContain("has expired");
    }),
  );

  it.effect("with a stored session past its expiry, says to log in again first", () =>
    Effect.gen(function* () {
      const expired = JSON.stringify({ ...JSON.parse(storedSession()), expiresAt: -1 });

      const { requests, captured } = yield* resolve(
        {},
        {
          envFile: `CLERK_SECRET_KEY=${SECRET_KEY}\n`,
          keychain: { [SESSION_KEYCHAIN_KEY]: expired },
        },
      );

      expect(captured.err).toContain(
        `${NOT_LINKED_WARNING}, and the stored session has expired — using the secret key from .env`,
      );
      expect(captured.err).toContain("Run `clerk auth login` to re-authenticate");
      // The expiry is read from what's stored, never refreshed.
      expect(requests).toEqual([]);
    }),
  );

  // whoami, open, env pull and doctor resolve the keyless target on their own
  // while signed in, and must not print the not-linked warning.
  it.effect.each([
    ["a stored session", storedSession()],
    [
      "a stored session past its expiry",
      JSON.stringify({ ...JSON.parse(storedSession()), expiresAt: -1 }),
    ],
  ] as const)("resolving a keyless target on its own never warns, with %s", ([, session]) =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const platform = fakePlatform({
        env: { CLERK_CONFIG_DIR: CONFIG_DIR },
        files: {
          [CONFIG_PATH]: JSON.stringify({ profiles: {} }),
          [`${CWD}/.env`]: `CLERK_SECRET_KEY=${SECRET_KEY}\n`,
        },
        keychain: { [SESSION_KEYCHAIN_KEY]: session },
        spawn: notARepo,
      });

      const exit = yield* runCommand(resolveKeylessTarget({ cwd: CWD }), platform.layer);

      expect(Option.isSome(targetOf(exit))).toBe(true);
      expect(captured.err).toBe("");
    }),
  );

  it.effect("--instance with a keyless target is a usage error", () =>
    Effect.gen(function* () {
      const { exit } = yield* resolve(
        { instance: "prod" },
        { envFile: `CLERK_SECRET_KEY=${SECRET_KEY}\n` },
      );

      expect(toFailure(failureOf(exit))).toMatchObject({
        message: expect.stringContaining("--instance is not supported"),
        code: "usage_error",
        exitCode: 2,
      });
    }),
  );

  it.effect("--instance with a claimed application's secret key names the account route", () =>
    Effect.gen(function* () {
      const { exit, requests } = yield* resolve(
        { instance: "prod" },
        {
          envFile: `CLERK_SECRET_KEY=${SECRET_KEY}\n`,
          respond: (request) =>
            new URL(request.url).pathname === "/v1/instance"
              ? jsonResponse({ object: "instance", workspace_id: "ws_1" })
              : undefined,
        },
      );

      expect(requests.map((request) => new URL(request.url).pathname)).toEqual(["/v1/instance"]);
      expect(toFailure(failureOf(exit))).toMatchObject({
        message: expect.stringContaining(
          "--instance is not supported with only a secret key: the key in .env already targets its own instance.",
        ),
        code: "usage_error",
        exitCode: 2,
      });
    }),
  );

  it.effect("an unlinked directory without a secret key is not linked", () =>
    Effect.gen(function* () {
      const { exit } = yield* resolve();

      expect(toFailure(failureOf(exit))).toMatchObject({
        message: expect.stringContaining("No Clerk project linked"),
        code: "not_linked",
      });
    }),
  );
});

interface RunOptions {
  /** Project files keyed by path relative to {@link CWD}. */
  readonly files?: Record<string, string>;
  readonly env?: Record<string, string>;
  readonly respond?: (request: RecordedRequest) => Response | undefined;
}

/**
 * Run `effect` over the real service graph, resolving with its exit and the
 * HTTP requests it made.
 */
const runExit = <A, E>(
  effect: Effect.Effect<A, E, MainServices>,
  { files = {}, env = {}, respond }: RunOptions = {},
) =>
  Effect.gen(function* () {
    yield* captureLog;
    const platform = fakePlatform({
      env,
      files: Object.fromEntries(
        Object.entries(files).map(([path, contents]) => [`${CWD}/${path}`, contents]),
      ),
      respond,
      spawn: notARepo,
    });
    const exit = yield* runCommand(effect, platform.layer);
    return { exit, requests: platform.requests };
  });

/**
 * Run `effect` like {@link runExit}, resolving with its value.
 */
const run = <A, E>(effect: Effect.Effect<A, E, MainServices>, options?: RunOptions) =>
  Effect.gen(function* () {
    const { exit } = yield* runExit(effect, options);
    if (Exit.isFailure(exit)) throw new Error("expected the effect to succeed");
    return exit.value;
  });

const sdkFile = (keys: Record<string, string>) => ({
  ".clerk/.tmp/keyless.json": JSON.stringify(keys),
});

describe("findLocalSecretKey", () => {
  it.effect("prefers an exported key over the env files", () =>
    Effect.gen(function* () {
      const found = yield* run(findLocalSecretKey(CWD), {
        env: { CLERK_SECRET_KEY: "sk_test_env" },
        files: { ".env.local": "CLERK_SECRET_KEY=sk_test_file\n" },
      });

      expect(found).toStrictEqual(
        Option.some({ secretKey: "sk_test_env", source: "CLERK_SECRET_KEY env var" }),
      );
    }),
  );

  it.effect("lets .env.local override .env", () =>
    Effect.gen(function* () {
      const found = yield* run(findLocalSecretKey(CWD), {
        files: {
          ".env": "CLERK_SECRET_KEY=sk_test_base\n",
          ".env.local": "CLERK_SECRET_KEY=sk_test_local\n",
        },
      });

      expect(found).toStrictEqual(
        Option.some({ secretKey: "sk_test_local", source: ".env.local" }),
      );
    }),
  );

  it.effect("falls back to the key an SDK minted for itself", () =>
    Effect.gen(function* () {
      const found = yield* run(findLocalSecretKey(CWD), {
        files: sdkFile({ secretKey: "sk_test_sdk", publishableKey: "pk_test_sdk" }),
      });

      expect(found).toStrictEqual(
        Option.some({ secretKey: "sk_test_sdk", source: ".clerk/.tmp/keyless.json" }),
      );
    }),
  );

  it.effect("ignores a partially-written SDK file", () =>
    Effect.gen(function* () {
      const found = yield* run(findLocalSecretKey(CWD), {
        files: { ".clerk/.tmp/keyless.json": '{"secretKey":' },
      });

      expect(found).toStrictEqual(Option.none());
    }),
  );

  it.effect("finds nothing in a project without keys", () =>
    Effect.gen(function* () {
      expect(yield* run(findLocalSecretKey(CWD))).toStrictEqual(Option.none());
    }),
  );
});

describe("findLocalPublishableKey", () => {
  it.effect("falls back to the SDK's publishable key", () =>
    Effect.gen(function* () {
      const found = yield* run(findLocalPublishableKey(CWD), {
        files: sdkFile({ secretKey: "sk_test_sdk", publishableKey: "pk_test_sdk" }),
      });

      expect(found).toStrictEqual(Option.some("pk_test_sdk"));
    }),
  );

  describe("name priority in env files", () => {
    const nextApp = { "package.json": JSON.stringify({ dependencies: { next: "14.0.0" } }) };

    it.effect.each<{ name: string; files: Record<string, string>; expected: string }>([
      {
        name: "the framework-specific name wins even when the generic fallback appears later",
        files: {
          ".env.local":
            "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_framework\nCLERK_PUBLISHABLE_KEY=pk_test_generic\n",
        },
        expected: "pk_test_framework",
      },
      {
        name: "the framework-specific name wins regardless of line order",
        files: {
          ".env.local":
            "CLERK_PUBLISHABLE_KEY=pk_test_generic\nNEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_framework\n",
        },
        expected: "pk_test_framework",
      },
      {
        name: "within one name a later file still overrides an earlier one",
        files: {
          ".env": "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_env\n",
          ".env.local": "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_env_local\n",
        },
        expected: "pk_test_env_local",
      },
      {
        name: "the generic fallback is still found when the framework name is absent",
        files: { ".env.local": "CLERK_PUBLISHABLE_KEY=pk_test_generic\n" },
        expected: "pk_test_generic",
      },
    ])("$name", ({ files, expected }) =>
      Effect.gen(function* () {
        const found = yield* run(findLocalPublishableKey(CWD), { files: { ...nextApp, ...files } });

        expect(found).toStrictEqual(Option.some(expected));
      }),
    );
  });
});

describe("hasKeyPairMismatch", () => {
  const KEYLESS = { secretKey: "sk_test_x", source: ".env.local" };

  /** Encodes `<host>.clerk.accounts.dev$` the way a real publishable key would. */
  const publishableKeyFor = (host: string) =>
    `pk_test_${Buffer.from(`${host}.clerk.accounts.dev$`).toString("base64").replace(/=+$/, "")}`;

  const domains = (body: unknown) => (request: RecordedRequest) =>
    new URL(request.url).pathname === "/v1/domains" ? jsonResponse(body) : undefined;

  it.effect.each([
    {
      name: "the publishable key's host is among the secret key's own domains",
      body: { data: [{ frontend_api_url: "https://match.clerk.accounts.dev" }] },
      host: "match",
      expected: false,
    },
    {
      name: "the publishable key names a different application's host",
      body: { data: [{ frontend_api_url: "https://match.clerk.accounts.dev" }] },
      host: "other",
      expected: true,
    },
    {
      name: "any of several domains matches, not just the first",
      body: {
        data: [
          { frontend_api_url: "https://unrelated.clerk.accounts.dev" },
          { frontend_api_url: "https://match.clerk.accounts.dev" },
        ],
      },
      host: "match",
      expected: false,
    },
    {
      name: "BAPI returns an unexpected shape",
      body: { data: "not-an-array" },
      host: "match",
      expected: false,
    },
    {
      name: "BAPI returns a body that isn't JSON",
      body: "not-an-object",
      host: "match",
      expected: false,
    },
  ])("is $expected when $name", ({ body, host, expected }) =>
    Effect.gen(function* () {
      const found = yield* run(hasKeyPairMismatch(KEYLESS, publishableKeyFor(host)), {
        respond: domains(body),
      });

      expect(found).toBe(expected);
    }),
  );

  it.effect.each([
    ["a null body", null],
    ["a null domain", { data: [null] }],
  ])("%s throws reading it, as a defect", ([, body]) =>
    Effect.gen(function* () {
      const { exit } = yield* runExit(hasKeyPairMismatch(KEYLESS, publishableKeyFor("match")), {
        respond: domains(body),
      });

      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(TypeError);
    }),
  );

  it.effect("a malformed publishable key is no mismatch, and nothing is fetched", () =>
    Effect.gen(function* () {
      const { exit, requests } = yield* runExit(
        hasKeyPairMismatch(KEYLESS, "not_a_publishable_key"),
      );

      expect(exit).toStrictEqual(Exit.succeed(false));
      expect(requests).toEqual([]);
    }),
  );

  it.effect("a BAPI failure propagates so callers can decide how strict to be", () =>
    Effect.gen(function* () {
      const { exit } = yield* runExit(hasKeyPairMismatch(KEYLESS, publishableKeyFor("match")), {
        respond: () => new Response("unavailable", { status: 503 }),
      });

      expect(failureOf(exit)).toBeInstanceOf(BapiRequestError);
    }),
  );
});
