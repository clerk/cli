import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Option } from "effect";
import { runCommandEffect } from "../test/lib/command.ts";
import {
  fakePlatform,
  jsonResponse,
  type ProcessResult,
  type SpawnedCommand,
  failureOf,
  notARepo,
} from "../test/lib/platform.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { _resetMode } from "../startup/mode.ts";
import {
  resolveAppContext,
  resolveFetchedApplicationInstance,
  resolveInstanceId,
} from "./app-context.ts";
import { CliConfig } from "./config.ts";
import { _setConfigDir, type Profile } from "../startup/config.ts";
import { InstanceNotFoundError, toFailure } from "./errors.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const REPO = "/projects/my-app";

const profile = (appId: string, extra: Partial<Profile> = {}): Profile => ({
  workspaceId: "org_1",
  appId,
  instances: { development: "ins_dev" },
  ...extra,
});

/**
 * A git checkout of {@link REPO}, with `remote` as its origin when given.
 */
const inRepo =
  (remote?: string) =>
  ({ args }: SpawnedCommand): ProcessResult =>
    args[0] === "rev-parse"
      ? { stdout: `${REPO}\n.git\n` }
      : remote
        ? { stdout: `${remote}\n` }
        : { exitCode: 2 };

function setup({
  profiles = {},
  spawn = notARepo,
  application,
}: {
  profiles?: Record<string, Profile>;
  spawn?: (command: SpawnedCommand) => ProcessResult | undefined;
  application?: unknown;
}) {
  return fakePlatform({
    env: { CLERK_PLATFORM_API_KEY: "ak_test_key" },
    files: { [CONFIG_PATH]: JSON.stringify({ profiles }) },
    spawn,
    respond: (request) =>
      application && new URL(request.url).pathname === "/v1/platform/applications/app_123"
        ? jsonResponse(application)
        : undefined,
  });
}

describe("CliConfig.resolveProfile", () => {
  useCaptureLog();

  beforeEach(() => {
    _setConfigDir(CONFIG_DIR);
  });

  afterEach(() => {
    _setConfigDir(undefined);
    _resetMode();
  });

  async function resolve(cwd: string, options: Parameters<typeof setup>[0]) {
    const exit = await runCommandEffect(
      CliConfig.use((config) => config.resolveProfile(cwd)),
      setup(options).layer,
      "human",
    );
    if (Exit.isFailure(exit)) throw new Error(`program failed: ${String(exit.cause)}`);
    return Option.getOrUndefined(exit.value);
  }

  test("finds an exact path match", async () => {
    const result = await resolve(REPO, { profiles: { [REPO]: profile("app_1") } });

    expect(result).toMatchObject({ path: REPO, resolvedVia: "directory" });
    expect(result?.profile.appId).toBe("app_1");
  });

  test("walks up parent directories", async () => {
    const result = await resolve(`${REPO}/src/components`, {
      profiles: { [REPO]: profile("app_1") },
    });

    expect(result?.path).toBe(REPO);
  });

  test("returns undefined when nothing matches", async () => {
    expect(await resolve("/some/random/path", { profiles: { [REPO]: profile("app_1") } })).toBe(
      undefined,
    );
  });

  test("prefers the normalized remote over the repository and path", async () => {
    const result = await resolve(REPO, {
      profiles: {
        "github.com/acme/my-app": profile("app_remote"),
        [`${REPO}/.git`]: profile("app_repo"),
        [REPO]: profile("app_path"),
      },
      spawn: inRepo("https://github.com/Acme/my-app.git"),
    });

    expect(result).toMatchObject({
      path: "github.com/acme/my-app",
      resolvedVia: "remote",
      availableRemote: undefined,
    });
    expect(result?.profile.appId).toBe("app_remote");
  });

  test("falls back to the repository identifier, noting the available remote", async () => {
    const result = await resolve(REPO, {
      profiles: { [`${REPO}/.git`]: profile("app_repo"), [REPO]: profile("app_path") },
      spawn: inRepo("git@github.com:acme/my-app.git"),
    });

    expect(result).toMatchObject({
      path: `${REPO}/.git`,
      resolvedVia: "git-common-dir",
      availableRemote: "github.com/acme/my-app",
    });
  });

  test("falls back to the path, noting the available remote", async () => {
    const result = await resolve(REPO, {
      profiles: { [REPO]: profile("app_path") },
      spawn: inRepo("git@github.com:acme/my-app.git"),
    });

    expect(result).toMatchObject({
      path: REPO,
      resolvedVia: "directory",
      availableRemote: "github.com/acme/my-app",
    });
  });
});

