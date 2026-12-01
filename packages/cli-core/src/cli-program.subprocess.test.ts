/**
 * `clerk --version` must not pay for Effect.
 *
 * `cli.ts` answers it before importing `cli-program.ts`, whose command tree
 * loads Effect. This runs the entry point in a real child process so the test
 * runner's own module graph cannot hide or add a load.
 *
 * What may load is the startup boundary in `test/lib/startup-boundary.ts`;
 * `startup-boundary.test.ts` checks the imports that keep it closed.
 */

import { expect, test } from "vitest";
import { CLI_CORE_SRC, inStartupBoundary } from "./test/lib/startup-boundary.ts";

const CLI_MODULE = `${import.meta.dirname}/cli.ts`;

/** Runs `cli.ts` with `argv`, then reports its stdout, exit code and every module loaded. */
async function run(argv: readonly string[]) {
  const source = `
    process.on("exit", () => console.log("\\n" + JSON.stringify(Object.keys(require.cache))));
    process.argv = [process.argv[0], ${JSON.stringify(CLI_MODULE)}, ...${JSON.stringify(argv)}];
    await import(${JSON.stringify(CLI_MODULE)});
  `;
  const proc = Bun.spawn(["bun", "-e", source], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      // Never emit a real event, or check for updates, from a test run.
      CLERK_TELEMETRY_DISABLED: "1",
      CLERK_NO_UPDATE_CHECK: "1",
    },
  });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const split = stdout.trimEnd().lastIndexOf("\n");
  const loaded = JSON.parse(stdout.slice(split + 1)) as string[];
  return { exitCode, loaded, output: stdout.slice(0, split) };
}

/** Loaded modules `--version` must not pay for: Effect, and cli-core outside the boundary. */
const outsideBoundary = (loaded: string[]) =>
  loaded.filter(
    (path) =>
      /\/node_modules\/(effect|@effect\/[^/]+)\//.test(path) ||
      (path.startsWith(CLI_CORE_SRC) && !inStartupBoundary(path.slice(CLI_CORE_SRC.length))),
  );

test.each([{ argv: ["--version"] }, { argv: ["-v"] }, { argv: ["--version", "--version"] }])(
  "$argv answers without loading anything outside the startup boundary",
  async ({ argv }) => {
    const { exitCode, loaded, output } = await run(argv);

    expect(exitCode).toBe(0);
    expect(output.trim()).toMatch(/^\d+\.\d+\.\d+/);
    // Guards against a vacuous pass if require.cache stops listing ES modules.
    // (`cli.ts` itself exits before it finishes loading, so it isn't listed.)
    expect(loaded).toContain(`${CLI_CORE_SRC}startup/version.ts`);
    expect(outsideBoundary(loaded)).toEqual([]);
  },
  15_000,
);

test("--help loads the command tree and prints effect/cli's help", async () => {
  const { exitCode, loaded, output } = await run(["--help"]);

  expect(exitCode).toBe(0);
  expect(output).toContain("USAGE");
  expect(output).toContain("clerk <subcommand> [flags]");
  expect(loaded).toContain(`${CLI_CORE_SRC}cli-program.ts`);
}, 15_000);
