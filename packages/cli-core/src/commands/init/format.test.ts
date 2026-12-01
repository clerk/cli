import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { runCommand } from "../../test/lib/effect.ts";
import { fakePlatform, type ProcessResult, type SpawnedCommand } from "../../test/lib/platform.ts";
import { runFormatters } from "./format.ts";
import type { ProjectContext } from "./frameworks/types.ts";

const CWD = "/project";
const BIN = "/usr/bin";

/** Minimal ProjectContext suitable for driving runFormatters. */
function makeCtx(overrides: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: CWD,
    framework: {
      name: "next",
      sdk: "@clerk/nextjs",
      dep: "next",
      envFile: ".env.local",
    } as ProjectContext["framework"],
    typescript: true,
    srcDir: false,
    packageManager: "bun",
    existingClerk: false,
    deps: {},
    envFile: ".env.local",
    ...overrides,
  };
}

const isYarnProbe = ({ command, args }: SpawnedCommand) =>
  command === "yarn" && args[0] === "dlx" && args[1] === "--help";

/**
 * Run the formatters with `onPath` runners installed (all four by default),
 * succeeding with the formatter command lines that were spawned.
 */
const format = Effect.fn("format")(function* (
  ctx: ProjectContext,
  files: string[],
  {
    onPath = ["bunx", "npx", "pnpm", "yarn"],
    spawn,
  }: {
    onPath?: string[];
    spawn?: (command: SpawnedCommand) => ProcessResult | undefined;
  } = {},
) {
  const binaries = onPath.map((name) => `${BIN}/${name}`);
  const platform = fakePlatform({
    env: { PATH: BIN },
    files: Object.fromEntries(binaries.map((path) => [path, ""])),
    executables: binaries,
    spawn,
  });
  const exit = yield* runCommand(runFormatters(ctx, files), platform.layer, "agent");
  expect(exit).toStrictEqual(Exit.succeed(undefined));
  return {
    calls: platform.spawned.filter((c) => !isYarnProbe(c)).map((c) => [c.command, ...c.args]),
    spawned: platform.spawned,
  };
});

const PRETTIER_X = [
  "npx",
  "--package",
  "prettier@latest",
  "--",
  "prettier",
  "--ignore-unknown",
  "--write",
  "x.ts",
];
const BIOME_X = [
  "npx",
  "--package",
  "@biomejs/biome@latest",
  "--",
  "biome",
  "format",
  "--write",
  "x.ts",
];

describe("runFormatters", () => {
  it.effect("no-op when files is empty", () =>
    Effect.gen(function* () {
      const { calls } = yield* format(makeCtx({ deps: { prettier: "3.0.0" } }), []);
      expect(calls).toHaveLength(0);
    }),
  );

  it.effect("no-op when no supported formatter is in deps", () =>
    Effect.gen(function* () {
      const { calls } = yield* format(makeCtx({ deps: { next: "15.0.0" } }), ["a.ts"]);
      expect(calls).toHaveLength(0);
    }),
  );

  it.effect("runs prettier via the package-manager's preferred runner (bun → bunx)", () =>
    Effect.gen(function* () {
      const { calls, spawned } = yield* format(
        makeCtx({ packageManager: "bun", deps: { prettier: "3.0.0" } }),
        ["src/a.ts", "src/b.ts"],
      );
      expect(calls).toEqual([
        [
          "bunx",
          "--package",
          "prettier@latest",
          "--",
          "prettier",
          "--ignore-unknown",
          "--write",
          "src/a.ts",
          "src/b.ts",
        ],
      ]);
      expect(spawned.at(-1)?.cwd).toBe(CWD);
    }),
  );

  it.effect("runs biome via pnpm dlx when packageManager is pnpm", () =>
    Effect.gen(function* () {
      const { calls } = yield* format(
        makeCtx({ packageManager: "pnpm", deps: { "@biomejs/biome": "1.9.0" } }),
        ["src/a.ts"],
      );
      // pnpm dlx fetches the package into an isolated store (no pin needed) and
      // runs its `biome` bin.
      expect(calls).toEqual([
        ["pnpm", "dlx", "@biomejs/biome@latest", "format", "--write", "src/a.ts"],
      ]);
    }),
  );

  it.effect("runs both prettier and biome when both are in deps, in FORMATTERS order", () =>
    Effect.gen(function* () {
      const { calls } = yield* format(
        makeCtx({ packageManager: "npm", deps: { prettier: "3.0.0", "@biomejs/biome": "1.9.0" } }),
        ["x.ts"],
      );
      expect(calls).toEqual([PRETTIER_X, BIOME_X]);
    }),
  );

  it.effect("falls back to the first available runner when the pm's runner is missing", () =>
    Effect.gen(function* () {
      // Project says bun, but only npx/pnpm are on PATH.
      const { calls } = yield* format(
        makeCtx({ packageManager: "bun", deps: { prettier: "3.0.0" } }),
        ["x.ts"],
        { onPath: ["npx", "pnpm"] },
      );
      expect(calls).toEqual([PRETTIER_X]);
    }),
  );

  it.effect("skips silently when no runners are on PATH", () =>
    Effect.gen(function* () {
      const { calls } = yield* format(
        makeCtx({ packageManager: "bun", deps: { prettier: "3.0.0" } }),
        ["x.ts"],
        { onPath: [] },
      );
      expect(calls).toHaveLength(0);
    }),
  );

  it.effect("excludes yarn when yarn dlx probe fails (Yarn Classic)", () =>
    Effect.gen(function* () {
      const { calls } = yield* format(
        makeCtx({ packageManager: "yarn", deps: { prettier: "3.0.0" } }),
        ["x.ts"],
        { onPath: ["yarn"], spawn: (c) => (isYarnProbe(c) ? { exitCode: 1 } : undefined) },
      );
      expect(calls).toHaveLength(0);
    }),
  );

  it.effect("swallows spawn errors (best-effort) and continues to later formatters", () =>
    Effect.gen(function* () {
      const { calls } = yield* format(
        makeCtx({ packageManager: "npm", deps: { prettier: "3.0.0", "@biomejs/biome": "1.9.0" } }),
        ["x.ts"],
        { spawn: (c) => (c.args.includes("prettier") ? { notFound: true } : undefined) },
      );
      expect(calls).toEqual([PRETTIER_X, BIOME_X]);
    }),
  );

  it.effect("ignores non-zero exit code from formatter (best-effort)", () =>
    Effect.gen(function* () {
      const { calls } = yield* format(
        makeCtx({ packageManager: "npm", deps: { prettier: "3.0.0", "@biomejs/biome": "1.9.0" } }),
        ["x.ts"],
        { spawn: () => ({ exitCode: 1 }) },
      );
      // Both formatters attempted despite prettier exiting non-zero.
      expect(calls).toEqual([PRETTIER_X, BIOME_X]);
    }),
  );

  it.effect("no-op when ctx.deps is empty", () =>
    Effect.gen(function* () {
      const { calls } = yield* format(makeCtx({ packageManager: "bun", deps: {} }), ["x.ts"]);
      expect(calls).toHaveLength(0);
    }),
  );

  it.effect("pins the package so the runner can't resolve a project-local bin", () =>
    Effect.gen(function* () {
      const { calls } = yield* format(
        makeCtx({ packageManager: "bun", deps: { prettier: "3.0.0" } }),
        ["x.ts"],
      );

      // The bin only appears after the `--`, never as a bare argv the runner
      // could resolve from node_modules/.bin.
      expect(calls[0]!.slice(0, 4)).toEqual(["bunx", "--package", "prettier@latest", "--"]);
    }),
  );
});
