import { describe, expect, it } from "@effect/vitest";
import { captureLog, runCommand } from "../../../test/lib/effect.ts";
import { Cause, Exit, Effect } from "effect";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../../test/lib/platform.ts";
import { type Profile } from "../../../startup/config.ts";
import { ERROR_CODE } from "../../../startup/errors.ts";
import {
  InvalidKeyFormatError,
  NotLinkedError,
  toFailure,
  UsageError,
} from "../../../lib/errors.ts";
import {
  resolveUsersInstanceContext,
  type ResolveUsersInstanceContextOptions,
} from "./instance-context.ts";

const CONFIG_DIR = "/fake-clerk";
const CWD = "/projects/my-app";
// base64("ideal-louse-61.clerk.accounts.dev$")
const PK_TEST = "pk_test_aWRlYWwtbG91c2UtNjEuY2xlcmsuYWNjb3VudHMuZGV2JA";
const PK_LIVE = "pk_live_aWRlYWwtbG91c2UtNjEuY2xlcmsuYWNjb3VudHMuZGV2JA";
const FAPI_HOST = "ideal-louse-61.clerk.accounts.dev";

const DEV = {
  instance_id: "ins_dev",
  environment_type: "development",
  publishable_key: PK_TEST,
  secret_key: "sk_test_dev",
};
const PROD = {
  instance_id: "ins_prod",
  environment_type: "production",
  publishable_key: PK_LIVE,
  secret_key: "sk_live_prod",
};

const application = (appId: string, instances: unknown[]) => ({
  application_id: appId,
  name: appId === "app_linked" ? "Linked" : "My App",
  instances,
});

const linked: Profile = {
  workspaceId: "org_1",
  appId: "app_linked",
  appName: "Linked",
  instances: { development: "ins_dev" },
};

const pathOf = (request: RecordedRequest) => new URL(request.url).pathname;

function setup(
  {
    profiles = {},
    apps = {},
    instance,
    instanceResponse = instance ? () => jsonResponse(instance) : undefined,
  }: {
    profiles?: Record<string, Profile>;
    apps?: Record<string, unknown[]>;
    instance?: unknown;
    /** The `/v1/instance` response; defaults to `instance` as JSON. */
    instanceResponse?: () => Response;
  },
  prompts: Partial<FakePlatformOptions> = {},
) {
  const platform = fakePlatform({
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, CLERK_PLATFORM_API_KEY: "ak_test_key" },
    files: { [`${CONFIG_DIR}/config.json`]: JSON.stringify({ profiles }) },
    spawn: notARepo,
    ...prompts,
    respond: (request) => {
      const path = pathOf(request);
      if (path === "/v1/instance" && instanceResponse) return instanceResponse();
      if (path === "/v1/platform/applications") {
        return jsonResponse(Object.entries(apps).map(([id, list]) => application(id, list)));
      }
      const appId = path.match(/^\/v1\/platform\/applications\/([^/]+)$/)?.[1];
      if (appId && apps[appId]) return jsonResponse(application(appId, apps[appId]));
      return undefined;
    },
  });
  const run = (
    options: Omit<ResolveUsersInstanceContextOptions, "cwd">,
    mode: "human" | "agent" = "human",
  ) => runCommand(resolveUsersInstanceContext({ cwd: CWD, ...options }), platform.layer, mode);
  return { run, platform };
}

