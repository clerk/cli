import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Option } from "effect";
import { captureLog, runCommand } from "../test/lib/effect.ts";
import {
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  notARepo,
  type SpawnedCommand,
} from "../test/lib/platform.ts";
import { AutoLink, matchKeyToApp } from "./autolink.ts";
import type { Application } from "./plapi.ts";

const CWD = "/project";
const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;

const APPS: Application[] = [
  {
    application_id: "app_123",
    name: "My App",
    instances: [
      {
        instance_id: "ins_dev",
        environment_type: "development",
        publishable_key: "pk_test_abc",
        secret_key: "sk_test_abc",
      },
      {
        instance_id: "ins_prod",
        environment_type: "production",
        publishable_key: "pk_live_abc",
        secret_key: "sk_live_abc",
      },
    ],
  },
  {
    application_id: "app_456",
    name: "Other App",
    instances: [
      {
        instance_id: "ins_dev_2",
        environment_type: "development",
        publishable_key: "pk_test_def",
        secret_key: "sk_test_def",
      },
    ],
  },
];

const NEXT_PACKAGE_JSON = JSON.stringify({ dependencies: { next: "latest" } });

const inRepo =
  (remote: string | undefined) =>
  ({ command, args }: SpawnedCommand) => {
    if (command !== "git") return undefined;
    if (args[0] === "rev-parse") return { stdout: `${CWD}\n${CWD}/.git\n` };
    return remote ? { stdout: `${remote}\n` } : { exitCode: 2 };
  };

function setup(options: FakePlatformOptions = {}) {
  return fakePlatform({
    spawn: notARepo,
    ...options,
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, CLERK_PLATFORM_API_KEY: "ak_test", ...options.env },
    files: { [CONFIG_PATH]: JSON.stringify({ profiles: {} }), ...options.files },
  });
}

const run = <A, E>(
  platform: ReturnType<typeof fakePlatform>,
  program: Effect.Effect<A, E, AutoLink>,
) => runCommand(program, platform.layer, "human");

const profiles = (platform: ReturnType<typeof fakePlatform>) =>
  (JSON.parse(platform.files[CONFIG_PATH]!) as { profiles: Record<string, unknown> }).profiles;

describe("AutoLink.findClerkKeys", () => {
  const find = AutoLink.use((autoLink) => autoLink.findClerkKeys(CWD));

  it.effect("finds nothing when no key is set anywhere", () =>
    Effect.gen(function* () {
      expect(yield* run(setup(), find)).toStrictEqual(Exit.succeed([]));
    }),
  );

  it.effect("finds CLERK_PUBLISHABLE_KEY in the environment", () =>
    Effect.gen(function* () {
      const platform = setup({ env: { CLERK_PUBLISHABLE_KEY: "pk_test_abc" } });

      expect(yield* run(platform, find)).toStrictEqual(
        Exit.succeed([{ key: "pk_test_abc", source: "CLERK_PUBLISHABLE_KEY env var" }]),
      );
    }),
  );

  it.effect("reads the framework's publishable key variable", () =>
    Effect.gen(function* () {
      const platform = setup({
        env: {
          NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_next",
          CLERK_PUBLISHABLE_KEY: "pk_other",
        },
        files: {
          [`${CWD}/package.json`]: NEXT_PACKAGE_JSON,
          [`${CWD}/.env.local`]: "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_file\n",
        },
      });

      expect(yield* run(platform, find)).toStrictEqual(
        Exit.succeed([
          { key: "pk_test_next", source: "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY env var" },
          { key: "pk_test_file", source: ".env.local" },
        ]),
      );
    }),
  );

  it.effect.each<[string, string, string]>([
    [".env", "CLERK_PUBLISHABLE_KEY=pk_test_dotenv\n", "pk_test_dotenv"],
    [".env.local", "CLERK_PUBLISHABLE_KEY=pk_test_local\n", "pk_test_local"],
    [".env", 'CLERK_PUBLISHABLE_KEY="pk_test_quoted"\n', "pk_test_quoted"],
  ])("finds the key in %s (%j)", ([file, contents, key]) =>
    Effect.gen(function* () {
      const platform = setup({ files: { [`${CWD}/${file}`]: contents } });

      expect(yield* run(platform, find)).toStrictEqual(Exit.succeed([{ key, source: file }]));
    }),
  );

  it.effect("lists the environment first, then .env, then .env.local", () =>
    Effect.gen(function* () {
      const platform = setup({
        env: { CLERK_PUBLISHABLE_KEY: "pk_env" },
        files: {
          [`${CWD}/.env`]: "CLERK_PUBLISHABLE_KEY=pk_dotenv\n",
          [`${CWD}/.env.local`]: "CLERK_PUBLISHABLE_KEY=pk_local\n",
        },
      });

      expect(yield* run(platform, find)).toStrictEqual(
        Exit.succeed([
          { key: "pk_env", source: "CLERK_PUBLISHABLE_KEY env var" },
          { key: "pk_dotenv", source: ".env" },
          { key: "pk_local", source: ".env.local" },
        ]),
      );
    }),
  );

  it.effect("a key found twice keeps the last source", () =>
    Effect.gen(function* () {
      const platform = setup({
        env: { CLERK_PUBLISHABLE_KEY: "pk_same" },
        files: { [`${CWD}/.env.local`]: "CLERK_PUBLISHABLE_KEY=pk_same\n" },
      });

      expect(yield* run(platform, find)).toStrictEqual(
        Exit.succeed([{ key: "pk_same", source: ".env.local" }]),
      );
    }),
  );

  it.effect("skips empty values", () =>
    Effect.gen(function* () {
      const platform = setup({
        env: { CLERK_PUBLISHABLE_KEY: "" },
        files: { [`${CWD}/.env`]: "CLERK_PUBLISHABLE_KEY=\n" },
      });

      expect(yield* run(platform, find)).toStrictEqual(Exit.succeed([]));
    }),
  );
});

