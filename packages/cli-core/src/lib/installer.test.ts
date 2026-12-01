import { describe, expect, it, test } from "@effect/vitest";
import { delimiter, dirname, join } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Exit, Fiber, FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { captureLog, runCommand } from "../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
} from "../test/lib/platform.ts";
import { UPDATE_CACHE_FILE } from "../startup/constants.ts";
import { toFailure } from "./errors.ts";
import { ERROR_CODE } from "../startup/errors.ts";
import {
  asdfPluginFromPath,
  findRunningInstallIndex,
  globalInstallCommand,
  Installer,
  isAsdfShimPath,
  isHomebrewPath,
  ownerOfBinary,
} from "./installer.ts";

// ── isHomebrewPath ───────────────────────────────────────────────────────────

describe("isHomebrewPath", () => {
  test("detects macOS Apple Silicon Cellar path", () => {
    expect(isHomebrewPath("/opt/homebrew/Cellar/clerk/1.0.0/bin/clerk")).toBe(true);
  });

  test("detects macOS Intel Cellar path", () => {
    expect(isHomebrewPath("/usr/local/Cellar/clerk/1.0.0/bin/clerk")).toBe(true);
  });

  test("detects Linuxbrew Cellar path", () => {
    expect(isHomebrewPath("/home/linuxbrew/.linuxbrew/Cellar/clerk/2.0.0/bin/clerk")).toBe(true);
  });

  test("detects macOS /private prefix (process.execPath resolves through it)", () => {
    expect(isHomebrewPath("/private/opt/homebrew/Cellar/clerk/1.0.0/bin/clerk")).toBe(true);
  });

  test("rejects plain /usr/local/bin path", () => {
    expect(isHomebrewPath("/usr/local/bin/clerk")).toBe(false);
  });

  test("rejects npm node_modules path", () => {
    expect(isHomebrewPath("/usr/local/lib/node_modules/@clerk/cli-darwin-arm64/bin/clerk")).toBe(
      false,
    );
  });

  test("rejects bun global bin path", () => {
    expect(isHomebrewPath("/Users/user/.bun/bin/clerk")).toBe(false);
  });

  test("does not match unrelated Cellar paths", () => {
    expect(isHomebrewPath("/opt/homebrew/Cellar/node/22.0.0/bin/node")).toBe(false);
  });
});

// ── globalInstallCommand ─────────────────────────────────────────────────────

describe("globalInstallCommand", () => {
  test("npm", () => {
    expect(globalInstallCommand("npm", "clerk@2.0.0")).toBe("npm install -g clerk@2.0.0");
  });

  test("bun", () => {
    expect(globalInstallCommand("bun", "clerk@2.0.0")).toBe("bun add -g clerk@2.0.0");
  });

  test("pnpm", () => {
    expect(globalInstallCommand("pnpm", "clerk@2.0.0")).toBe("pnpm add -g clerk@2.0.0");
  });

  test("yarn", () => {
    expect(globalInstallCommand("yarn", "clerk@2.0.0")).toBe("yarn global add clerk@2.0.0");
  });

  test("homebrew ignores packageSpec", () => {
    expect(globalInstallCommand("homebrew", "clerk@2.0.0")).toBe("brew upgrade clerk");
  });
});

// ── ownerOfBinary ────────────────────────────────────────────────────────────

