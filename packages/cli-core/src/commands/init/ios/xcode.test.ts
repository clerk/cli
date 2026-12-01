import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { toFailure } from "../../../lib/errors.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  type ProcessResult,
  type SpawnedCommand,
} from "../../../test/lib/platform.ts";
import { Xcode } from "./xcode.ts";

const LICENSE = "You have not agreed to the Xcode license agreements.";
const BETA = "/Applications/Xcode-beta.app/Contents/Developer";

/** `xcodebuild -version` as the Xcode at `developerDir` (the default one when unset) answers. */
const versions =
  (byDirectory: Record<string, ProcessResult>) =>
  ({ args, env }: SpawnedCommand): ProcessResult | undefined =>
    args[0] === "-version" ? byDirectory[env?.DEVELOPER_DIR ?? "default"] : undefined;

const run = Effect.fnUntraced(function* (command: string[], options: FakePlatformOptions) {
  const platform = fakePlatform(options);
  const exit = yield* Effect.exit(
    Effect.gen(function* () {
      const xcode = yield* Xcode;
      const output = yield* xcode.run(command, "/project");
      return { output, note: yield* xcode.nonDefaultNote };
    }).pipe(Effect.provide(Xcode.layer), Effect.provide(platform.layer)),
  );
  const failure = failureOf(exit);
  return {
    exit,
    error: failure === undefined ? undefined : toFailure(failure),
    spawned: platform.spawned,
  };
});

describe("Xcode.run", () => {
  it.effect("an Xcode that fails for its own reason is left to report it", () =>
    Effect.gen(function* () {
      // Like an Xcode whose license hasn't been accepted: every xcodebuild command exits 69.
      const { error, spawned } = yield* run(
        ["xcodebuild", "-project", "MyApp.xcodeproj", "-list"],
        {
          spawn: () => ({ exitCode: 69, stderr: LICENSE }),
        },
      );

      // No substitute Xcode: the real command runs and shows xcodebuild's own message.
      expect(error?.message).toBe(
        `\`xcodebuild -project MyApp.xcodeproj -list\` exited with code 69.\n\nXcode reported:\n${LICENSE}`,
      );
      expect(spawned.map(({ args, env }) => [args.join(" "), env])).toEqual([
        ["-version", undefined],
        ["-project MyApp.xcodeproj -list", undefined],
      ]);
    }),
  );

  it.effect("a JSON project uses a newer Xcode from /Applications, and says why", () =>
    Effect.gen(function* () {
      const { exit, spawned } = yield* run(["xcodebuild", "-project", "MyApp.xcodeproj", "-list"], {
        files: {
          "/project/MyApp.xcodeproj/project.xcproj": "{}",
          [`${BETA}/usr/bin/xcodebuild`]: "",
        },
        spawn: (command) =>
          versions({
            default: { stdout: "Xcode 16.4\nBuild version 16F6\n" },
            [BETA]: { stdout: "Xcode 27.0\nBuild version 27A1\n" },
          })(command) ?? { stdout: "Targets: MyApp" },
      });

      expect(exit).toMatchObject({
        _tag: "Success",
        value: {
          output: "Targets: MyApp",
          note: "Using Xcode 27.0 (/Applications/Xcode-beta.app): the default Xcode 16.4 can't open project.xcproj projects.",
        },
      });
      expect(spawned.at(-1)).toMatchObject({
        args: ["-project", "MyApp.xcodeproj", "-list"],
        cwd: "/project",
        env: { DEVELOPER_DIR: BETA },
      });
    }),
  );

  it.effect(
    "only the Command Line Tools, and no Xcode to switch to, explains how to install one",
    () =>
      Effect.gen(function* () {
        const { error, spawned } = yield* run(
          ["xcodebuild", "-project", "MyApp.xcodeproj", "-list"],
          {
            spawn: () => ({
              exitCode: 1,
              stderr:
                "xcode-select: error: tool 'xcodebuild' requires Xcode, but active developer directory is a command line tools instance",
            }),
          },
        );

        expect(error).toMatchObject({
          code: "ios_setup_blocked",
          message: expect.stringContaining("the selected developer directory isn't a full Xcode"),
        });
        expect(spawned).toHaveLength(1);
      }),
  );

  it.effect("an unaccepted license on the only other Xcode says how to accept it", () =>
    Effect.gen(function* () {
      const { error } = yield* run(["xcodebuild", "-project", "MyApp.xcodeproj", "-list"], {
        files: { [`${BETA}/usr/bin/xcodebuild`]: "" },
        spawn: versions({
          default: {
            exitCode: 1,
            stderr: "requires Xcode, but this is a command line tools instance",
          },
          [BETA]: { exitCode: 69, stderr: LICENSE },
        }),
      });

      expect(error?.message).toContain(
        `/Applications/Xcode-beta.app needs its license accepted. Open it once, or run \`sudo DEVELOPER_DIR="${BETA}" xcodebuild -license accept\``,
      );
    }),
  );

  it.effect("a command that can't start explains how to set Xcode up", () =>
    Effect.gen(function* () {
      const { error } = yield* run(["xcrun", "simctl", "list"], {
        spawn: () => ({ notFound: true }),
      });

      expect(error).toMatchObject({
        code: "ios_setup_blocked",
        message: expect.stringMatching(/^Xcode could not start \(.+\)\. Install Xcode/),
      });
    }),
  );

  // Live: the fake platform brings its own TestClock, and the command must get to print on
  // the live clock before that one jumps past the ten-minute limit.
  it.live("a command that times out shows what Xcode printed before it was stopped", () =>
    Effect.gen(function* () {
      const command = ["xcodebuild", "-resolvePackageDependencies", "-project", "MyApp.xcodeproj"];
      const platform = fakePlatform({
        spawn: ({ args }) =>
          args[0] === "-version"
            ? { stdout: "Xcode 16.4\nBuild version 16F6\n" }
            : { stderr: "Fetching https://github.com/clerk/clerk-ios\n", hang: true },
      });
      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          const xcode = yield* Xcode;
          const fiber = yield* Effect.forkChild(xcode.run(command, "/project"));
          // Let the command start and print, then pass its ten-minute limit on the fake
          // platform's TestClock.
          yield* TestClock.withLive(Effect.sleep("10 millis"));
          yield* TestClock.adjust("10 minutes");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(Xcode.layer), Effect.provide(platform.layer)),
      );

      expect(toFailure(failureOf(exit)).message).toBe(
        `\`${command.join(" ")}\` was stopped or timed out.\n\nXcode reported:\nFetching https://github.com/clerk/clerk-ios`,
      );
    }),
  );
});