describe("matchKeyToApp", () => {
  it("matches a development or production publishable key", () => {
    expect(matchKeyToApp([{ key: "pk_live_abc", source: ".env" }], APPS)).toStrictEqual({
      app: APPS[0]!,
      instance: APPS[0]!.instances[1]!,
      source: ".env",
    });
  });

  it("the first key with a match wins", () => {
    const keys = [
      { key: "pk_unknown", source: "CLERK_PUBLISHABLE_KEY env var" },
      { key: "pk_test_def", source: ".env" },
      { key: "pk_test_abc", source: ".env.local" },
    ];

    expect(matchKeyToApp(keys, APPS)?.app.application_id).toBe("app_456");
  });

  it.each([
    ["no key matches", [{ key: "pk_unknown", source: ".env" }], APPS],
    ["a secret key never matches", [{ key: "sk_test_abc", source: ".env" }], APPS],
    ["there are no keys", [], APPS],
    ["there are no apps", [{ key: "pk_test_abc", source: ".env" }], []],
  ])("is undefined when %s", (_, keys, apps) => {
    expect(matchKeyToApp(keys, apps)).toBeUndefined();
  });
});

describe("AutoLink.autolink", () => {
  const autolink = AutoLink.use((autoLink) => autoLink.autolink(CWD));
  const KEY_IN_ENV = { env: { CLERK_PUBLISHABLE_KEY: "pk_test_abc" } };
  const listing = (body: unknown = APPS, status = 200) => ({
    respond: () => jsonResponse(body, status),
  });

  it.effect("does nothing without a detected key, never listing applications", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = setup(listing());

      expect(yield* run(platform, autolink)).toStrictEqual(Exit.succeed(Option.none()));
      expect(platform.requests).toStrictEqual([]);
    }),
  );

  it.effect("links the app whose key matches, under the normalized remote", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const platform = setup({
        ...KEY_IN_ENV,
        ...listing(),
        spawn: inRepo("git@github.com:acme/web.git"),
      });

      const profile = {
        workspaceId: "",
        appId: "app_123",
        appName: "My App",
        instances: { development: "ins_dev", production: "ins_prod" },
      };
      expect(yield* run(platform, autolink)).toStrictEqual(
        Exit.succeed(Option.some({ path: "github.com/acme/web", profile })),
      );
      expect(profiles(platform)).toStrictEqual({ "github.com/acme/web": profile });
      expect(Bun.stripANSI(captured.err)).toContain(
        "Auto-linked to My App (detected key in CLERK_PUBLISHABLE_KEY env var)",
      );
    }),
  );

  it.effect.each<[string, FakePlatformOptions["spawn"], string]>([
    ["the repository identifier without a remote", inRepo(undefined), `${CWD}/.git`],
    ["the directory outside a repository", notARepo, CWD],
  ])("falls back to %s", ([, spawn, path]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = setup({
        files: { [`${CWD}/.env`]: "CLERK_PUBLISHABLE_KEY=pk_test_def\n" },
        ...listing(),
        spawn,
      });

      yield* run(platform, autolink);

      expect(profiles(platform)).toStrictEqual({
        [path]: {
          workspaceId: "",
          appId: "app_456",
          appName: "Other App",
          instances: { development: "ins_dev_2" },
        },
      });
    }),
  );

  it.effect.each<[string, FakePlatformOptions]>([
    ["listing fails", listing({ errors: [] }, 500)],
    ["not signed in", { respond: () => jsonResponse(APPS), env: { CLERK_PLATFORM_API_KEY: "" } }],
    ["no app matches the key", listing([APPS[1]])],
  ])("does nothing when %s", ([, options]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = setup({ ...options, env: { ...KEY_IN_ENV.env, ...options.env } });

      expect(yield* run(platform, autolink)).toStrictEqual(Exit.succeed(Option.none()));
      expect(profiles(platform)).toStrictEqual({});
    }),
  );

  it.effect("does nothing when the matched app has no development instance", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const productionOnly = { ...APPS[0]!, instances: [APPS[0]!.instances[1]!] };
      const platform = setup({
        env: { CLERK_PUBLISHABLE_KEY: "pk_live_abc" },
        ...listing([productionOnly]),
      });

      expect(yield* run(platform, autolink)).toStrictEqual(Exit.succeed(Option.none()));
      expect(profiles(platform)).toStrictEqual({});
      expect(captured.err).not.toContain("Auto-linked");
    }),
  );
});