describe("ownerOfBinary", () => {
  const dirs = {
    npm: "/opt/homebrew/lib/node_modules",
    pnpm: "/Users/x/Library/pnpm/global/5/node_modules",
    yarn: "/Users/x/.config/yarn/global/node_modules",
    bun: "/Users/x/.bun/install/global/node_modules",
  } as const;

  test("returns homebrew for Cellar paths regardless of installDirs", () => {
    expect(ownerOfBinary("/opt/homebrew/Cellar/clerk/1.0.0/bin/clerk", dirs)).toBe("homebrew");
  });

  test("returns bun for paths under bun's install dir", () => {
    expect(
      ownerOfBinary(
        "/Users/x/.bun/install/global/node_modules/@clerk/cli-darwin-arm64/bin/clerk",
        dirs,
      ),
    ).toBe("bun");
  });

  test("returns npm for paths under npm prefix", () => {
    expect(
      ownerOfBinary("/opt/homebrew/lib/node_modules/@clerk/cli-darwin-arm64/bin/clerk", dirs),
    ).toBe("npm");
  });

  test("returns pnpm for paths under pnpm's global dir", () => {
    expect(
      ownerOfBinary(
        "/Users/x/Library/pnpm/global/5/node_modules/@clerk/cli-darwin-arm64/bin/clerk",
        dirs,
      ),
    ).toBe("pnpm");
  });

  test("returns yarn for paths under yarn's global dir", () => {
    expect(
      ownerOfBinary(
        "/Users/x/.config/yarn/global/node_modules/@clerk/cli-darwin-arm64/bin/clerk",
        dirs,
      ),
    ).toBe("yarn");
  });

  test("returns null for install.sh standalone binaries", () => {
    expect(ownerOfBinary("/usr/local/bin/clerk", dirs)).toBe(null);
  });

  test("returns null when no installers are present on the system", () => {
    expect(
      ownerOfBinary(
        "/Users/x/.bun/install/global/node_modules/@clerk/cli-darwin-arm64/bin/clerk",
        {},
      ),
    ).toBe(null);
  });

  test("trailing separator prevents /a/b matching /a/bother", () => {
    // "/a/b" must not match a binary at "/a/bother/clerk".
    const nested = { npm: "/a/b" } as const;
    expect(ownerOfBinary("/a/bother/clerk", nested)).toBe(null);
    expect(ownerOfBinary("/a/b/clerk", nested)).toBe("npm");
  });

  test("longest match wins when dirs nest", () => {
    const nested = {
      npm: "/home/x/.asdf/installs/nodejs/22/lib/node_modules",
      bun: "/home/x/.asdf/installs/nodejs/22/lib/node_modules/.bun-shim",
    } as const;
    expect(
      ownerOfBinary(
        "/home/x/.asdf/installs/nodejs/22/lib/node_modules/.bun-shim/@clerk/cli-linux-x64/bin/clerk",
        nested,
      ),
    ).toBe("bun");
  });

  // Windows path normalization is only exercised when process.platform is
  // "win32" — the helper no-ops on POSIX. The CI matrix runs Windows
  // separately, so these cases guard against regressions there.
  test("matches win32 extended-length realpath against plain install dir (windows-only)", () => {
    if (process.platform !== "win32") return;
    const win = { npm: "C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules" } as const;
    // Bun's realpath can prepend \\?\ for deep trees; install dir may not have it.
    expect(
      ownerOfBinary(
        "\\\\?\\C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\@clerk\\cli-win32-x64\\bin\\clerk.exe",
        win,
      ),
    ).toBe("npm");
  });

  test("matches win32 UNC realpath against install dir (windows-only)", () => {
    if (process.platform !== "win32") return;
    const win = { npm: "\\\\server\\share\\npm\\node_modules" } as const;
    // \\?\UNC\server\share\... is the extended-length form of \\server\share\...
    expect(
      ownerOfBinary(
        "\\\\?\\UNC\\server\\share\\npm\\node_modules\\@clerk\\cli-win32-x64\\bin\\clerk.exe",
        win,
      ),
    ).toBe("npm");
  });
});

// ── findRunningInstallIndex ─────────────────────────────────────────────────

