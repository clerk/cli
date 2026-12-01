import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { UPDATE_CACHE_FILE } from "../../startup/constants.ts";
import { toFailure } from "../../lib/errors.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  type ProcessResult,
  type SpawnedCommand,
} from "../../test/lib/platform.ts";
import { frameClose } from "../../test/lib/stubs.ts";
import { updateProgram, type UpdateOptions } from "./update.ts";

const NPM_ROOT = "/usr/local/lib/node_modules";
const NPM_BIN_DIR = `${NPM_ROOT}/clerk/bin`;
const NPM_CLERK = `${NPM_BIN_DIR}/clerk`;
const BREW_BIN_DIR = "/opt/homebrew/Cellar/clerk/1.0.0/bin";
const BREW_CLERK = `${BREW_BIN_DIR}/clerk`;
const STANDALONE_DIR = "/home/u/.local/bin";
const STANDALONE_CLERK = `${STANDALONE_DIR}/clerk`;

/**
 * The machine `clerk update` runs on: which clerk installs are on PATH, which
 * one is running, and how its processes answer.
 */
interface Machine {
  /** Directories on PATH, each holding an executable `clerk`. */
  readonly path?: ReadonlyArray<string>;
  /** The running binary. */
  readonly execPath?: string;
  /** Dist-tags the registry publishes. */
  readonly distTags?: Record<string, string>;
  /** Outcome of each spawned process, before the npm-root default. */
  readonly spawn?: (command: SpawnedCommand) => ProcessResult | undefined;
  readonly env?: Record<string, string>;
  readonly confirms?: ReadonlyArray<boolean>;
  readonly respond?: FakePlatformOptions["respond"];
}

function machine({
  path = [NPM_BIN_DIR],
  execPath = `${NPM_ROOT}/@clerk/cli-linux-x64/bin/clerk`,
  distTags = { latest: "2.0.0", canary: "2.1.0-canary.1" },
  spawn,
  env = {},
  confirms,
  respond,
}: Machine = {}) {
  const binaries = path.map((dir) => `${dir}/clerk`);
  return fakePlatform({
    env: {
      PATH: path.join(":"),
      BUN_INSTALL: "/nonexistent/bun",
      ASDF_DATA_DIR: "/nonexistent/asdf",
      SHELL: "/bin/zsh",
      ...env,
    },
    files: Object.fromEntries(binaries.map((bin) => [bin, "old clerk"])),
    executables: binaries,
    binary: { version: "1.0.0", isDevBuild: false, execPath },
    confirms,
    respond: respond ?? (() => jsonResponse({ "dist-tags": distTags })),
    spawn: (command) =>
      spawn?.(command) ??
      (command.command === "npm" && command.args[0] === "root"
        ? { stdout: `${NPM_ROOT}\n` }
        : command.args[0] === "root" || command.args[0] === "global"
          ? { exitCode: 1 }
          : undefined),
  });
}

const runUpdate = Effect.fn("runUpdate")(function* (
  options: UpdateOptions,
  platform = machine(),
  mode: "human" | "agent" = "human",
) {
  const exit = yield* runCommand(updateProgram(options), platform.layer, mode);
  return { exit, platform };
});

/** The global installs the run attempted, as command lines. */
const installs = (platform: ReturnType<typeof machine>) =>
  platform.spawned
    .filter(({ args }) => args.includes("-g") || args[0] === "upgrade")
    .filter(({ args }) => args[0] !== "root")
    .map(({ command, args }) => [command, ...args].join(" "));

const handlerFailure = (exit: Exit.Exit<unknown, unknown>) => {
  const error = toFailure(failureOf(exit));
  return { message: error.message, code: error.kind === "cli" ? error.code : undefined };
};

/** The `ui.*` and `log.*` output of a test; `err()` is stderr without colour. */
const output = Effect.gen(function* () {
  const ui = yield* captureUi;
  const captured = yield* captureLog;
  return { captured, ui, err: () => Bun.stripANSI(captured.err) };
});

