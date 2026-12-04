import { describe, expect, it } from "@effect/vitest";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import { Effect, Exit } from "effect";
import {
  failureOf,
  jsonResponse,
  type RecordedRequest,
  reportedFailureOf,
} from "../../test/lib/platform.ts";
import {
  DEV_INSTANCE,
  LINKED_PROFILE,
  PK_TEST,
  USERS_CWD,
  usersPlatform,
  type UsersPlatformOptions,
} from "../../test/lib/users.ts";
import {
  InstanceNotFoundError,
  InvalidKeyFormatError,
  NotLinkedError,
  UsageError,
  toFailure,
} from "../../lib/errors.ts";
import { Output } from "../../lib/ui.ts";
import { usersOpenProgram, type UsersOpenOptions } from "./open.ts";

/** The log output of a test, with ui output kept off the terminal. */
const logOutput = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

const DASHBOARD = "https://dashboard.clerk.com";
const LINKED_URL = `${DASHBOARD}/apps/app_linked/instances/ins_dev/users/user_123`;

const linked: UsersPlatformOptions = { profiles: { [USERS_CWD]: LINKED_PROFILE } };

/** BAPI's instance, with the `workspace_id` that says whether it is claimed. */
const claimed = (workspaceId: string | null): UsersPlatformOptions => ({
  instance: { object: "instance", id: "ins_dev", workspace_id: workspaceId },
});

/** The Backend API instance reads a run made, by the key each sent. */
const instanceReads = (requests: ReadonlyArray<RecordedRequest>) =>
  requests
    .filter((r) => new URL(r.url).pathname === "/v1/instance")
    .map((r) => r.headers.authorization);

function setup(platformOptions: UsersPlatformOptions = {}) {
  const platform = usersPlatform(platformOptions);
  const run = (options: UsersOpenOptions, mode: "human" | "agent" = "human") =>
    runCommand(usersOpenProgram({ cwd: USERS_CWD, ...options }), platform.layer, mode);
  const opened = () =>
    platform.spawned.filter(({ command }) => command !== "git").map(({ args }) => args.at(-1));
  return { run, platform, opened };
}