describe("resolveUsersInstanceContext", () => {
  it.effect("resolves labels, keys, and the FAPI host when --app is passed", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup({ apps: { app_123: [DEV] } });

      const exit = yield* run({ app: "app_123" });

      expect(exit).toEqual(
        Exit.succeed({
          secretKey: "sk_test_dev",
          appId: "app_123",
          appLabel: "My App",
          instanceId: "ins_dev",
          instanceLabel: "development",
          publishableKey: PK_TEST,
          fapiHost: FAPI_HOST,
        }),
      );
    }),
  );

  it.effect("a bare --secret-key is used as is, with no app or FAPI host", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup({});

      const exit = yield* run({ secretKey: "sk_test_raw" });

      expect(exit).toEqual(Exit.succeed({ secretKey: "sk_test_raw" }));
      expect(platform.requests).toHaveLength(0);
    }),
  );

  it.effect("a Platform API key passed as --secret-key fails with InvalidKeyFormatError", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup({});

      const exit = yield* run({ secretKey: "ak_test_wrong" });

      expect(failureOf(exit)).toBeInstanceOf(InvalidKeyFormatError);
    }),
  );

  it.effect("--secret-key with --app reads the instance from BAPI, not PLAPI", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup({ instance: { id: "ins_dev", publishable_key: PK_TEST } });

      const exit = yield* run({ secretKey: "sk_test_raw", app: "app_123" });

      expect(exit).toEqual(
        Exit.succeed({
          secretKey: "sk_test_raw",
          appId: "app_123",
          appLabel: "app_123",
          instanceId: "ins_dev",
          instanceLabel: "development",
          publishableKey: PK_TEST,
          fapiHost: FAPI_HOST,
        }),
      );
      expect(platform.requests.map(pathOf)).toEqual(["/v1/instance"]);
    }),
  );

  it.effect("--secret-key with --app labels the app from a matching linked profile", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup({
        profiles: { [CWD]: linked },
        instance: { id: "ins_dev", publishable_key: PK_TEST },
      });

      const exit = yield* run({ secretKey: "sk_test_raw", app: "app_linked" });

      expect(Exit.isSuccess(exit) && exit.value.appLabel).toBe("Linked");
    }),
  );

  it.effect("an --instance that doesn't match the --secret-key's instance is a usage error", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup({ instance: { id: "ins_dev", publishable_key: PK_TEST } });

      const exit = yield* run({ secretKey: "sk_test_raw", instance: "prod" });

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(UsageError);
      expect((error as UsageError).message).toBe(
        "--instance prod does not match the supplied --secret-key target (development, ins_dev).",
      );
    }),
  );

  it.effect("a /v1/instance body without an id fails as an unexpected BAPI response", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup({ instance: { publishable_key: PK_TEST } });

      const exit = yield* run({ secretKey: "sk_test_raw", app: "app_123" });

      expect(toFailure(failureOf(exit)).message).toBe(
        "BAPI /v1/instance response did not include an instance id.",
      );
    }),
  );

  it.effect.each<[string, () => Response, string]>([
    ["a body that isn't JSON", () => new Response("oops"), "non-JSON response"],
    ["an empty body", () => new Response(""), "non-JSON response"],
    ["a JSON string", () => new Response('"ins_dev"'), "no instance id"],
    ["a JSON number", () => jsonResponse(7), "no instance id"],
  ])("/v1/instance: %s fails as an unexpected BAPI response", ([, instanceResponse, kind]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup({ instanceResponse });

      const exit = yield* run({ secretKey: "sk_test_raw", app: "app_123" });

      expect(toFailure(failureOf(exit))).toMatchObject({
        kind: "cli",
        message:
          kind === "non-JSON response"
            ? "BAPI returned non-JSON response from /v1/instance."
            : "BAPI /v1/instance response did not include an instance id.",
        code: ERROR_CODE.BAPI_UNEXPECTED_RESPONSE,
      });
    }),
  );

  it.effect("a null /v1/instance body fails reading it", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup({ instanceResponse: () => jsonResponse(null) });

      const exit = yield* run({ secretKey: "sk_test_raw", app: "app_123" });

      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(TypeError);
    }),
  );

  it.effect("falls back to the app picker in human mode when nothing is linked", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup({ apps: { app_picked: [DEV] } }, { selects: ["app_picked"] });

      const exit = yield* run({});

      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        secretKey: "sk_test_dev",
        appId: "app_picked",
        instanceId: "ins_dev",
        fapiHost: FAPI_HOST,
      });
      expect(platform.prompted).toEqual(["Select a Clerk application to use:"]);
    }),
  );

  it.effect("asks for an instance when the picked app has several", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup(
        { apps: { app_picked: [DEV, PROD] } },
        { selects: ["app_picked", "ins_prod"] },
      );

      const exit = yield* run({});

      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        secretKey: "sk_live_prod",
        instanceId: "ins_prod",
        instanceLabel: "production",
      });
      expect(platform.prompted).toEqual([
        "Select a Clerk application to use:",
        "Select an instance to use:",
      ]);
    }),
  );

  it.effect("an --instance skips the instance prompt", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup(
        { apps: { app_picked: [DEV, PROD] } },
        { selects: ["app_picked"] },
      );

      const exit = yield* run({ instance: "production" });

      expect(Exit.isSuccess(exit) && exit.value.instanceId).toBe("ins_prod");
      expect(platform.prompted).toEqual(["Select a Clerk application to use:"]);
    }),
  );

  it.effect("asks for an instance even when the app comes from the linked profile", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup(
        { profiles: { [CWD]: linked }, apps: { app_linked: [DEV, PROD] } },
        { selects: ["ins_prod"] },
      );

      const exit = yield* run({});

      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        appId: "app_linked",
        instanceId: "ins_prod",
        secretKey: "sk_live_prod",
      });
    }),
  );

  it.effect("agent mode fails on a multi-instance app without --instance", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup({ profiles: { [CWD]: linked }, apps: { app_linked: [DEV, PROD] } });

      const exit = yield* run({}, "agent");

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(UsageError);
      expect((error as UsageError).message).toContain("multiple instances");
    }),
  );

  it.effect("agent mode resolves a single-instance app without prompting", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup({ profiles: { [CWD]: linked }, apps: { app_linked: [DEV] } });

      const exit = yield* run({}, "agent");

      expect(Exit.isSuccess(exit) && exit.value.instanceId).toBe("ins_dev");
    }),
  );

  it.effect("agent mode keeps the not-linked error instead of picking", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup({});

      const exit = yield* run({}, "agent");

      expect(failureOf(exit)).toBeInstanceOf(NotLinkedError);
      expect(platform.requests).toHaveLength(0);
    }),
  );

  it.effect("an instance with no secret key fails with no_secret_key", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup({ apps: { app_123: [{ ...DEV, secret_key: undefined }] } });

      const exit = yield* run({ app: "app_123" });

      expect(toFailure(failureOf(exit)).message).toBe(
        "No secret key found for development instance.",
      );
    }),
  );
});