describe("findRunningInstallIndex", () => {
  const dirs = {
    npm: "/home/u/.asdf/installs/nodejs/22.16.0/lib/node_modules",
    bun: "/home/u/.bun/install/global/node_modules",
  } as const;

  // Platform binaries the Node shim spawns (what process.execPath resolves to
  // inside the compiled CLI).
  const bunPlatformBin = "/home/u/.bun/install/global/node_modules/@clerk/cli-linux-x64/bin/clerk";
  const npmPlatformBin =
    "/home/u/.asdf/installs/nodejs/22.16.0/lib/node_modules/@clerk/cli-linux-x64/bin/clerk";

  // PATH candidates after realpath + asdf resolution (sibling shims in the
  // same install tree as the platform binary).
  const bunCandidate = {
    resolvedPath: "/home/u/.bun/install/global/node_modules/clerk/bin/clerk",
  };
  const npmCandidate = {
    resolvedPath: "/home/u/.asdf/installs/nodejs/22.16.0/lib/node_modules/clerk/bin/clerk",
  };

  test("returns index of candidate owned by same installer as execPath", () => {
    // Reproduces the reported bug: asdf-npm first on PATH, user ran bun's
    // install. The running install must win over PATH order.
    const candidates = [npmCandidate, bunCandidate];
    expect(findRunningInstallIndex(candidates, bunPlatformBin, dirs)).toBe(1);
  });

  test("picks the right install when running is npm and PATH puts bun first", () => {
    // Mirror case of the above, covering the other direction.
    const candidates = [bunCandidate, npmCandidate];
    expect(findRunningInstallIndex(candidates, npmPlatformBin, dirs)).toBe(1);
  });

  test("returns 0 when the running install is already first on PATH", () => {
    const candidates = [bunCandidate, npmCandidate];
    expect(findRunningInstallIndex(candidates, bunPlatformBin, dirs)).toBe(0);
  });

  test("returns -1 when execPath is outside every known installer dir", () => {
    // install.sh-style standalone binary: not owned by any PM, so there is
    // no "running install" to match against — caller falls back to PATH order.
    const candidates = [bunCandidate, npmCandidate];
    expect(findRunningInstallIndex(candidates, "/usr/local/bin/clerk", dirs)).toBe(-1);
  });

  test("returns -1 when candidates is empty", () => {
    expect(findRunningInstallIndex([], bunPlatformBin, dirs)).toBe(-1);
  });

  test("returns -1 when the running installer is not among candidates", () => {
    // Running install has owner, but none of the PATH candidates share it.
    // Caller should fall through to PATH-first order rather than misfire.
    const candidates = [npmCandidate];
    expect(findRunningInstallIndex(candidates, bunPlatformBin, dirs)).toBe(-1);
  });

  test("matches Homebrew execPath against a Homebrew candidate", () => {
    const candidates = [
      { resolvedPath: "/opt/homebrew/Cellar/clerk/1.0.0/bin/clerk" },
      npmCandidate,
    ];
    expect(
      findRunningInstallIndex(candidates, "/opt/homebrew/Cellar/clerk/1.0.0/bin/clerk", dirs),
    ).toBe(0);
  });

  test("returns -1 when execPath is under an inactive asdf-nodejs version", () => {
    // installDirs.npm points at the currently-active nodejs version (from
    // `npm root -g`). A binary under a *different* asdf-nodejs install (e.g.
    // the user invoked clerk from a shell that had v20 active, while the
    // current shell has v22 active) doesn't start with the active dir, so
    // ownerOfBinary returns null and the helper safely falls back to PATH
    // order rather than mismatching against the active version's clerk.
    const candidates = [bunCandidate, npmCandidate];
    const inactiveNodeExec =
      "/home/u/.asdf/installs/nodejs/20.0.0/lib/node_modules/@clerk/cli-linux-x64/bin/clerk";
    expect(findRunningInstallIndex(candidates, inactiveNodeExec, dirs)).toBe(-1);
  });
});

// ── asdf paths ───────────────────────────────────────────────────────────────

describe("isAsdfShimPath", () => {
  test("matches paths under the asdf data directory's shims", () => {
    expect(isAsdfShimPath("/opt/asdf-data/shims/clerk", "/opt/asdf-data")).toBe(true);
  });

  test("rejects non-shim paths (including trailing-separator-adjacent names)", () => {
    expect(isAsdfShimPath("/opt/asdf-data/installs/nodejs/22/bin/clerk", "/opt/asdf-data")).toBe(
      false,
    );
    expect(isAsdfShimPath("/usr/local/bin/clerk", "/opt/asdf-data")).toBe(false);
    expect(isAsdfShimPath("/opt/asdf-data/shimsxyz/clerk", "/opt/asdf-data")).toBe(false);
  });
});