describe("users open", () => {
  it.effect("opens a known user's page in the linked instance without any request", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { run, platform, opened } = setup(linked);

      const exit = yield* run({ userId: "user_123" });

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(opened()).toEqual([LINKED_URL]);
      expect(platform.requests).toHaveLength(0);
      expect(Bun.stripANSI(captured.err)).toContain(
        "↗ Opening Linked App (development) → users/user_123",
      );
      expect(captured.err).toContain(LINKED_URL);
      expect(ui.out).toContain("Opening user");
    }),
  );

  it.effect(
    "inside an open frame, such as the users menu's, draws its own nested frame, whose close ends both",
    () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const { platform, opened } = setup(linked);

        const exit = yield* runCommand(
          Effect.gen(function* () {
            const output = yield* Output;
            yield* output.withGutter(
              "Managing users",
              usersOpenProgram({ cwd: USERS_CWD, userId: "user_123" }),
            );
          }),
          platform.layer,
          "human",
        );

        expect(exit).toEqual(Exit.succeed(undefined));
        expect(opened()).toEqual([LINKED_URL]);
        const out = Bun.stripANSI(ui.out);
        expect(out.match(/^┌ {2}.*$/gm)).toStrictEqual(["┌  Managing users", "┌  Opening user"]);
        expect(out.match(/^└ {2}.*$/gm)).toStrictEqual(["└  Done"]);
      }),
  );

  it.effect.each([
    { label: "human mode", mode: "human" as const },
    { label: "agent mode", mode: "agent" as const },
  ])("--print writes only the URL to stdout in $label", ({ mode }) =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { run, opened } = setup(linked);

      yield* run({ userId: "user_123", print: true }, mode);

      expect(captured.out).toBe(LINKED_URL);
      expect(opened()).toEqual([]);
      expect(ui.out).toBe("");
    }),
  );

  it.effect("agent mode describes the page as JSON without opening a browser", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run, opened } = setup(linked);

      yield* run({ userId: "user_123" }, "agent");

      expect(JSON.parse(captured.out)).toEqual({
        url: LINKED_URL,
        appId: "app_linked",
        appName: "Linked App",
        instanceId: "ins_dev",
        instanceLabel: "development",
        userId: "user_123",
      });
      expect(opened()).toEqual([]);
    }),
  );

  it.effect("--app matching the linked profile reads the target from it", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run, platform } = setup(linked);

      yield* run({ userId: "user_123", app: "app_linked", print: true });

      expect(captured.out).toBe(LINKED_URL);
      expect(platform.requests).toHaveLength(0);
    }),
  );

  it.effect("--app elsewhere resolves the target over PLAPI", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup({ apps: { app_123: [DEV_INSTANCE] } });

      yield* run({ userId: "user_123", app: "app_123", print: true });

      expect(captured.out).toBe(`${DASHBOARD}/apps/app_123/instances/ins_dev/users/user_123`);
    }),
  );

  it.effect("--secret-key with --app reads the instance from BAPI", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup({ instance: { id: "ins_dev", publishable_key: PK_TEST } });

      yield* run(
        { userId: "user_123", secretKey: "sk_test_raw", app: "app_123", print: true },
        "agent",
      );

      expect(captured.out).toBe(`${DASHBOARD}/apps/app_123/instances/ins_dev/users/user_123`);
    }),
  );

  describe("--secret-key without a resolvable dashboard target", () => {
    // A different key in this directory must not speak for the one passed.
    const localKey = { [`${USERS_CWD}/.env.local`]: "CLERK_SECRET_KEY=sk_test_local\n" };

    it.effect("classifies the passed key, not the directory's", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { run, platform, opened } = setup({ ...claimed(null), files: localKey });

        const exit = yield* run({ userId: "user_123", secretKey: "sk_test_raw" }, "agent");

        const error = failureOf(exit);
        expect(error).toBeInstanceOf(InstanceNotFoundError);
        expect(toFailure(error).message).toMatch(
          /secret key from the `--secret-key` flag belongs to an unclaimed/,
        );
        expect(instanceReads(platform.requests)).toEqual(["Bearer sk_test_raw"]);
        expect(opened()).toEqual([]);
      }),
    );

    it.effect("points a claimed passed key at `--app`, as not_linked", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { run } = setup(claimed("org_123"));

        const exit = yield* run({ userId: "user_123", secretKey: "sk_test_raw" }, "agent");

        const error = failureOf(exit);
        expect(error).toBeInstanceOf(NotLinkedError);
        expect(toFailure(error)).toMatchObject({
          message: expect.stringContaining("or pass `--app <id>`"),
          code: "not_linked",
        });
      }),
    );

    it.effect("rejects a passed key that isn't a secret key before asking Clerk", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { run, platform } = setup(claimed(null));

        const exit = yield* run({ userId: "user_123", secretKey: "ak_test_wrong" }, "agent");

        const error = failureOf(exit);
        expect(error).toBeInstanceOf(InvalidKeyFormatError);
        expect(toFailure(error).message).toMatch(/Expected a Secret key/);
        expect(instanceReads(platform.requests)).toEqual([]);
      }),
    );
  });

  it.effect("keeps the not-linked error in agent mode with no target", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run } = setup();

      const exit = yield* run({ userId: "user_123" }, "agent");

      expect(failureOf(exit)).toBeInstanceOf(NotLinkedError);
    }),
  );

  it.effect.each(["user-123", "usr_123", "user_"])("rejects the malformed user ID %s", (userId) =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run } = setup(linked);

      const exit = yield* run({ userId });

      expect(failureOf(exit)).toEqual(
        new UsageError({ message: `Invalid user ID '${userId}'. Expected format: user_<id>.` }),
      );
    }),
  );

  describe("on an unclaimed keyless application", () => {
    const keyless: UsersPlatformOptions = {
      files: { [`${USERS_CWD}/.env.local`]: "CLERK_SECRET_KEY=sk_test_keyless\n" },
    };

    it.effect("says the application is unclaimed and how to inspect the user now", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { run } = setup({ ...keyless, ...claimed(null) });

        const exit = yield* run({ userId: "user_123" }, "agent");

        const error = failureOf(exit);
        expect(error).toBeInstanceOf(InstanceNotFoundError);
        const message = toFailure(error).message;
        expect(message).toContain("unclaimed accountless application");
        expect(message).toContain("clerk auth login");
        expect(message).toContain("clerk api /users/user_123");
      }),
    );

    // Any `sk_` key lands here, so a claimed application's key does too.
    it.effect("points a claimed application at `clerk link`, without calling it unclaimed", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { run } = setup({ ...keyless, ...claimed("org_123") });

        const exit = yield* run({ userId: "user_123" }, "agent");

        const error = failureOf(exit);
        expect(error).toBeInstanceOf(NotLinkedError);
        const message = toFailure(error).message;
        expect(message).toContain("This application belongs to a Clerk account");
        expect(message).toContain("Run `clerk link` (or pass `--app <id>`)");
        expect(message).toContain("clerk api /users/user_123");
        expect(message).not.toContain("unclaimed");
      }),
    );

    it.effect("covers both cases when Clerk can't say whether the application is claimed", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { run } = setup(keyless);

        const exit = yield* run({ userId: "user_123" }, "agent");

        const message = reportedFailureOf(exit).message;
        expect(message).toContain("If this application is unclaimed, run `clerk auth login`");
        expect(message).toContain("If it belongs to a Clerk account, run `clerk link`");
      }),
    );

    it.effect("does not hijack an explicit --app target", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { run } = setup({ ...keyless, apps: { app_123: [DEV_INSTANCE] } });

        yield* run({ userId: "user_123", app: "app_123", print: true }, "agent");

        expect(captured.out).toBe(`${DASHBOARD}/apps/app_123/instances/ins_dev/users/user_123`);
      }),
    );
  });

  describe("without a user ID", () => {
    it.effect("picks a user in human mode and opens their page", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { run, platform, opened } = setup({
          ...linked,
          apps: { app_linked: [DEV_INSTANCE] },
          users: () => jsonResponse([{ id: "user_456", first_name: "Bob" }]),
          search: async (options) => {
            const choices = await options.source(undefined);
            return (choices[0] as { value: string }).value;
          },
        });

        const exit = yield* run({});

        expect(exit).toEqual(Exit.succeed(undefined));
        expect(platform.prompted).toEqual(["Pick a user to open in the dashboard:"]);
        expect(opened()).toEqual([`${DASHBOARD}/apps/app_linked/instances/ins_dev/users/user_456`]);
      }),
    );

    describe("with --secret-key and no resolvable dashboard target", () => {
      it.effect("refuses an unclaimed key before the picker, pointing at claiming it", () =>
        Effect.gen(function* () {
          yield* logOutput;
          const { run, platform } = setup({ ...claimed(null), search: async () => "user_456" });

          const exit = yield* run({ secretKey: "sk_test_raw" });

          const message = reportedFailureOf(exit).message;
          expect(message).toContain(
            "secret key from the `--secret-key` flag belongs to an unclaimed accountless application",
          );
          expect(message).toContain("clerk auth login");
          expect(instanceReads(platform.requests)).toEqual(["Bearer sk_test_raw"]);
          expect(platform.prompted).toEqual([]);
        }),
      );

      it.effect("refuses a claimed key before the picker, pointing at `--app`, as not_linked", () =>
        Effect.gen(function* () {
          yield* logOutput;
          const { run, platform } = setup({
            ...claimed("org_123"),
            search: async () => "user_456",
          });

          const exit = yield* run({ secretKey: "sk_test_raw" });

          const error = failureOf(exit);
          expect(error).toBeInstanceOf(NotLinkedError);
          expect(toFailure(error).message).toContain("or pass `--app <id>`");
          expect(platform.prompted).toEqual([]);
        }),
      );

      // `--instance` skips the claim check, but `--app` is still missing.
      it.effect("with --instance, refuses before the picker with the usage error", () =>
        Effect.gen(function* () {
          yield* logOutput;
          const { run, platform } = setup({
            ...claimed(null),
            search: async () => "user_456",
          });

          const exit = yield* run({ secretKey: "sk_test_raw", instance: "ins_dev" });

          expect((failureOf(exit) as UsageError).message).toContain(
            "Cannot build a dashboard URL from --secret-key alone",
          );
          // Only the resolver's own read of the instance: no claim check.
          expect(instanceReads(platform.requests)).toEqual(["Bearer sk_test_raw"]);
          expect(platform.prompted).toEqual([]);
        }),
      );
    });

    it.effect("is a usage error in agent mode, without picking", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { run, platform } = setup(linked);

        const exit = yield* run({}, "agent");

        expect(failureOf(exit)).toEqual(
          new UsageError({
            message: "User ID is required in agent mode. Pass it as a positional argument.",
          }),
        );
        expect(platform.prompted).toEqual([]);
      }),
    );
  });
});