describe("resolveAppContext", () => {
  useCaptureLog();

  beforeEach(() => {
    _setConfigDir(CONFIG_DIR);
  });

  afterEach(() => {
    _setConfigDir(undefined);
    _resetMode();
  });

  const run = (
    options: { app?: string; instance?: string; cwd?: string },
    setupOptions: Parameters<typeof setup>[0],
  ) =>
    runCommandEffect(
      resolveAppContext({ cwd: REPO, ...options }),
      setup(setupOptions).layer,
      "human",
    );

  describe("linked profile", () => {
    test("uses appName as appLabel when available", async () => {
      const exit = await run({}, { profiles: { [REPO]: profile("app_1", { appName: "My App" }) } });

      expect(exit).toEqual(
        Exit.succeed({
          appId: "app_1",
          appLabel: "My App",
          instanceId: "ins_dev",
          instanceLabel: "development",
        }),
      );
    });

    test("falls back to appId when appName is not set", async () => {
      const exit = await run({}, { profiles: { [REPO]: profile("app_1") } });

      expect(Exit.isSuccess(exit) && exit.value.appLabel).toBe("app_1");
    });

    test.each([
      ["dev", "ins_dev", "development"],
      ["development", "ins_dev", "development"],
      ["prod", "ins_prod", "production"],
      ["production", "ins_prod", "production"],
      ["ins_custom", "ins_custom", "ins_custom"],
    ])("resolves --instance %s", async (instance, instanceId, instanceLabel) => {
      const exit = await run(
        { instance },
        {
          profiles: {
            [REPO]: profile("app_1", {
              instances: { development: "ins_dev", production: "ins_prod" },
            }),
          },
        },
      );

      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({ instanceId, instanceLabel });
    });

    test("fails when production is not configured", async () => {
      const exit = await run({ instance: "prod" }, { profiles: { [REPO]: profile("app_1") } });

      expect(toFailure(failureOf(exit))).toMatchObject({
        message: "No production instance configured. Run `clerk link` to set one up.",
        code: "instance_not_found",
        docsUrl: "https://clerk.com/docs/guides/development/managing-environments",
      });
    });

    test("fails as not linked when no profile matches", async () => {
      const exit = await run({}, {});

      expect(toFailure(failureOf(exit))).toMatchObject({
        message: expect.stringContaining("No Clerk project linked to this directory."),
        code: "not_linked",
      });
    });
  });

  describe("explicit app", () => {
    const application = {
      application_id: "app_123",
      name: "My App",
      instances: [
        {
          instance_id: "ins_custom_123",
          environment_type: "staging",
          publishable_key: "pk_test_custom_123",
        },
      ],
    };

    test("resolves a literal existing instance id from fetched application data", async () => {
      const exit = await run({ app: "app_123", instance: "ins_custom_123" }, { application });

      expect(exit).toEqual(
        Exit.succeed({
          appId: "app_123",
          appLabel: "My App",
          instanceId: "ins_custom_123",
          instanceLabel: "staging",
        }),
      );
    });

    test("fails with instance_not_found when --instance matches no fetched instance", async () => {
      const exit = await run({ app: "app_123", instance: "ins_missing_123" }, { application });

      expect(toFailure(failureOf(exit))).toMatchObject({
        message: "Instance ins_missing_123 not found in application app_123.",
        code: "instance_not_found",
      });
    });

    test("fails when the application has no development instance", async () => {
      const exit = await run({ app: "app_123" }, { application });

      expect(toFailure(failureOf(exit))).toMatchObject({
        message: "No development instance found for application app_123.",
        code: "instance_not_found",
      });
    });

    test("ignores a linked profile", async () => {
      const exit = await run(
        { app: "app_123", instance: "ins_custom_123" },
        { application, profiles: { [REPO]: profile("app_linked") } },
      );

      expect(Exit.isSuccess(exit) && exit.value.appId).toBe("app_123");
    });
  });
});

describe("resolveInstanceId", () => {
  const linked = profile("app_1", {
    instances: { development: "ins_dev", production: "ins_prod" },
  });

  test.each([
    [undefined, { id: "ins_dev", label: "development" }],
    ["dev", { id: "ins_dev", label: "development" }],
    ["development", { id: "ins_dev", label: "development" }],
    ["prod", { id: "ins_prod", label: "production" }],
    ["production", { id: "ins_prod", label: "production" }],
    ["ins_custom", { id: "ins_custom", label: "ins_custom" }],
  ])("--instance %p resolves to %p", (flag, expected) => {
    expect(Effect.runSyncExit(resolveInstanceId(linked, flag))).toStrictEqual(
      Exit.succeed(expected),
    );
  });

  test("fails with InstanceNotFoundError when production isn't configured", () => {
    const exit = Effect.runSyncExit(resolveInstanceId(profile("app_1"), "prod"));

    expect(exit).toStrictEqual(
      Exit.fail(
        new InstanceNotFoundError({
          message: "No production instance configured. Run `clerk link` to set one up.",
          docsUrl: "https://clerk.com/docs/guides/development/managing-environments",
        }),
      ),
    );
  });
});

describe("resolveFetchedApplicationInstance", () => {
  const app = {
    application_id: "app_123",
    instances: [
      { instance_id: "ins_dev", environment_type: "development", publishable_key: "pk_test_123" },
      {
        instance_id: "ins_custom_123",
        environment_type: "staging",
        publishable_key: "pk_test_custom_123",
      },
    ],
  };
  const resolve = (instance?: string) =>
    Effect.runSyncExit(resolveFetchedApplicationInstance("app_123", app, instance));

  test("selects a literal existing instance id, labelled by its environment", () => {
    expect(resolve("ins_custom_123")).toStrictEqual(
      Exit.succeed({
        found: true,
        instance: app.instances[1]!,
        instanceId: "ins_custom_123",
        instanceLabel: "staging",
      }),
    );
  });

  test("defaults to the development instance", () => {
    expect(resolve()).toStrictEqual(
      Exit.succeed({
        found: true,
        instance: app.instances[0]!,
        instanceId: "ins_dev",
        instanceLabel: "development",
      }),
    );
  });

  test("returns explicit missing state for unknown literal instance ids", () => {
    expect(resolve("ins_missing_123")).toStrictEqual(
      Exit.succeed({
        found: false,
        instanceId: "ins_missing_123",
        instanceLabel: "ins_missing_123",
      }),
    );
  });

  test("fails with InstanceNotFoundError when the aliased environment is missing", () => {
    expect(resolve("prod")).toStrictEqual(
      Exit.fail(
        new InstanceNotFoundError({
          message: "No production instance found for application app_123.",
        }),
      ),
    );
  });
});