describe("asdfPluginFromPath", () => {
  const dataDir = "/opt/asdf-data";

  test("extracts the plugin name from a nodejs installs path", () => {
    expect(
      asdfPluginFromPath(
        "/opt/asdf-data/installs/nodejs/22.16.0/lib/node_modules/clerk/bin/clerk",
        dataDir,
      ),
    ).toBe("nodejs");
  });

  test("returns null for paths outside the installs tree", () => {
    expect(asdfPluginFromPath("/opt/asdf-data/shims/clerk", dataDir)).toBe(null);
    expect(asdfPluginFromPath("/usr/local/bin/clerk", dataDir)).toBe(null);
  });

  test("returns null when the installs path has no plugin segment", () => {
    expect(asdfPluginFromPath("/opt/asdf-data/installs", dataDir)).toBe(null);
    expect(asdfPluginFromPath("/opt/asdf-data/installs/", dataDir)).toBe(null);
  });
});

// ── Installer ────────────────────────────────────────────────────────────────

const REGISTRY_URL = "https://registry.npmjs.org/clerk";

const distTags = (tags: Record<string, unknown>) => jsonResponse({ "dist-tags": tags });

/**
 * Run `use` with the Installer built over a fake platform, keeping its
 * `log.*` output off the terminal until the test ends.
 */
const withInstaller = Effect.fn("withInstaller")(function* <A, E>(
  options: FakePlatformOptions,
  use: (installer: Installer["Service"]) => Effect.Effect<A, E>,
) {
  yield* captureLog;
  const platform = fakePlatform(options);
  const exit = yield* runCommand(Effect.flatMap(Installer, use), platform.layer, "human");
  return { exit, platform };
});

/**
 * The message and code the global handler would show for a failed exit.
 */
const handlerFailure = (exit: Exit.Exit<unknown, unknown>) => {
  const error = toFailure(failureOf(exit));
  return { message: error.message, code: error.kind === "cli" ? error.code : undefined };
};

