/**
 * The test runner. Run through the package scripts, which start Vitest on the
 * Bun runtime (`bun --bun vitest`): the CLI and many tests call Bun APIs
 * (`Bun.spawn`, `Bun.file`, `Bun.serve`, `bun:sqlite`).
 *
 *   bun run test       # the `unit` project
 *   bun run test:e2e   # the `e2e` project
 *
 * Every test file runs in its own forked worker, so module state, env and
 * `process.exitCode` never carry over between files.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { bunFileImports } from "./packages/cli-core/src/test/vite-bun-file-imports.ts";

export default defineConfig({
  plugins: [bunFileImports()],
  // TRANSITIONAL: removed once no test imports `bun:test`.
  resolve: {
    alias: {
      "bun:test": fileURLToPath(
        new URL("./packages/cli-core/src/test/bun-test-compat.ts", import.meta.url),
      ),
    },
  },
  test: {
    pool: "forks",
    isolate: true,
    // `vi.stubEnv` / `vi.stubGlobal` are undone after every test.
    unstubEnvs: true,
    unstubGlobals: true,
    // `bun:*` builtins and `bun` itself are provided by the runtime.
    server: { deps: { external: [/^bun(?::.*)?$/] } },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: [
            "packages/cli-core/src/**/*.test.ts",
            "packages/extras/src/**/*.test.ts",
            "scripts/**/*.test.ts",
          ],
          setupFiles: ["./packages/cli-core/src/test/setup.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "e2e",
          include: ["test/e2e/**/*.test.ts"],
          exclude: ["test/e2e/fixtures/**"],
          setupFiles: ["./test/e2e/setup.ts"],
          retry: 1,
        },
      },
    ],
  },
});