describe("update (Effect)", () => {
  it.effect("a development build doesn't check for updates", () =>
    Effect.gen(function* () {
      const { ui, err } = yield* output;
      const platform = fakePlatform({ binary: { version: "1.0.0-dev", isDevBuild: true } });

      const { exit } = yield* runUpdate({}, platform);

      expect(exit).toStrictEqual(Exit.void);
      expect(err()).toContain("Running development build (1.0.0-dev); update not applicable.");
      expect(platform.requests).toHaveLength(0);
      expect(ui.out).toBe("");
    }),
  );

  describe("already up to date", () => {
    it.effect("says so and installs nothing", () =>
      Effect.gen(function* () {
        const { ui, err } = yield* output;
        const { exit, platform } = yield* runUpdate({}, machine({ distTags: { latest: "1.0.0" } }));

        expect(exit).toStrictEqual(Exit.void);
        expect(err()).toContain("✓ Already on latest (1.0.0)");
        expect(ui.out).toContain("Checking for updates");
        expect(frameClose(ui.out)).toBe("Up to date");
        expect(installs(platform)).toEqual([]);
      }),
    );

    it.effect("mentions other installs found on PATH", () =>
      Effect.gen(function* () {
        const { err } = yield* output;
        yield* runUpdate(
          {},
          machine({ distTags: { latest: "1.0.0" }, path: [NPM_BIN_DIR, STANDALONE_DIR] }),
        );

        expect(err()).toContain("Also found 1 other clerk install:");
        expect(err()).toContain(
          `${STANDALONE_CLERK} (unknown) - unknown installer (not a package-manager-owned binary)`,
        );
        expect(err()).toContain("Run clerk update --all to update them too.");
      }),
    );
  });

  describe("update available", () => {
    it.effect("with --yes, installs the latest release through the owning package manager", () =>
      Effect.gen(function* () {
        const { ui, err } = yield* output;
        const { exit, platform } = yield* runUpdate({ yes: true });

        expect(exit).toStrictEqual(Exit.void);
        expect(err()).toContain("Current: 1.0.0");
        expect(err()).toContain("Latest:  2.0.0");
        expect(err()).toContain(`Target:  ${NPM_CLERK} (npm)`);
        expect(installs(platform)).toEqual(["npm install -g clerk@2.0.0"]);
        expect(ui.out).toContain(`Updated npm: ${NPM_CLERK}`);
        expect(frameClose(ui.out)).toBe("Successfully updated to 2.0.0");
        expect(err()).toContain(
          "If `clerk` still points to the old binary, run `hash -r` or open a new shell.",
        );
      }),
    );

    it.effect("records the installed version for the update notification", () =>
      Effect.gen(function* () {
        yield* output;
        const { platform } = yield* runUpdate({ yes: true });

        expect(JSON.parse(platform.files[UPDATE_CACHE_FILE]!)).toMatchObject({
          latest: "2.0.0",
          distTag: "latest",
        });
      }),
    );

    it.effect("asks before installing", () =>
      Effect.gen(function* () {
        yield* output;
        const platform = machine({ confirms: [true] });

        yield* runUpdate({}, platform);

        expect(platform.prompted).toEqual(["Update clerk 1.0.0 → 2.0.0?"]);
        expect(installs(platform)).toEqual(["npm install -g clerk@2.0.0"]);
      }),
    );

    it.effect("declining the prompt cancels without installing", () =>
      Effect.gen(function* () {
        const { ui } = yield* output;
        const { exit, platform } = yield* runUpdate({}, machine({ confirms: [false] }));

        expect(exit).toStrictEqual(Exit.void);
        expect(installs(platform)).toEqual([]);
        expect(frameClose(ui.out)).toBe("Update cancelled");
        expect(platform.files[UPDATE_CACHE_FILE]).toBeUndefined();
      }),
    );

    it.effect("fish needs no rehash hint", () =>
      Effect.gen(function* () {
        const { err } = yield* output;
        yield* runUpdate({ yes: true }, machine({ env: { SHELL: "/usr/bin/fish" } }));

        expect(err()).not.toContain("hash -r");
      }),
    );
  });

  describe("channel selection", () => {
    it.effect("--channel picks the release channel", () =>
      Effect.gen(function* () {
        const { err } = yield* output;
        const { platform } = yield* runUpdate({ yes: true, channel: "canary" });

        expect(err()).toContain("Latest:  2.1.0-canary.1 (canary)");
        expect(installs(platform)).toEqual(["npm install -g clerk@2.1.0-canary.1"]);
        expect(JSON.parse(platform.files[UPDATE_CACHE_FILE]!)).toMatchObject({ distTag: "canary" });
      }),
    );

    it.effect("CLERK_UPDATE_CHANNEL picks the channel when --channel is absent", () =>
      Effect.gen(function* () {
        yield* output;
        const { platform } = yield* runUpdate(
          { yes: true },
          machine({ env: { CLERK_UPDATE_CHANNEL: "canary" } }),
        );

        expect(installs(platform)).toEqual(["npm install -g clerk@2.1.0-canary.1"]);
      }),
    );

    it.effect("a channel the registry doesn't publish is a usage error", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* runUpdate({ channel: "nightly" });

        expect(handlerFailure(exit)).toStrictEqual({
          message: 'Release channel "nightly" does not exist.',
          code: ERROR_CODE.USAGE_ERROR,
        });
      }),
    );

    it.effect("Homebrew can't follow a prerelease channel", () =>
      Effect.gen(function* () {
        const { ui, err } = yield* output;
        const { exit, platform } = yield* runUpdate(
          { channel: "canary" },
          machine({ path: [BREW_BIN_DIR], execPath: BREW_CLERK }),
        );

        expect(exit).toStrictEqual(Exit.void);
        expect(err()).toContain(
          "Cannot auto-update: Homebrew has no canary tap; update only works on the stable channel",
        );
        expect(err()).toContain("Run: brew upgrade clerk");
        expect(installs(platform)).toEqual([]);
        expect(ui.out).toContain("Update required manual action");
      }),
    );
  });

  it.effect("a binary no package manager owns gets reinstall instructions", () =>
    Effect.gen(function* () {
      const { err } = yield* output;
      const { platform } = yield* runUpdate(
        { yes: true },
        machine({ path: [STANDALONE_DIR], execPath: STANDALONE_CLERK }),
      );

      expect(err()).toContain(
        "Cannot auto-update: unknown installer (not a package-manager-owned binary)",
      );
      expect(err()).toContain(
        "This binary appears to be installed outside any known package manager.",
      );
      expect(err()).toContain("bun add -g clerk@2.0.0");
      expect(err()).toContain("npm install -g clerk@2.0.0");
      expect(installs(platform)).toEqual([]);
    }),
  );

  describe("agent mode", () => {
    it.effect("without --yes, says how to proceed and installs nothing", () =>
      Effect.gen(function* () {
        const { ui, err } = yield* output;
        const { exit, platform } = yield* runUpdate({}, machine(), "agent");

        expect(exit).toStrictEqual(Exit.void);
        expect(err()).toContain("Run `clerk update --yes` to proceed.");
        expect(installs(platform)).toEqual([]);
        expect(platform.prompted).toEqual([]);
        expect(ui.out).toBe("");
      }),
    );

    it.effect("with --yes, installs without a frame or prompt", () =>
      Effect.gen(function* () {
        const { ui } = yield* output;
        const { platform } = yield* runUpdate({ yes: true }, machine(), "agent");

        expect(installs(platform)).toEqual(["npm install -g clerk@2.0.0"]);
        expect(ui.out).toBe("");
      }),
    );
  });

  describe("failure", () => {
    it.effect("an unreachable registry fails with a network hint", () =>
      Effect.gen(function* () {
        const { ui } = yield* output;
        const { exit } = yield* runUpdate(
          {},
          machine({
            respond: () => {
              throw new Error("ECONNREFUSED");
            },
          }),
        );

        expect(handlerFailure(exit)).toStrictEqual({
          message: "Could not reach npm registry. Check your network connection.",
          code: ERROR_CODE.REGISTRY_UNREACHABLE,
        });
        // The frame is left open for the error that follows.
        expect(ui.out).toContain("Checking for updates");
        expect(frameClose(ui.out)).toBeUndefined();
      }),
    );

    it.effect("a failed install fails the update and leaves the cache alone", () =>
      Effect.gen(function* () {
        const { ui } = yield* output;
        const { exit, platform } = yield* runUpdate(
          { yes: true },
          machine({
            spawn: ({ args }) =>
              args[0] === "install" ? { exitCode: 243, stderr: "npm ERR! code EACCES" } : undefined,
          }),
        );

        expect(handlerFailure(exit)).toStrictEqual({
          message: "Permission denied. Try: sudo npm install -g clerk@2.0.0",
          code: ERROR_CODE.UPDATE_PERMISSION_DENIED,
        });
        expect(platform.files[UPDATE_CACHE_FILE]).toBeUndefined();
        expect(frameClose(ui.out)).toBeUndefined();
      }),
    );

    it.effect("with --all, keeps going past a failed install and summarizes", () =>
      Effect.gen(function* () {
        const { ui, err } = yield* output;
        const bunRoot = "/home/u/.bun";
        const bunBinDir = `${bunRoot}/install/global/node_modules/clerk/bin`;
        const platform = machine({
          path: [NPM_BIN_DIR, bunBinDir, STANDALONE_DIR],
          env: { BUN_INSTALL: bunRoot },
          spawn: ({ command, args }) =>
            command === "npm" && args[0] === "install"
              ? { exitCode: 1, stderr: "boom" }
              : undefined,
        });

        const { exit } = yield* runUpdate({ yes: true, all: true }, platform);

        expect(exit).toStrictEqual(Exit.void);
        expect(installs(platform)).toEqual([
          "npm install -g clerk@2.0.0",
          "bun add -g clerk@2.0.0",
        ]);
        expect(err()).toContain("Summary:");
        expect(err()).toContain(`✗ ${NPM_CLERK} (npm) [primary] - Update failed: boom`);
        expect(err()).toContain(`✓ ${bunBinDir}/clerk (bun)`);
        expect(err()).toContain(
          `⚠ ${STANDALONE_CLERK} (unknown) - skipped: unknown installer (not a package-manager-owned binary)`,
        );
        expect(ui.out).toContain("Update completed with errors");
        expect(platform.files[UPDATE_CACHE_FILE]).toBeUndefined();
      }),
    );
  });

  it.effect(
    "an interrupt mid-install kills it, leaves the old binary, and leaves the frame open",
    () =>
      Effect.gen(function* () {
        const { ui } = yield* output;
        const platform = machine({
          spawn: ({ args }) => (args[0] === "install" ? { hang: true } : undefined),
        });

        const exit = yield* runCommand(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(updateProgram({ yes: true }));
            // Let the update reach the install before interrupting.
            while (platform.spawned.every(({ args }) => args[0] !== "install")) {
              yield* Effect.yieldNow;
            }
            yield* Fiber.interrupt(fiber);
          }),
          platform.layer,
          "human",
        );

        expect(exit).toStrictEqual(Exit.void);
        expect(platform.killed).toEqual([
          { command: "npm", args: ["install", "-g", "clerk@2.0.0"] },
        ]);
        expect(platform.files[NPM_CLERK]).toBe("old clerk");
        expect(platform.files[UPDATE_CACHE_FILE]).toBeUndefined();
        expect(ui.out).toContain("Checking for updates");
        expect(frameClose(ui.out)).toBeUndefined();
      }),
  );
});