describe("Installer", () => {
  describe("channel", () => {
    it.effect("is the running version's prerelease tag", () =>
      Effect.gen(function* () {
        const { exit } = yield* withInstaller({ binary: { version: "1.2.0-canary.3" } }, (i) =>
          Effect.succeed(i.channel),
        );
        expect(exit).toStrictEqual(Exit.succeed("canary"));
      }),
    );

    it.effect("is latest for a stable version", () =>
      Effect.gen(function* () {
        const { exit } = yield* withInstaller({ binary: { version: "1.2.0" } }, (i) =>
          Effect.succeed(i.channel),
        );
        expect(exit).toStrictEqual(Exit.succeed("latest"));
      }),
    );

    it.effect("CLERK_UPDATE_CHANNEL overrides the inferred channel", () =>
      Effect.gen(function* () {
        const { exit } = yield* withInstaller(
          { binary: { version: "1.2.0" }, env: { CLERK_UPDATE_CHANNEL: "snapshot" } },
          (i) => Effect.succeed(i.channel),
        );
        expect(exit).toStrictEqual(Exit.succeed("snapshot"));
      }),
    );
  });

  describe("latestVersion", () => {
    it.effect("reads the channel's dist-tag from the npm registry", () =>
      Effect.gen(function* () {
        const { exit, platform } = yield* withInstaller(
          { respond: () => distTags({ latest: "2.0.0", canary: "2.1.0-canary.1" }) },
          (i) => i.latestVersion("canary"),
        );

        expect(exit).toStrictEqual(Exit.succeed("2.1.0-canary.1"));
        expect(platform.requests).toHaveLength(1);
        expect(platform.requests[0]!.url).toBe(REGISTRY_URL);
        expect(platform.requests[0]!.headers.accept).toBe("application/vnd.npm.install-v1+json");
      }),
    );

    it.effect("a channel the registry doesn't publish is a usage error", () =>
      Effect.gen(function* () {
        const { exit } = yield* withInstaller(
          { respond: () => distTags({ latest: "2.0.0" }) },
          (i) => i.latestVersion("nightly"),
        );

        expect(handlerFailure(exit)).toStrictEqual({
          message: 'Release channel "nightly" does not exist.',
          code: ERROR_CODE.USAGE_ERROR,
        });
      }),
    );

    it.effect("a non-ok response fails with its status", () =>
      Effect.gen(function* () {
        const { exit } = yield* withInstaller(
          { respond: () => new Response("down", { status: 503 }) },
          (i) => i.latestVersion("latest"),
        );

        expect(handlerFailure(exit)).toStrictEqual({
          message: "Registry returned HTTP 503.",
          code: ERROR_CODE.UPDATE_FAILED,
        });
      }),
    );

    it.effect("a response without dist-tags is malformed", () =>
      Effect.gen(function* () {
        const { exit } = yield* withInstaller(
          { respond: () => jsonResponse({ name: "clerk" }) },
          (i) => i.latestVersion("latest"),
        );

        expect(handlerFailure(exit)).toStrictEqual({
          message: "Unexpected response shape from the npm registry.",
          code: ERROR_CODE.UPDATE_FAILED,
        });
      }),
    );

    it.effect("a failed connection reads as an unreachable registry", () =>
      Effect.gen(function* () {
        const { exit } = yield* withInstaller(
          {
            respond: () => {
              throw new Error("ECONNREFUSED");
            },
          },
          (i) => i.latestVersion("latest"),
        );

        expect(handlerFailure(exit)).toStrictEqual({
          message: "Could not reach npm registry. Check your network connection.",
          code: ERROR_CODE.REGISTRY_UNREACHABLE,
        });
      }),
    );

    it.effect("a registry slower than 1500ms reads as unreachable", () =>
      Effect.gen(function* () {
        const { exit } = yield* withInstaller(
          { respond: () => new Promise<Response>(() => {}) },
          (i) =>
            Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(i.latestVersion("latest"));
              // Let the request reach the registry before the clock moves.
              yield* Effect.yieldNow;
              yield* TestClock.adjust("1500 millis");
              return yield* Fiber.join(fiber);
            }),
        );

        expect(handlerFailure(exit).code).toBe(ERROR_CODE.REGISTRY_UNREACHABLE);
      }),
    );

    it.effect("a caller can allow the registry longer than 1500ms", () =>
      Effect.gen(function* () {
        const { exit } = yield* withInstaller(
          { respond: () => new Promise<Response>(() => {}) },
          (i) =>
            Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(
                i.latestVersion("latest", { timeout: "3 seconds" }),
              );
              yield* Effect.yieldNow;
              yield* TestClock.adjust("1500 millis");
              const early = fiber.pollUnsafe();
              yield* TestClock.adjust("1500 millis");
              return { early, result: yield* Effect.exit(Fiber.join(fiber)) };
            }),
        );

        expect(Exit.isSuccess(exit)).toBe(true);
        const { early, result } = Exit.isSuccess(exit) ? exit.value : ({} as never);
        expect(early).toBeUndefined();
        expect(handlerFailure(result).code).toBe(ERROR_CODE.REGISTRY_UNREACHABLE);
      }),
    );
  });

  it.effect("writeUpdateCache records the latest version for the update notification", () =>
    Effect.gen(function* () {
      const { platform } = yield* withInstaller({}, (i) => i.writeUpdateCache("2.0.0", "canary"));

      expect(JSON.parse(platform.files[UPDATE_CACHE_FILE]!)).toStrictEqual({
        checkedAt: 0,
        latest: "2.0.0",
        distTag: "canary",
      });
    }),
  );

  describe("packageDirs", () => {
    it.effect("asks each package manager for its global package directory", () =>
      Effect.gen(function* () {
        const { exit, platform } = yield* withInstaller(
          {
            env: { BUN_INSTALL: "/home/u/.bun" },
            files: { "/home/u/.bun/install/global/node_modules/clerk/package.json": "{}" },
            spawn: ({ command }) => {
              if (command === "npm") return { stdout: "/usr/lib/node_modules\n" };
              if (command === "pnpm") return { exitCode: 1 };
              if (command === "yarn") return { notFound: true };
              return undefined;
            },
          },
          (i) => i.packageDirs,
        );

        expect(exit).toStrictEqual(
          Exit.succeed({
            npm: "/usr/lib/node_modules",
            bun: "/home/u/.bun/install/global/node_modules",
          }),
        );
        const env = { COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" };
        expect(platform.spawned).toStrictEqual([
          { command: "npm", args: ["root", "-g"], env },
          { command: "pnpm", args: ["root", "-g"], env },
          { command: "yarn", args: ["global", "dir"], env },
        ]);
      }),
    );

    it.effect("yarn's directory is the node_modules under its global dir", () =>
      Effect.gen(function* () {
        const { exit } = yield* withInstaller(
          {
            env: { BUN_INSTALL: "/nonexistent" },
            files: { "/home/u/.config/yarn/global/node_modules/clerk/package.json": "{}" },
            spawn: ({ command }) =>
              command === "yarn" ? { stdout: "/home/u/.config/yarn/global\n" } : { exitCode: 1 },
          },
          (i) => i.packageDirs,
        );

        expect(exit).toStrictEqual(
          Exit.succeed({ yarn: "/home/u/.config/yarn/global/node_modules" }),
        );
      }),
    );
  });

  describe("discoverInstalls", () => {
    /**
     * A temp dir on the real filesystem, removed when the test's scope closes,
     * with helpers that discover installs over it.
     */
    const realPath = Effect.gen(function* () {
      const fs = yield* Effect.provide(FileSystem.FileSystem, BunFileSystem.layer);
      // realpath so symlinks like macOS's /var -> /private/var are resolved
      // upfront; discovery also realpaths, so the comparison matches.
      const sandbox = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "clerk-path-test-" }),
      );

      const executable = Effect.fn("executable")(function* (path: string, mode = 0o755) {
        yield* fs.writeFileString(path, "#!/bin/sh\necho fake");
        yield* fs.chmod(path, mode);
        return path;
      });

      /** Every install found, primary first. */
      const discovered = Effect.fn("discovered")(function* (
        PATH: string,
        installDirs = {},
        options: FakePlatformOptions = {},
      ) {
        const { exit } = yield* withInstaller(
          {
            fileSystem: fs,
            env: { PATH, ASDF_DATA_DIR: join(sandbox, "asdf") },
            binary: { execPath: join(sandbox, "running", "clerk") },
            ...options,
          },
          (i) => i.discoverInstalls(installDirs),
        );
        if (!Exit.isSuccess(exit)) throw new Error("discovery failed");
        const { primary, others } = exit.value;
        return [primary, ...others];
      });

      const paths = (PATH: string) =>
        Effect.map(discovered(PATH), (targets) => targets.map((target) => target.resolvedPath));

      const mkdir = (path: string) => fs.makeDirectory(path, { recursive: true });

      return { sandbox, fs, executable, discovered, paths, mkdir };
    });

    it.effect("falls back to the running binary when PATH has no clerk", () =>
      Effect.gen(function* () {
        const { sandbox, paths } = yield* realPath;
        expect(yield* paths(sandbox)).toEqual([join(sandbox, "running", "clerk")]);
      }),
    );

    it.effect("finds a single executable clerk on PATH", () =>
      Effect.gen(function* () {
        const { sandbox, paths, executable } = yield* realPath;
        const bin = yield* executable(join(sandbox, "clerk"));
        expect(yield* paths(sandbox)).toEqual([bin]);
      }),
    );

    it.effect("skips non-executable files on POSIX", () =>
      Effect.gen(function* () {
        if (process.platform === "win32") return;
        const { sandbox, paths, executable } = yield* realPath;
        yield* executable(join(sandbox, "clerk"), 0o644);
        expect(yield* paths(sandbox)).toEqual([join(sandbox, "running", "clerk")]);
      }),
    );

    it.effect("skips directories named clerk", () =>
      Effect.gen(function* () {
        const { sandbox, paths, mkdir } = yield* realPath;
        yield* mkdir(join(sandbox, "clerk"));
        expect(yield* paths(sandbox)).toEqual([join(sandbox, "running", "clerk")]);
      }),
    );

    it.effect("preserves PATH order across multiple hits", () =>
      Effect.gen(function* () {
        const { sandbox, paths, executable, mkdir } = yield* realPath;
        const dirA = join(sandbox, "a");
        const dirB = join(sandbox, "b");
        yield* mkdir(dirA);
        yield* mkdir(dirB);
        const aBin = yield* executable(join(dirA, "clerk"));
        const bBin = yield* executable(join(dirB, "clerk"));
        expect(yield* paths([dirA, dirB].join(delimiter))).toEqual([aBin, bBin]);
        // Reversed PATH should reverse the order too.
        expect(yield* paths([dirB, dirA].join(delimiter))).toEqual([bBin, aBin]);
      }),
    );

    it.effect("dedupes by realpath when two PATH entries resolve to the same file", () =>
      Effect.gen(function* () {
        if (process.platform === "win32") return; // skip symlink test on win32
        const { sandbox, paths, executable, mkdir, fs } = yield* realPath;
        const real = join(sandbox, "real");
        const link = join(sandbox, "link");
        yield* mkdir(real);
        yield* fs.symlink(real, link);
        const bin = yield* executable(join(real, "clerk"));
        expect(yield* paths([real, link].join(delimiter))).toEqual([bin]);
      }),
    );

    it.effect("ignores empty PATH entries (:: as CWD)", () =>
      Effect.gen(function* () {
        const { sandbox, paths, executable } = yield* realPath;
        const bin = yield* executable(join(sandbox, "clerk"));
        expect(yield* paths(`${sandbox}${delimiter}${delimiter}`)).toEqual([bin]);
      }),
    );

    it.effect("promotes the install that owns the running binary over PATH order", () =>
      Effect.gen(function* () {
        const { sandbox, discovered, executable, mkdir } = yield* realPath;
        const npmDir = join(sandbox, "npm");
        const bunDir = join(sandbox, "bun");
        yield* mkdir(join(npmDir, "clerk", "bin"));
        yield* mkdir(join(bunDir, "clerk", "bin"));
        const npmBin = yield* executable(join(npmDir, "clerk", "bin", "clerk"));
        const bunBin = yield* executable(join(bunDir, "clerk", "bin", "clerk"));

        const targets = yield* discovered(
          [dirname(npmBin), dirname(bunBin)].join(delimiter),
          { npm: npmDir, bun: bunDir },
          { binary: { execPath: join(bunDir, "@clerk", "cli-linux-x64", "bin", "clerk") } },
        );

        expect(targets).toStrictEqual([
          { displayPath: bunBin, resolvedPath: bunBin, owner: "bun" },
          { displayPath: npmBin, resolvedPath: npmBin, owner: "npm" },
        ]);
      }),
    );

    it.effect("chases an asdf shim to the binary `asdf which` names", () =>
      Effect.gen(function* () {
        const { sandbox, discovered, executable, mkdir } = yield* realPath;
        const shims = join(sandbox, "asdf", "shims");
        yield* mkdir(shims);
        const shim = yield* executable(join(shims, "clerk"));
        const npmDir = join(sandbox, "asdf", "installs", "nodejs", "22", "lib", "node_modules");
        yield* mkdir(join(npmDir, "clerk", "bin"));
        const real = yield* executable(join(npmDir, "clerk", "bin", "clerk"));

        const targets = yield* discovered(
          shims,
          { npm: npmDir },
          {
            spawn: ({ command, args }) =>
              command === "asdf" && args[0] === "which" ? { stdout: `${real}\n` } : undefined,
          },
        );

        expect(targets).toStrictEqual([{ displayPath: shim, resolvedPath: real, owner: "npm" }]);
      }),
    );

    it.effect("keeps the shim when `asdf which` fails", () =>
      Effect.gen(function* () {
        const { sandbox, discovered, executable, mkdir } = yield* realPath;
        const shims = join(sandbox, "asdf", "shims");
        yield* mkdir(shims);
        const shim = yield* executable(join(shims, "clerk"));

        const targets = yield* discovered(shims, {}, { spawn: () => ({ notFound: true }) });

        expect(targets).toStrictEqual([{ displayPath: shim, resolvedPath: shim, owner: null }]);
      }),
    );
  });

  describe("install", () => {
    const install = (
      installer: Parameters<Installer["Service"]["install"]>[0],
      options: FakePlatformOptions = {},
      version = "2.0.0",
    ) => withInstaller(options, (i) => i.install(installer, `clerk@${version}`, version));

    it.effect.each([
      ["npm", "npm", ["install", "-g", "clerk@2.0.0"]],
      ["bun", "bun", ["add", "-g", "clerk@2.0.0"]],
      ["pnpm", "pnpm", ["add", "-g", "clerk@2.0.0"]],
      ["yarn", "yarn", ["global", "add", "clerk@2.0.0"]],
    ] as const)("%s runs its global install", ([installer, command, args]) =>
      Effect.gen(function* () {
        const { exit, platform } = yield* install(installer);

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(platform.spawned).toStrictEqual([{ command, args: [...args] }]);
      }),
    );

    it.effect("homebrew upgrades, then checks the version its tap installed", () =>
      Effect.gen(function* () {
        const { exit, platform } = yield* install("homebrew", {
          spawn: ({ args }) => (args[0] === "list" ? { stdout: "clerk 1.0.0 2.0.0\n" } : undefined),
        });

        expect(exit).toStrictEqual(Exit.succeed(undefined));
        expect(platform.spawned).toStrictEqual([
          { command: "brew", args: ["upgrade", "clerk"] },
          { command: "brew", args: ["list", "--versions", "clerk"] },
        ]);
      }),
    );

    it.effect("a Homebrew tap behind the release is a failed update", () =>
      Effect.gen(function* () {
        const { exit } = yield* install("homebrew", {
          spawn: ({ args }) => (args[0] === "list" ? { stdout: "clerk 1.0.0\n" } : undefined),
        });

        expect(handlerFailure(exit)).toStrictEqual({
          message:
            "Homebrew tap is stale: installed 1.0.0, expected 2.0.0. Update via another installer (e.g. `npm install -g clerk@2.0.0`) or wait for the tap to catch up.",
          code: ERROR_CODE.UPDATE_FAILED,
        });
      }),
    );

    it.effect("EACCES suggests retrying with sudo", () =>
      Effect.gen(function* () {
        const { exit } = yield* install("npm", {
          spawn: () => ({ exitCode: 243, stderr: "npm ERR! code EACCES\n" }),
        });

        expect(handlerFailure(exit)).toStrictEqual({
          message: "Permission denied. Try: sudo npm install -g clerk@2.0.0",
          code: ERROR_CODE.UPDATE_PERMISSION_DENIED,
        });
      }),
    );

    it.effect("a package manager missing from PATH is reported by name", () =>
      Effect.gen(function* () {
        const { exit } = yield* install("pnpm", { spawn: () => ({ notFound: true }) });

        expect(handlerFailure(exit)).toStrictEqual({
          message: "pnpm not found on PATH.",
          code: ERROR_CODE.INSTALLER_NOT_FOUND,
        });
      }),
    );

    it.effect("any other failure carries the package manager's stderr", () =>
      Effect.gen(function* () {
        const { exit } = yield* install("bun", {
          spawn: () => ({ exitCode: 1, stderr: "error: network down\n" }),
        });

        expect(handlerFailure(exit)).toStrictEqual({
          message: "Update failed: error: network down",
          code: ERROR_CODE.UPDATE_FAILED,
        });
      }),
    );

    it.effect("an interrupt mid-install kills the install and leaves the old binary", () =>
      Effect.gen(function* () {
        const binary = "/usr/local/lib/node_modules/clerk/bin/clerk";
        const { exit, platform } = yield* withInstaller(
          { files: { [binary]: "old clerk" }, spawn: () => ({ hang: true }) },
          (i) =>
            Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(i.install("npm", "clerk@2.0.0", "2.0.0"));
              yield* Effect.yieldNow;
              yield* Fiber.interrupt(fiber);
            }),
        );

        expect(exit).toStrictEqual(Exit.void);
        expect(platform.killed).toStrictEqual([
          { command: "npm", args: ["install", "-g", "clerk@2.0.0"] },
        ]);
        expect(platform.files[binary]).toBe("old clerk");
      }),
    );
  });
});
