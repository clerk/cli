import { test, expect, describe, afterEach } from "bun:test";
import { Exit } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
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
async function format(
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
  const exit = await runCommandEffect(runFormatters(ctx, files), platform.layer, "agent");
  expect(exit).toStrictEqual(Exit.succeed(undefined));
  return {
    calls: platform.spawned.filter((c) => !isYarnProbe(c)).map((c) => [c.command, ...c.args]),
    spawned: platform.spawned,
  };
}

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
  afterEach(() => _resetMode());

  test("no-op when files is empty", async () => {
    const { calls } = await format(makeCtx({ deps: { prettier: "3.0.0" } }), []);
    expect(calls).toHaveLength(0);
  });

  test("no-op when no supported formatter is in deps", async () => {
    const { calls } = await format(makeCtx({ deps: { next: "15.0.0" } }), ["a.ts"]);
    expect(calls).toHaveLength(0);
  });

  test("runs prettier via the package-manager's preferred runner (bun → bunx)", async () => {
    const { calls, spawned } = await format(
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
  });

  test("runs biome via pnpm dlx when packageManager is pnpm", async () => {
    const { calls } = await format(
      makeCtx({ packageManager: "pnpm", deps: { "@biomejs/biome": "1.9.0" } }),
      ["src/a.ts"],
    );
    // pnpm dlx fetches the package into an isolated store (no pin needed) and
    // runs its `biome` bin.
    expect(calls).toEqual([
      ["pnpm", "dlx", "@biomejs/biome@latest", "format", "--write", "src/a.ts"],
    ]);
  });

  test("runs both prettier and biome when both are in deps, in FORMATTERS order", async () => {
    const { calls } = await format(
      makeCtx({ packageManager: "npm", deps: { prettier: "3.0.0", "@biomejs/biome": "1.9.0" } }),
      ["x.ts"],
    );
    expect(calls).toEqual([PRETTIER_X, BIOME_X]);
  });

  test("falls back to the first available runner when the pm's runner is missing", async () => {
    // Project says bun, but only npx/pnpm are on PATH.
    const { calls } = await format(
      makeCtx({ packageManager: "bun", deps: { prettier: "3.0.0" } }),
      ["x.ts"],
      { onPath: ["npx", "pnpm"] },
    );
    expect(calls).toEqual([PRETTIER_X]);
  });

  test("skips silently when no runners are on PATH", async () => {
    const { calls } = await format(
      makeCtx({ packageManager: "bun", deps: { prettier: "3.0.0" } }),
      ["x.ts"],
      { onPath: [] },
    );
    expect(calls).toHaveLength(0);
  });

  test("excludes yarn when yarn dlx probe fails (Yarn Classic)", async () => {
    const { calls } = await format(
      makeCtx({ packageManager: "yarn", deps: { prettier: "3.0.0" } }),
      ["x.ts"],
      { onPath: ["yarn"], spawn: (c) => (isYarnProbe(c) ? { exitCode: 1 } : undefined) },
    );
    expect(calls).toHaveLength(0);
  });

  test("swallows spawn errors (best-effort) and continues to later formatters", async () => {
    const { calls } = await format(
      makeCtx({ packageManager: "npm", deps: { prettier: "3.0.0", "@biomejs/biome": "1.9.0" } }),
      ["x.ts"],
      { spawn: (c) => (c.args.includes("prettier") ? { notFound: true } : undefined) },
    );
    expect(calls).toEqual([PRETTIER_X, BIOME_X]);
  });

  test("ignores non-zero exit code from formatter (best-effort)", async () => {
    const { calls } = await format(
      makeCtx({ packageManager: "npm", deps: { prettier: "3.0.0", "@biomejs/biome": "1.9.0" } }),
      ["x.ts"],
      { spawn: () => ({ exitCode: 1 }) },
    );
    // Both formatters attempted despite prettier exiting non-zero.
    expect(calls).toEqual([PRETTIER_X, BIOME_X]);
  });

  test("no-op when ctx.deps is empty", async () => {
    const { calls } = await format(makeCtx({ packageManager: "bun", deps: {} }), ["x.ts"]);
    expect(calls).toHaveLength(0);
  });

  test("pins the package so the runner can't resolve a project-local bin", async () => {
    const { calls } = await format(
      makeCtx({ packageManager: "bun", deps: { prettier: "3.0.0" } }),
      ["x.ts"],
    );

    // The bin only appears after the `--`, never as a bare argv the runner
    // could resolve from node_modules/.bin.
    expect(calls[0]!.slice(0, 4)).toEqual(["bunx", "--package", "prettier@latest", "--"]);
  });
});
