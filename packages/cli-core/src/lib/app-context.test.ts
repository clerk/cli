import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Option } from "effect";
import { captureLog, forceMode, runCommand } from "../test/lib/effect.ts";
import {
  fakePlatform,
  jsonResponse,
  type ProcessResult,
  type SpawnedCommand,
  failureOf,
  notARepo,
} from "../test/lib/platform.ts";
import {
  resolveAppContext,
  resolveFetchedApplicationInstance,
  resolveInstanceId,
} from "./app-context.ts";
import { CliConfig } from "./config.ts";
import type { Profile } from "../startup/config.ts";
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
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, CLERK_PLATFORM_API_KEY: "ak_test_key" },
    files: { [CONFIG_PATH]: JSON.stringify({ profiles }) },
    spawn,
    respond: (request) =>
      application && new URL(request.url).pathname === "/v1/platform/applications/app_123"
        ? jsonResponse(application)
        : undefined,
  });
}

describe("CliConfig.resolveProfile", () => {
  const resolve = Effect.fn("resolve")(function* (
    cwd: string,
    options: Parameters<typeof setup>[0],
  ) {
    yield* captureLog;
    const exit = yield* runCommand(
      CliConfig.use((config) => config.resolveProfile(cwd)),
      setup(options).layer,
    );
    if (Exit.isFailure(exit)) throw new Error(`program failed: ${String(exit.cause)}`);
    return Option.getOrUndefined(exit.value);
  });

  it.effect("finds an exact path match", () =>
    Effect.gen(function* () {
      const result = yield* resolve(REPO, { profiles: { [REPO]: profile("app_1") } });

      expect(result).toMatchObject({ path: REPO, resolvedVia: "directory" });
      expect(result?.profile.appId).toBe("app_1");
    }),
  );

  it.effect("walks up parent directories", () =>
    Effect.gen(function* () {
      const result = yield* resolve(`${REPO}/src/components`, {
        profiles: { [REPO]: profile("app_1") },
      });

      expect(result?.path).toBe(REPO);
    }),
  );

  it.effect("returns undefined when nothing matches", () =>
    Effect.gen(function* () {
      expect(yield* resolve("/some/random/path", { profiles: { [REPO]: profile("app_1") } })).toBe(
        undefined,
      );
    }),
  );

  it.effect("prefers the normalized remote over the repository and path", () =>
    Effect.gen(function* () {
      const result = yield* resolve(REPO, {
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
    }),
  );

  it.effect("falls back to the repository identifier, noting the available remote", () =>
    Effect.gen(function* () {
      const result = yield* resolve(REPO, {
        profiles: { [`${REPO}/.git`]: profile("app_repo"), [REPO]: profile("app_path") },
        spawn: inRepo("git@github.com:acme/my-app.git"),
      });

      expect(result).toMatchObject({
        path: `${REPO}/.git`,
        resolvedVia: "git-common-dir",
        availableRemote: "github.com/acme/my-app",
      });
    }),
  );

  it.effect("falls back to the path, noting the available remote", () =>
    Effect.gen(function* () {
      const result = yield* resolve(REPO, {
        profiles: { [REPO]: profile("app_path") },
        spawn: inRepo("git@github.com:acme/my-app.git"),
      });

      expect(result).toMatchObject({
        path: REPO,
        resolvedVia: "directory",
        availableRemote: "github.com/acme/my-app",
      });
    }),
  );
});

describe("resolveAppContext", () => {
  const run = Effect.fn("run")(function* (
    options: { app?: string; instance?: string; cwd?: string },
    setupOptions: Parameters<typeof setup>[0],
  ) {
    yield* captureLog;
    const exit = yield* runCommand(
      resolveAppContext({ cwd: REPO, ...options }),
      setup(setupOptions).layer,
    );
    // `toFailure` reads the mode as the handler would after a human run.
    yield* forceMode("human");
    return exit;
  });

  describe("linked profile", () => {
    it.effect("uses appName as appLabel when available", () =>
      Effect.gen(function* () {
        const exit = yield* run(
          {},
          { profiles: { [REPO]: profile("app_1", { appName: "My App" }) } },
        );

        expect(exit).toEqual(
          Exit.succeed({
            appId: "app_1",
            appLabel: "My App",
            instanceId: "ins_dev",
            instanceLabel: "development",
          }),
        );
      }),
    );

    it.effect("falls back to appId when appName is not set", () =>
      Effect.gen(function* () {
        const exit = yield* run({}, { profiles: { [REPO]: profile("app_1") } });

        expect(Exit.isSuccess(exit) && exit.value.appLabel).toBe("app_1");
      }),
    );

    it.effect.each([
      ["dev", "ins_dev", "development"],
      ["development", "ins_dev", "development"],
      ["prod", "ins_prod", "production"],
      ["production", "ins_prod", "production"],
      ["ins_custom", "ins_custom", "ins_custom"],
    ])("resolves --instance %s", ([instance, instanceId, instanceLabel]) =>
      Effect.gen(function* () {
        const exit = yield* run(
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
      }),
    );

    it.effect("fails when production is not configured", () =>
      Effect.gen(function* () {
        const exit = yield* run({ instance: "prod" }, { profiles: { [REPO]: profile("app_1") } });

        expect(toFailure(failureOf(exit))).toMatchObject({
          message: "No production instance configured. Run `clerk link` to set one up.",
          code: "instance_not_found",
          docsUrl: "https://clerk.com/docs/guides/development/managing-environments",
        });
      }),
    );

    it.effect("fails as not linked when no profile matches", () =>
      Effect.gen(function* () {
        const exit = yield* run({}, {});

        expect(toFailure(failureOf(exit))).toMatchObject({
          message: expect.stringContaining("No Clerk project linked to this directory."),
          code: "not_linked",
        });
      }),
    );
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

    it.effect("resolves a literal existing instance id from fetched application data", () =>
      Effect.gen(function* () {
        const exit = yield* run({ app: "app_123", instance: "ins_custom_123" }, { application });

        expect(exit).toEqual(
          Exit.succeed({
            appId: "app_123",
            appLabel: "My App",
            instanceId: "ins_custom_123",
            instanceLabel: "staging",
          }),
        );
      }),
    );

    it.effect("fails with instance_not_found when --instance matches no fetched instance", () =>
      Effect.gen(function* () {
        const exit = yield* run({ app: "app_123", instance: "ins_missing_123" }, { application });

        expect(toFailure(failureOf(exit))).toMatchObject({
          message: "Instance ins_missing_123 not found in application app_123.",
          code: "instance_not_found",
        });
      }),
    );

    it.effect("fails when the application has no development instance", () =>
      Effect.gen(function* () {
        const exit = yield* run({ app: "app_123" }, { application });

        expect(toFailure(failureOf(exit))).toMatchObject({
          message: "No development instance found for application app_123.",
          code: "instance_not_found",
        });
      }),
    );

    it.effect("ignores a linked profile", () =>
      Effect.gen(function* () {
        const exit = yield* run(
          { app: "app_123", instance: "ins_custom_123" },
          { application, profiles: { [REPO]: profile("app_linked") } },
        );

        expect(Exit.isSuccess(exit) && exit.value.appId).toBe("app_123");
      }),
    );
  });
});

describe("resolveInstanceId", () => {
  const linked = profile("app_1", {
    instances: { development: "ins_dev", production: "ins_prod" },
  });

  it.effect.each([
    [undefined, { id: "ins_dev", label: "development" }],
    ["dev", { id: "ins_dev", label: "development" }],
    ["development", { id: "ins_dev", label: "development" }],
    ["prod", { id: "ins_prod", label: "production" }],
    ["production", { id: "ins_prod", label: "production" }],
    ["ins_custom", { id: "ins_custom", label: "ins_custom" }],
  ] as const)("--instance %p resolves to %p", ([flag, expected]) =>
    Effect.gen(function* () {
      expect(yield* Effect.exit(resolveInstanceId(linked, flag))).toStrictEqual(
        Exit.succeed(expected),
      );
    }),
  );

  it.effect("fails with InstanceNotFoundError when production isn't configured", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(resolveInstanceId(profile("app_1"), "prod"));

      expect(exit).toStrictEqual(
        Exit.fail(
          new InstanceNotFoundError({
            message: "No production instance configured. Run `clerk link` to set one up.",
            docsUrl: "https://clerk.com/docs/guides/development/managing-environments",
          }),
        ),
      );
    }),
  );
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
    Effect.exit(resolveFetchedApplicationInstance("app_123", app, instance));

  it.effect("selects a literal existing instance id, labelled by its environment", () =>
    Effect.gen(function* () {
      expect(yield* resolve("ins_custom_123")).toStrictEqual(
        Exit.succeed({
          found: true,
          instance: app.instances[1]!,
          instanceId: "ins_custom_123",
          instanceLabel: "staging",
        }),
      );
    }),
  );

  it.effect("defaults to the development instance", () =>
    Effect.gen(function* () {
      expect(yield* resolve()).toStrictEqual(
        Exit.succeed({
          found: true,
          instance: app.instances[0]!,
          instanceId: "ins_dev",
          instanceLabel: "development",
        }),
      );
    }),
  );

  it.effect("returns explicit missing state for unknown literal instance ids", () =>
    Effect.gen(function* () {
      expect(yield* resolve("ins_missing_123")).toStrictEqual(
        Exit.succeed({
          found: false,
          instanceId: "ins_missing_123",
          instanceLabel: "ins_missing_123",
        }),
      );
    }),
  );

  it.effect("fails with InstanceNotFoundError when the aliased environment is missing", () =>
    Effect.gen(function* () {
      expect(yield* resolve("prod")).toStrictEqual(
        Exit.fail(
          new InstanceNotFoundError({
            message: "No production instance found for application app_123.",
          }),
        ),
      );
    }),
  );
});
