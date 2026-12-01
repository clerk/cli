import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { runCommand } from "../test/lib/effect.ts";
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
const withPackageManagers = Effect.fn("withPackageManagers")(function* <A, E>(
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
  const exit = yield* runCommand(Effect.flatMap(PackageManagers, use), platform.layer, "human");
  return { exit, platform };
});

const valueOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (!Exit.isSuccess(exit)) throw new Error(`expected success, got ${String(exit.cause)}`);
  return exit.value;
};

describe("PackageManagers", () => {
  describe("detect", () => {
    it.effect.each<[string, PackageManager]>([
      ["bun.lockb", "bun"],
      ["bun.lock", "bun"],
      ["yarn.lock", "yarn"],
      ["pnpm-lock.yaml", "pnpm"],
    ])("a %s lockfile means %s", ([lockfile, expected]) =>
      Effect.gen(function* () {
        const { exit } = yield* withPackageManagers(
          { files: { [`${CWD}/${lockfile}`]: "" } },
          (pms) => pms.detect(CWD),
        );

        expect(valueOf(exit)).toBe(expected);
      }),
    );

    it.effect("no lockfile means npm", () =>
      Effect.gen(function* () {
        const { exit } = yield* withPackageManagers({}, (pms) => pms.detect(CWD));

        expect(valueOf(exit)).toBe("npm");
      }),
    );

    it.effect("bun wins over a stale yarn lockfile", () =>
      Effect.gen(function* () {
        const { exit } = yield* withPackageManagers(
          { files: { [`${CWD}/bun.lock`]: "", [`${CWD}/yarn.lock`]: "" } },
          (pms) => pms.detect(CWD),
        );

        expect(valueOf(exit)).toBe("bun");
      }),
    );
  });

  describe("availableRunners", () => {
    it.effect("lists the runners on PATH in preference order", () =>
      Effect.gen(function* () {
        const { exit } = yield* withPackageManagers(
          { onPath: ["pnpm", "npx", "bunx"] },
          (pms) => pms.availableRunners,
        );

        expect(valueOf(exit).map((r) => r.id)).toEqual(["bunx", "npx", "pnpm"]);
      }),
    );

    it.effect("nothing on PATH means no runners", () =>
      Effect.gen(function* () {
        const { exit } = yield* withPackageManagers({}, (pms) => pms.availableRunners);

        expect(valueOf(exit)).toEqual([]);
      }),
    );

    it.effect("a non-executable file on PATH is not a runner", () =>
      Effect.gen(function* () {
        const { exit } = yield* withPackageManagers(
          { files: { [`${BIN}/npx`]: "" } },
          (pms) => pms.availableRunners,
        );

        expect(valueOf(exit)).toEqual([]);
      }),
    );

    it.effect("Yarn Berry is a runner once `yarn dlx --help` succeeds", () =>
      Effect.gen(function* () {
        const { exit, platform } = yield* withPackageManagers(
          { onPath: ["yarn"] },
          (pms) => pms.availableRunners,
        );

        expect(valueOf(exit).map((r) => r.id)).toEqual(["yarn"]);
        expect(platform.spawned).toEqual([{ command: "yarn", args: ["dlx", "--help"] }]);
      }),
    );

    it.effect("Yarn Classic, which has no `dlx`, is not a runner", () =>
      Effect.gen(function* () {
        const { exit } = yield* withPackageManagers(
          {
            onPath: ["yarn"],
            spawn: ({ command }) => (command === "yarn" ? { exitCode: 1 } : undefined),
          },
          (pms) => pms.availableRunners,
        );

        expect(valueOf(exit)).toEqual([]);
      }),
    );
  });

  describe("onPath", () => {
    it.effect("finds an executable on PATH", () =>
      Effect.gen(function* () {
        const { exit } = yield* withPackageManagers({ onPath: ["pnpm"] }, (pms) =>
          pms.onPath("pnpm"),
        );

        expect(valueOf(exit)).toBe(true);
      }),
    );

    it.effect("misses a binary that isn't on PATH", () =>
      Effect.gen(function* () {
        const { exit } = yield* withPackageManagers({ onPath: ["pnpm"] }, (pms) =>
          pms.onPath("bun"),
        );

        expect(valueOf(exit)).toBe(false);
      }),
    );
  });

  describe("run", () => {
    it.effect("runs the argv in cwd and succeeds with its exit code", () =>
      Effect.gen(function* () {
        const { exit, platform } = yield* withPackageManagers(
          { spawn: () => ({ exitCode: 3 }) },
          (pms) => pms.run(["bunx", "--package", "skills@latest", "--", "skills"], { cwd: CWD }),
        );

        expect(valueOf(exit)).toBe(3);
        expect(platform.spawned).toEqual([
          { command: "bunx", args: ["--package", "skills@latest", "--", "skills"], cwd: CWD },
        ]);
      }),
    );

    it.effect("fails when the binary can't be spawned", () =>
      Effect.gen(function* () {
        const { exit } = yield* withPackageManagers({ spawn: () => ({ notFound: true }) }, (pms) =>
          pms.run(["bunx", "skills"], { cwd: CWD }),
        );

        expect(Exit.isFailure(exit)).toBe(true);
      }),
    );
  });
});

