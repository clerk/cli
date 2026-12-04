import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { _resetMode } from "../startup/mode.ts";
import { runCommandEffect } from "../test/lib/command.ts";
import { fakePlatform, type FakePlatformOptions } from "../test/lib/platform.ts";
import { isNonEmpty } from "./helpers/arrays.ts";
import {
  KNOWN_RUNNERS,
  PackageManagers,
  preferredRunner,
  runnerCommand,
  runnerForPackageManager,
} from "./package-manager.ts";
import type { PackageManager } from "../startup/package-manager.ts";

const CWD = "/project";
const BIN = "/usr/bin";

/**
 * Run `use` with PackageManagers built over a fake platform whose PATH is
 * {@link BIN}, holding an executable for each of `onPath`.
 */
async function withPackageManagers<A, E>(
  options: FakePlatformOptions & { onPath?: ReadonlyArray<string> },
  use: (pms: PackageManagers["Service"]) => Effect.Effect<A, E>,
) {
  const binaries = (options.onPath ?? []).map((name) => `${BIN}/${name}`);
  const platform = fakePlatform({
    ...options,
    env: { PATH: BIN, ...options.env },
    files: { ...Object.fromEntries(binaries.map((path) => [path, ""])), ...options.files },
    executables: [...binaries, ...(options.executables ?? [])],
  });
  const exit = await runCommandEffect(
    Effect.flatMap(PackageManagers, use),
    platform.layer,
    "human",
  );
  return { exit, platform };
}

const valueOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (!Exit.isSuccess(exit)) throw new Error(`expected success, got ${String(exit.cause)}`);
  return exit.value;
};

