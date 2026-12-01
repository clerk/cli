import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { forceMode, runCommand } from "../test/lib/effect.ts";
import {
  asCliFailure,
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../test/lib/platform.ts";
import { resolveBapiSecretKey } from "./bapi-command.ts";
import type { Profile } from "../startup/config.ts";
import { ERROR_CODE, EXIT_CODE } from "../startup/errors.ts";
import {
  InstanceNotFoundError,
  InvalidKeyFormatError,
  NoSecretKeyError,
  toFailure,
  UsageError,
} from "./errors.ts";

const CONFIG_DIR = "/fake-clerk";
const CWD = "/projects/my-app";

const APPLICATION = {
  application_id: "app_1",
  name: "My App",
  instances: [
    {
      instance_id: "ins_dev",
      environment_type: "development",
      publishable_key: "pk_test_x",
      secret_key: "sk_test_dev",
    },
    {
      instance_id: "ins_prod",
      environment_type: "production",
      publishable_key: "pk_live_x",
    },
    {
      instance_id: "ins_custom_123",
      environment_type: "staging",
      publishable_key: "pk_test_custom",
      secret_key: "sk_test_custom",
    },
  ],
};

const KEYLESS_FILES = { [`${CWD}/.env.local`]: "CLERK_SECRET_KEY=sk_test_keyless\n" };

const linked: Profile = {
  workspaceId: "org_1",
  appId: "app_1",
  instances: { development: "ins_dev", production: "ins_prod" },
};

const isApplication = (request: RecordedRequest) =>
  new URL(request.url).pathname === "/v1/platform/applications/app_1";

function setup({
  env = {},
  files = {},
  profiles = {},
}: {
  env?: Record<string, string>;
  files?: Record<string, string>;
  profiles?: Record<string, Profile>;
} = {}) {
  const platform = fakePlatform({
    env: { CLERK_PLATFORM_API_KEY: "ak_test_key", CLERK_CONFIG_DIR: CONFIG_DIR, ...env },
    files: { [`${CONFIG_DIR}/config.json`]: JSON.stringify({ profiles }), ...files },
    spawn: notARepo,
    respond: (request) => (isApplication(request) ? jsonResponse(APPLICATION) : undefined),
  });
  const run = (options: Omit<Parameters<typeof resolveBapiSecretKey>[0], "cwd">) =>
    runCommand(resolveBapiSecretKey({ cwd: CWD, ...options }), platform.layer, "human");
  return { run, requests: platform.requests };
}

describe("resolveBapiSecretKey", () => {
  it.effect("an explicit --secret-key wins without any request", () =>
    Effect.gen(function* () {
      const { run, requests } = setup({ profiles: { [CWD]: linked } });

      const exit = yield* run({ secretKey: "sk_test_flag", app: "app_1" });

      expect(exit).toEqual(Exit.succeed("sk_test_flag"));
      expect(requests).toHaveLength(0);
    }),
  );

  it.effect("a Platform API key passed as --secret-key fails with InvalidKeyFormatError", () =>
    Effect.gen(function* () {
      const { run } = setup();

      const exit = yield* run({ secretKey: "ak_test_wrong" });

      expect(failureOf(exit)).toBeInstanceOf(InvalidKeyFormatError);
    }),
  );

  it.effect("--app reads the secret key of the named instance", () =>
    Effect.gen(function* () {
      const { run, requests } = setup();

      const exit = yield* run({ app: "app_1", instance: "development" });

      expect(exit).toEqual(Exit.succeed("sk_test_dev"));
      expect(requests.filter(isApplication)).toHaveLength(1);
    }),
  );

  it.effect("an explicit --secret-key wins over CLERK_SECRET_KEY and --app", () =>
    Effect.gen(function* () {
      const { run, requests } = setup({ env: { CLERK_SECRET_KEY: "sk_test_env" } });

      const exit = yield* run({ secretKey: "sk_test_flag", app: "app_1", instance: "development" });

      expect(exit).toEqual(Exit.succeed("sk_test_flag"));
      expect(requests).toHaveLength(0);
    }),
  );

  it.effect("--app reads the secret key of a literal instance id", () =>
    Effect.gen(function* () {
      const { run, requests } = setup();

      const exit = yield* run({ app: "app_1", instance: "ins_custom_123" });

      expect(exit).toEqual(Exit.succeed("sk_test_custom"));
      expect(requests.filter(isApplication)).toHaveLength(1);
    }),
  );

  it.effect("--app wins over CLERK_SECRET_KEY", () =>
    Effect.gen(function* () {
      const { run, requests } = setup({ env: { CLERK_SECRET_KEY: "sk_test_env" } });

      const exit = yield* run({ app: "app_1", instance: "development" });

      expect(exit).toEqual(Exit.succeed("sk_test_dev"));
      expect(requests.filter(isApplication)).toHaveLength(1);
    }),
  );

  it.effect("--app wins over a keyless project's local secret key", () =>
    Effect.gen(function* () {
      const { run, requests } = setup({ files: KEYLESS_FILES });

      const exit = yield* run({ app: "app_1", instance: "development" });

      expect(exit).toEqual(Exit.succeed("sk_test_dev"));
      expect(requests.filter(isApplication)).toHaveLength(1);
    }),
  );

  it.effect("--app with an instance it lacks fails with InstanceNotFoundError", () =>
    Effect.gen(function* () {
      const { run } = setup();

      const exit = yield* run({ app: "app_1", instance: "ins_missing" });

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(InstanceNotFoundError);
      expect(toFailure(error).message).toBe("Instance ins_missing not found in application.");
    }),
  );

  it.effect("an instance without a secret key fails with a non-usage NoSecretKeyError", () =>
    Effect.gen(function* () {
      const { run } = setup();

      const exit = yield* run({ app: "app_1", instance: "production" });

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(NoSecretKeyError);
      const legacy = asCliFailure(toFailure(error));
      expect(legacy.message).toBe("No secret key found for production instance.");
      expect(legacy.code).toBe(ERROR_CODE.NO_SECRET_KEY);
      expect(legacy.exitCode).not.toBe(EXIT_CODE.USAGE);
    }),
  );

  it.effect("CLERK_SECRET_KEY wins over a linked profile", () =>
    Effect.gen(function* () {
      const { run, requests } = setup({
        env: { CLERK_SECRET_KEY: "sk_test_env" },
        profiles: { [CWD]: linked },
      });

      const exit = yield* run({});

      expect(exit).toEqual(Exit.succeed("sk_test_env"));
      expect(requests).toHaveLength(0);
    }),
  );

  it.effect("--instance is a no-op next to CLERK_SECRET_KEY", () =>
    Effect.gen(function* () {
      const { run, requests } = setup({
        env: { CLERK_SECRET_KEY: "sk_test_env" },
        profiles: { [CWD]: linked },
      });

      const exit = yield* run({ instance: "production" });

      expect(exit).toEqual(Exit.succeed("sk_test_env"));
      expect(requests).toHaveLength(0);
    }),
  );

  it.effect("CLERK_SECRET_KEY wins over a keyless project's local secret key", () =>
    Effect.gen(function* () {
      const { run, requests } = setup({
        env: { CLERK_SECRET_KEY: "sk_test_env" },
        files: KEYLESS_FILES,
      });

      const exit = yield* run({});

      expect(exit).toEqual(Exit.succeed("sk_test_env"));
      expect(requests).toHaveLength(0);
    }),
  );

  it.effect(
    "a Platform API key exported as CLERK_SECRET_KEY fails with InvalidKeyFormatError",
    () =>
      Effect.gen(function* () {
        const { run, requests } = setup({ env: { CLERK_SECRET_KEY: "ak_test_not_secret" } });

        const exit = yield* run({});

        expect(failureOf(exit)).toBeInstanceOf(InvalidKeyFormatError);
        expect(requests).toHaveLength(0);
      }),
  );

  // The local key addresses exactly one instance, so there is none to pick.
  it.effect("--instance next to a keyless project's local secret key fails with a UsageError", () =>
    Effect.gen(function* () {
      const { run } = setup({ files: KEYLESS_FILES });

      const exit = yield* run({ instance: "development" });

      expect(failureOf(exit)).toBeInstanceOf(UsageError);
    }),
  );

  it.effect("an unclaimed keyless project's local secret key is used", () =>
    Effect.gen(function* () {
      const { run, requests } = setup({
        files: KEYLESS_FILES,
      });

      const exit = yield* run({});

      expect(exit).toEqual(Exit.succeed("sk_test_keyless"));
      expect(requests).toHaveLength(0);
    }),
  );

  it.effect("a linked profile resolves its instance's secret key", () =>
    Effect.gen(function* () {
      const { run, requests } = setup({ profiles: { [CWD]: linked } });

      const exit = yield* run({});

      expect(exit).toEqual(Exit.succeed("sk_test_dev"));
      expect(requests.filter(isApplication)).toHaveLength(1);
    }),
  );

  it.effect("a linked profile resolves the secret key of the --instance it names", () =>
    Effect.gen(function* () {
      const { run, requests } = setup({ profiles: { [CWD]: linked } });

      const exit = yield* run({ instance: "development" });

      expect(exit).toEqual(Exit.succeed("sk_test_dev"));
      expect(requests.filter(isApplication)).toHaveLength(1);
    }),
  );

  it.effect("with nothing to go on it fails with a usage NoSecretKeyError", () =>
    Effect.gen(function* () {
      const { run } = setup();
      // The docs URL gains `.md` in agent mode; the handler reads the mode the run used.
      yield* forceMode("human");

      const exit = yield* run({});

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(NoSecretKeyError);
      const legacy = asCliFailure(toFailure(error));
      expect(legacy.message).toContain("No secret key found. Provide one via:");
      expect(legacy.code).toBe(ERROR_CODE.NO_SECRET_KEY);
      expect(legacy.exitCode).toBe(EXIT_CODE.USAGE);
      expect(legacy.docsUrl).toBe(
        "https://clerk.com/docs/guides/development/clerk-environment-variables",
      );
    }),
  );
});
