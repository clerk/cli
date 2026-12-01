import { describe, expect, it } from "@effect/vitest";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import { Exit, Effect } from "effect";
import { failureOf, jsonResponse } from "../../test/lib/platform.ts";
import { frameClose } from "../../test/lib/stubs.ts";
import { DEV_INSTANCE, isRequest, usersPlatform } from "../../test/lib/users.ts";
import { UsageError, UserAbortError } from "../../lib/errors.ts";
import { UserAbortError as StartupUserAbortError } from "../../startup/errors.ts";
import type { SelectOptions } from "../../lib/prompts.ts";
import { usersMenuProgram } from "./menu.ts";

/** The log output of a test, with ui output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

describe("users menu", () => {
  it.effect("runs the chosen action inside one frame with the targeting flags", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      let asked: SelectOptions<unknown> | undefined;
      const platform = usersPlatform({
        apps: { app_123: [DEV_INSTANCE] },
        users: () => jsonResponse([{ id: "user_1", first_name: "Alice" }]),
        select: async (options) => {
          asked = options;
          return "list";
        },
      });

      const exit = yield* runCommand(usersMenuProgram({ app: "app_123" }), platform.layer, "human");

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(asked?.message).toBe("What would you like to do?");
      expect(asked?.choices).toEqual([
        { value: "create", name: "Create user", description: "Create a new user" },
        {
          value: "list",
          name: "List users",
          description: "List users with filters and pagination",
        },
        {
          value: "open",
          name: "Open user in dashboard",
          description: "Open a user's profile page in the Clerk dashboard",
        },
      ]);
      expect(platform.requests.filter(isRequest("GET", "/v1/users"))).toHaveLength(1);
      expect(captured.err).toContain("Alice");
      expect(ui.out).toContain("Managing users");
      expect(ui.out).not.toContain("Listing users");
      expect(frameClose(ui.out)).toBe("Done");
    }),
  );

  it.effect("a cancelled menu fails with UserAbortError and leaves the frame open", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      yield* captureLog;
      const platform = usersPlatform({ select: () => Promise.reject(new StartupUserAbortError()) });

      const exit = yield* runCommand(usersMenuProgram(), platform.layer, "human");

      expect(failureOf(exit)).toBeInstanceOf(UserAbortError);
      expect(ui.out).toContain("Managing users");
      expect(frameClose(ui.out)).toBeUndefined();
    }),
  );

  it.effect("an action that closes its own frame leaves one closing bracket", () =>
    Effect.gen(function* () {
      // Without a UI stream, the frames and the action's lines share stderr, in order.
      const captured = yield* captureLog;
      const platform = usersPlatform({
        apps: { app_123: [DEV_INSTANCE] },
        select: async () => "open",
        search: async () => "user_1",
      });

      const exit = yield* runCommand(usersMenuProgram({ app: "app_123" }), platform.layer, "human");

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(Bun.stripANSI(captured.err)).toBe(
        "┌  Managing users\n\n" +
          "┌  Opening user\n\n" +
          "│  ↗ Opening My App (development) → users/user_1\n" +
          "│    https://dashboard.clerk.com/apps/app_123/instances/ins_dev/users/user_1\n" +
          "│\n└  Done\n\n",
      );
    }),
  );

  it.effect("a failed action leaves the frame open for its error", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      yield* captureLog;
      const platform = usersPlatform({
        apps: { app_123: [DEV_INSTANCE] },
        users: () => new Response('{"errors":[{"message":"boom"}]}', { status: 500 }),
        select: async () => "list",
      });

      const exit = yield* runCommand(usersMenuProgram({ app: "app_123" }), platform.layer, "human");

      expect(Exit.isFailure(exit)).toBe(true);
      expect(ui.out).toContain("Managing users");
      expect(frameClose(ui.out)).toBeUndefined();
    }),
  );

  it.effect("agent mode lists the actions and asks for a subcommand", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const platform = usersPlatform();

      const exit = yield* runCommand(usersMenuProgram(), platform.layer, "agent");

      expect(failureOf(exit)).toEqual(
        new UsageError({ message: "Pass a subcommand. Example: clerk users list" }),
      );
      expect(captured.err).toContain("clerk users requires a subcommand. Available actions:");
      expect(captured.err).toContain(`  ${"create".padEnd(16)} Create a new user`);
      expect(captured.err).toContain(
        `  ${"list".padEnd(16)} List users with filters and pagination`,
      );
      expect(platform.prompted).toEqual([]);
    }),
  );
});