describe("PackageManagers", () => {
  afterEach(() => _resetMode());

  describe("detect", () => {
    test.each<[string, PackageManager]>([
      ["bun.lockb", "bun"],
      ["bun.lock", "bun"],
      ["yarn.lock", "yarn"],
      ["pnpm-lock.yaml", "pnpm"],
    ])("a %s lockfile means %s", async (lockfile, expected) => {
      const { exit } = await withPackageManagers({ files: { [`${CWD}/${lockfile}`]: "" } }, (pms) =>
        pms.detect(CWD),
      );

      expect(valueOf(exit)).toBe(expected);
    });

    test("no lockfile means npm", async () => {
      const { exit } = await withPackageManagers({}, (pms) => pms.detect(CWD));

      expect(valueOf(exit)).toBe("npm");
    });

    test("bun wins over a stale yarn lockfile", async () => {
      const { exit } = await withPackageManagers(
        { files: { [`${CWD}/bun.lock`]: "", [`${CWD}/yarn.lock`]: "" } },
        (pms) => pms.detect(CWD),
      );

      expect(valueOf(exit)).toBe("bun");
    });
  });

  describe("availableRunners", () => {
    test("lists the runners on PATH in preference order", async () => {
      const { exit } = await withPackageManagers(
        { onPath: ["pnpm", "npx", "bunx"] },
        (pms) => pms.availableRunners,
      );

      expect(valueOf(exit).map((r) => r.id)).toEqual(["bunx", "npx", "pnpm"]);
    });

    test("nothing on PATH means no runners", async () => {
      const { exit } = await withPackageManagers({}, (pms) => pms.availableRunners);

      expect(valueOf(exit)).toEqual([]);
    });

    test("a non-executable file on PATH is not a runner", async () => {
      const { exit } = await withPackageManagers(
        { files: { [`${BIN}/npx`]: "" } },
        (pms) => pms.availableRunners,
      );

      expect(valueOf(exit)).toEqual([]);
    });

    test("Yarn Berry is a runner once `yarn dlx --help` succeeds", async () => {
      const { exit, platform } = await withPackageManagers(
        { onPath: ["yarn"] },
        (pms) => pms.availableRunners,
      );

      expect(valueOf(exit).map((r) => r.id)).toEqual(["yarn"]);
      expect(platform.spawned).toEqual([{ command: "yarn", args: ["dlx", "--help"] }]);
    });

    test("Yarn Classic, which has no `dlx`, is not a runner", async () => {
      const { exit } = await withPackageManagers(
        {
          onPath: ["yarn"],
          spawn: ({ command }) => (command === "yarn" ? { exitCode: 1 } : undefined),
        },
        (pms) => pms.availableRunners,
      );

      expect(valueOf(exit)).toEqual([]);
    });
  });

  describe("onPath", () => {
    test("finds an executable on PATH", async () => {
      const { exit } = await withPackageManagers({ onPath: ["pnpm"] }, (pms) => pms.onPath("pnpm"));

      expect(valueOf(exit)).toBe(true);
    });

    test("misses a binary that isn't on PATH", async () => {
      const { exit } = await withPackageManagers({ onPath: ["pnpm"] }, (pms) => pms.onPath("bun"));

      expect(valueOf(exit)).toBe(false);
    });
  });

  describe("run", () => {
    test("runs the argv in cwd and succeeds with its exit code", async () => {
      const { exit, platform } = await withPackageManagers(
        { spawn: () => ({ exitCode: 3 }) },
        (pms) => pms.run(["bunx", "--package", "skills@latest", "--", "skills"], { cwd: CWD }),
      );

      expect(valueOf(exit)).toBe(3);
      expect(platform.spawned).toEqual([
        { command: "bunx", args: ["--package", "skills@latest", "--", "skills"], cwd: CWD },
      ]);
    });

    test("fails when the binary can't be spawned", async () => {
      const { exit } = await withPackageManagers({ spawn: () => ({ notFound: true }) }, (pms) =>
        pms.run(["bunx", "skills"], { cwd: CWD }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
    });
  });
});

describe("KNOWN_RUNNERS", () => {
  test("includes the four expected runner ids", () => {
    expect(KNOWN_RUNNERS.map((r) => r.id)).toEqual(["bunx", "npx", "pnpm", "yarn"]);
  });

  test("dlx-style runners have the dlx prefix arg", () => {
    const pnpm = KNOWN_RUNNERS.find((r) => r.id === "pnpm")!;
    const yarn = KNOWN_RUNNERS.find((r) => r.id === "yarn")!;
    expect(pnpm.prefixArgs).toEqual(["dlx"]);
    expect(yarn.prefixArgs).toEqual(["dlx"]);
  });

  test("bunx and npx have no prefix args", () => {
    const bunx = KNOWN_RUNNERS.find((r) => r.id === "bunx")!;
    const npx = KNOWN_RUNNERS.find((r) => r.id === "npx")!;
    expect(bunx.prefixArgs).toEqual([]);
    expect(npx.prefixArgs).toEqual([]);
  });
});

describe("runnerCommand", () => {
  const bunx = KNOWN_RUNNERS.find((r) => r.id === "bunx")!;
  const npx = KNOWN_RUNNERS.find((r) => r.id === "npx")!;
  const pnpm = KNOWN_RUNNERS.find((r) => r.id === "pnpm")!;
  const yarn = KNOWN_RUNNERS.find((r) => r.id === "yarn")!;

  // bunx/npx resolve a project-local node_modules/.bin/<bin> before the
  // registry. Only an explicit version spec (`@latest`) forces a registry
  // fetch; a bare `--package <pkg>` still runs the local bin.
  test("pins <pkg>@latest for prefix-less runners (bunx/npx)", () => {
    expect(runnerCommand(bunx, "skills", ["skills", "add", "clerk/skills"])).toEqual([
      "bunx",
      "--package",
      "skills@latest",
      "--",
      "skills",
      "add",
      "clerk/skills",
    ]);
    expect(runnerCommand(npx, "prettier", ["prettier", "--write", "x.ts"])).toEqual([
      "npx",
      "--package",
      "prettier@latest",
      "--",
      "prettier",
      "--write",
      "x.ts",
    ]);
  });

  test("pins by package name even when the bin name differs (biome)", () => {
    expect(runnerCommand(bunx, "@biomejs/biome", ["biome", "format", "x.ts"])).toEqual([
      "bunx",
      "--package",
      "@biomejs/biome@latest",
      "--",
      "biome",
      "format",
      "x.ts",
    ]);
  });

  test("uses dlx <pkg>@latest for pnpm/yarn, dropping the redundant bin name", () => {
    expect(runnerCommand(pnpm, "prettier", ["prettier", "--write", "x.ts"])).toEqual([
      "pnpm",
      "dlx",
      "prettier@latest",
      "--write",
      "x.ts",
    ]);
    expect(runnerCommand(yarn, "@biomejs/biome", ["biome", "format", "x.ts"])).toEqual([
      "yarn",
      "dlx",
      "@biomejs/biome@latest",
      "format",
      "x.ts",
    ]);
  });
});

describe("preferredRunner", () => {
  const bunx = KNOWN_RUNNERS.find((r) => r.id === "bunx")!;
  const npx = KNOWN_RUNNERS.find((r) => r.id === "npx")!;
  const pnpm = KNOWN_RUNNERS.find((r) => r.id === "pnpm")!;
  const yarn = KNOWN_RUNNERS.find((r) => r.id === "yarn")!;

  // preferredRunner now requires a NonEmptyArray<Runner>, so the empty-array
  // case is unrepresentable in the type system and doesn't need a runtime test.

  test("returns the runner matching the project's package manager", () => {
    const all = [bunx, npx, pnpm, yarn] as const;
    expect(preferredRunner("bun", all).id).toBe("bunx");
    expect(preferredRunner("npm", all).id).toBe("npx");
    expect(preferredRunner("pnpm", all).id).toBe("pnpm");
    expect(preferredRunner("yarn", all).id).toBe("yarn");
  });

  test("falls back to first available when the preferred pm runner is missing", () => {
    // Project is bun but only npx is on PATH → fall back to npx (first
    // available, which RUNNERS orders as bunx > npx > pnpm > yarn).
    expect(preferredRunner("bun", [npx, pnpm] as const).id).toBe("npx");
    // Project is yarn but only pnpm is on PATH → fall back to pnpm.
    expect(preferredRunner("yarn", [pnpm] as const).id).toBe("pnpm");
  });

  test("returns first available when no package manager is given", () => {
    expect(preferredRunner(undefined, [npx, pnpm, yarn] as const).id).toBe("npx");
    expect(preferredRunner(undefined, [yarn] as const).id).toBe("yarn");
  });

  test("preserves KNOWN_RUNNERS preference order in fallback", () => {
    // Even with all four available, no pm hint → bunx wins (it's first in KNOWN_RUNNERS).
    // KNOWN_RUNNERS isn't typed as NonEmptyArray, so we narrow via isNonEmpty.
    if (!isNonEmpty(KNOWN_RUNNERS)) throw new Error("unreachable");
    expect(preferredRunner(undefined, KNOWN_RUNNERS).id).toBe("bunx");
  });
});

describe("runnerForPackageManager", () => {
  test("returns the matching runner for each package manager", () => {
    expect(runnerForPackageManager("bun").id).toBe("bunx");
    expect(runnerForPackageManager("npm").id).toBe("npx");
    expect(runnerForPackageManager("pnpm").id).toBe("pnpm");
    expect(runnerForPackageManager("yarn").id).toBe("yarn");
  });

  test("falls back to the first runner when packageManager is undefined", () => {
    expect(runnerForPackageManager(undefined).id).toBe("bunx");
  });
});
