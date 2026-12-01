import { describe, expect, it } from "@effect/vitest";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import { Exit, Effect } from "effect";
import { frameClose } from "../../test/lib/stubs.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  notARepo,
  type SpawnedCommand,
} from "../../test/lib/platform.ts";
import type { Profile } from "../../startup/config.ts";
import { NotLinkedError, toFailure, UsageError, UserAbortError } from "../../lib/errors.ts";
import { ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";
import { unlinkProgram } from "./unlink.ts";

/** The log output of a test, with ui output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project/packages/web";
const REMOTE = "github.com/acme/web";

const profile: Profile = {
  workspaceId: "",
  appId: "app_123",
  instances: { development: "ins_dev" },
};
const otherProfile: Profile = { ...profile, appId: "app_other" };

/**
 * A `spawn` script run inside a checkout of `REMOTE` rooted at `/project`.
 */
const inRepo = ({ args }: SpawnedCommand) =>
  args[0] === "rev-parse"
    ? { stdout: "/project\n/project/.git\n" }
    : { stdout: "git@github.com:acme/web.git\n" };

interface RunOptions extends FakePlatformOptions {
  readonly profiles?: Record<string, Profile>;
  readonly mode?: "human" | "agent";
}

const runUnlink = Effect.fn("runUnlink")(function* (
  options: { yes?: boolean } = {},
  {
    profiles = { [CWD]: profile, "/elsewhere": otherProfile },
    mode = "human",
    ...platformOptions
  }: RunOptions = {},
) {
  const platform = fakePlatform({
    env: { CLERK_CONFIG_DIR: CONFIG_DIR },
    files: { [CONFIG_PATH]: JSON.stringify({ profiles }) },
    spawn: notARepo,
    ...platformOptions,
  });
  const exit = yield* runCommand(unlinkProgram({ ...options, cwd: CWD }), platform.layer, mode);
  return { exit, platform };
});

const linkedPaths = (platform: ReturnType<typeof fakePlatform>) =>
  Object.keys((JSON.parse(platform.files[CONFIG_PATH]!) as { profiles: object }).profiles);

describe("unlink", () => {
  describe("agent mode", () => {
    it.effect("requires --yes", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit, platform } = yield* runUnlink({}, { mode: "agent" });

        const error = failureOf(exit);
        expect(error).toBeInstanceOf(UsageError);
        expect(error?.message).toBe("Pass --yes to unlink in agent mode.");
        expect(toFailure(error)).toMatchObject({ kind: "cli", exitCode: EXIT_CODE.USAGE });
        expect(linkedPaths(platform)).toStrictEqual([CWD, "/elsewhere"]);
        expect(platform.spawned).toHaveLength(0);
      }),
    );

    it.effect("unlinks without prompting when --yes is passed", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { exit, platform } = yield* runUnlink({ yes: true }, { mode: "agent" });

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(platform.prompted).toHaveLength(0);
        expect(linkedPaths(platform)).toStrictEqual(["/elsewhere"]);
        expect(Bun.stripANSI(captured.out)).toContain(`Unlinked app_123 from ${CWD}`);
      }),
    );
  });

  describe("not linked", () => {
    it.effect.each([["human" as const], ["agent" as const]])(
      "fails with not_linked before opening the frame (%s mode)",
      ([mode]) =>
        Effect.gen(function* () {
          const ui = yield* captureUi;
          yield* captureLog;
          const { exit, platform } = yield* runUnlink(
            { yes: true },
            { mode, profiles: { "/elsewhere": otherProfile } },
          );

          const error = failureOf(exit);
          expect(error).toBeInstanceOf(NotLinkedError);
          expect(error?.message).toBe("This directory is not linked to a Clerk application");
          expect(toFailure(error)).toMatchObject({ kind: "cli", code: ERROR_CODE.NOT_LINKED });
          expect(linkedPaths(platform)).toStrictEqual(["/elsewhere"]);
          expect(ui.out).not.toContain("Unlinking project");
        }),
    );
  });

  describe("confirmation", () => {
    it.effect("skips the prompt with --yes", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit, platform } = yield* runUnlink({ yes: true });

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(platform.prompted).toHaveLength(0);
        expect(linkedPaths(platform)).toStrictEqual(["/elsewhere"]);
      }),
    );

    it.effect("removes the profile when the user confirms", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit, platform } = yield* runUnlink({}, { confirms: [true] });

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(platform.prompted).toStrictEqual([`Unlink app_123 from ${CWD}?`]);
        expect(linkedPaths(platform)).toStrictEqual(["/elsewhere"]);
      }),
    );

    it.effect("names the repository root and removes the profile linked to the remote", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { exit, platform } = yield* runUnlink(
          {},
          {
            confirms: [true],
            spawn: inRepo,
            profiles: { [REMOTE]: profile, "/elsewhere": otherProfile },
          },
        );

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(platform.prompted).toStrictEqual(["Unlink app_123 from /project?"]);
        expect(linkedPaths(platform)).toStrictEqual(["/elsewhere"]);
        expect(Bun.stripANSI(captured.out)).toContain("Unlinked app_123 from /project");
      }),
    );

    it.effect("keeps the profile and leaves the frame open when the user declines", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        const { exit, platform } = yield* runUnlink({}, { confirms: [false] });

        expect(failureOf(exit)).toBeInstanceOf(UserAbortError);
        expect(linkedPaths(platform)).toStrictEqual([CWD, "/elsewhere"]);
        expect(captured.out).not.toContain("Unlinked");
        expect(ui.out).toContain("Unlinking project");
        expect(frameClose(ui.out)).toBeUndefined();
      }),
    );
  });

  describe("output", () => {
    it.effect("prints the unlinked application to stdout", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runUnlink({ yes: true });

        expect(Bun.stripANSI(captured.out)).toContain(`Unlinked app_123 from ${CWD}`);
      }),
    );

    it.effect("opens the frame and closes it with the unlink next steps", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        yield* runUnlink({ yes: true });

        const shown = ui.out + captured.err;
        expect(shown).toContain("Unlinking project");
        expect(shown).toContain(
          "Run `clerk link` to connect this directory to a different application",
        );
        expect(frameClose(ui.out)).toBe("Next steps");
      }),
    );
  });
});