describe("KNOWN_RUNNERS", () => {
  it("includes the four expected runner ids", () => {
    expect(KNOWN_RUNNERS.map((r) => r.id)).toEqual(["bunx", "npx", "pnpm", "yarn"]);
  });

  it("dlx-style runners have the dlx prefix arg", () => {
    const pnpm = KNOWN_RUNNERS.find((r) => r.id === "pnpm")!;
    const yarn = KNOWN_RUNNERS.find((r) => r.id === "yarn")!;
    expect(pnpm.prefixArgs).toEqual(["dlx"]);
    expect(yarn.prefixArgs).toEqual(["dlx"]);
  });

  it("bunx and npx have no prefix args", () => {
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
  it("pins <pkg>@latest for prefix-less runners (bunx/npx)", () => {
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

  it("pins by package name even when the bin name differs (biome)", () => {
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

  it("uses dlx <pkg>@latest for pnpm/yarn, dropping the redundant bin name", () => {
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

  it("returns the runner matching the project's package manager", () => {
    const all = [bunx, npx, pnpm, yarn] as const;
    expect(preferredRunner("bun", all).id).toBe("bunx");
    expect(preferredRunner("npm", all).id).toBe("npx");
    expect(preferredRunner("pnpm", all).id).toBe("pnpm");
    expect(preferredRunner("yarn", all).id).toBe("yarn");
  });

  it("falls back to first available when the preferred pm runner is missing", () => {
    // Project is bun but only npx is on PATH → fall back to npx (first
    // available, which RUNNERS orders as bunx > npx > pnpm > yarn).
    expect(preferredRunner("bun", [npx, pnpm] as const).id).toBe("npx");
    // Project is yarn but only pnpm is on PATH → fall back to pnpm.
    expect(preferredRunner("yarn", [pnpm] as const).id).toBe("pnpm");
  });

  it("returns first available when no package manager is given", () => {
    expect(preferredRunner(undefined, [npx, pnpm, yarn] as const).id).toBe("npx");
    expect(preferredRunner(undefined, [yarn] as const).id).toBe("yarn");
  });

  it("preserves KNOWN_RUNNERS preference order in fallback", () => {
    // Even with all four available, no pm hint → bunx wins (it's first in KNOWN_RUNNERS).
    // KNOWN_RUNNERS isn't typed as NonEmptyArray, so we narrow via isNonEmpty.
    if (!isNonEmpty(KNOWN_RUNNERS)) throw new Error("unreachable");
    expect(preferredRunner(undefined, KNOWN_RUNNERS).id).toBe("bunx");
  });
});

describe("runnerForPackageManager", () => {
  it("returns the matching runner for each package manager", () => {
    expect(runnerForPackageManager("bun").id).toBe("bunx");
    expect(runnerForPackageManager("npm").id).toBe("npx");
    expect(runnerForPackageManager("pnpm").id).toBe("pnpm");
    expect(runnerForPackageManager("yarn").id).toBe("yarn");
  });

  it("falls back to the first runner when packageManager is undefined", () => {
    expect(runnerForPackageManager(undefined).id).toBe("bunx");
  });
});
