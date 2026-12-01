/**
 * Startup must not pay for Effect.
 *
 * Every command runs `createProgram()`, so anything its static imports pull in
 * is loaded before even `clerk --version` can answer. Effect actions load their
 * programs with a dynamic `import()` when they run instead. This runs in a real
 * child process so the test runner's own module graph cannot hide or add a load.
 *
 * What may load is the startup boundary in `test/lib/startup-boundary.ts`;
 * `startup-boundary.test.ts` checks the imports that keep it closed.
 */

import { expect, test } from "vitest";
import { CLI_CORE_SRC, inStartupBoundary } from "./test/lib/startup-boundary.ts";

const CLI_PROGRAM_MODULE = `${import.meta.dirname}/cli-program.ts`;
const COMPLETE_MODULE = `${import.meta.dirname}/commands/completion/__complete.ts`;

/**
 * Runs `run` after importing `createProgram`, then reports what it wrote to
 * stdout and every module loaded by then.
 */
async function modulesLoadedBy(run: string): Promise<{ loaded: string[]; output: string }> {
  const source = `
    const { createProgram } = await import(${JSON.stringify(CLI_PROGRAM_MODULE)});
    ${run}
    console.log("\\n" + JSON.stringify(Object.keys(require.cache)));
  `;

  const proc = Bun.spawn(["bun", "-e", source], {
    stdout: "pipe",
    stderr: "inherit",
    env: {
      ...process.env,
      // Never emit a real event from a test run.
      CLERK_TELEMETRY_DISABLED: "1",
    },
  });

  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(exitCode).toBe(0);
  const split = stdout.trimEnd().lastIndexOf("\n");
  const loaded: unknown = JSON.parse(stdout.slice(split + 1));
  if (!Array.isArray(loaded) || !loaded.every((path): path is string => typeof path === "string")) {
    throw new Error(`Expected a JSON array of module paths, got: ${stdout}`);
  }
  return { loaded, output: stdout.slice(0, split) };
}

/**
 * Loaded modules that registration must not pay for: anything from `effect` or
 * an `@effect/*` package, and any cli-core module outside the startup boundary.
 */
const outsideBoundary = (loaded: string[]) =>
  loaded.filter(
    (path) =>
      /\/node_modules\/(effect|@effect\/[^/]+)\//.test(path) ||
      (path.startsWith(CLI_CORE_SRC) && !inStartupBoundary(path.slice(CLI_CORE_SRC.length))),
  );

test("registering commands loads nothing outside the startup boundary", async () => {
  const { loaded } = await modulesLoadedBy("createProgram();");

  // Guards against a vacuous pass if require.cache stops listing ES modules.
  expect(loaded).toContain(CLI_PROGRAM_MODULE);
  expect(outsideBoundary(loaded)).toEqual([]);
}, 15_000);

// `cli.ts` answers `__complete` on every Tab press, before the line is parsed.
test("the __complete fast path loads nothing outside the startup boundary", async () => {
  const { loaded, output } = await modulesLoadedBy(`
    const { completeHandler } = await import(${JSON.stringify(COMPLETE_MODULE)});
    completeHandler(createProgram(), ["comp"]);
  `);

  expect(output).toContain("completion\tGenerate shell autocompletion script\n");
  expect(loaded).toContain(COMPLETE_MODULE);
  expect(outsideBoundary(loaded)).toEqual([]);
}, 15_000);

// `--version` and `--help` are answered before the parser, which loads Effect.
test.each([{ argv: ["--version"] }, { argv: ["apps", "--help"] }])(
  "answering $argv loads nothing outside the startup boundary",
  async ({ argv }) => {
    const { loaded } = await modulesLoadedBy(`
      const { runProgram } = await import(${JSON.stringify(CLI_PROGRAM_MODULE)});
      await runProgram(createProgram(), ${JSON.stringify(argv)});
    `);

    expect(loaded).toContain(CLI_PROGRAM_MODULE);
    expect(outsideBoundary(loaded)).toEqual([]);
  },
  15_000,
);
