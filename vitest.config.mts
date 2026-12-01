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
import { mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { defineConfig } from "vitest/config";
import { REPOSITORY_SELECTING_GIT_VARS } from "./packages/cli-core/src/lib/git.ts";
import { bunFileImports } from "./packages/cli-core/src/test/vite-bun-file-imports.ts";

// Set here, in the process that forks the workers, as well as in each file's
// setup: a child that `Bun.spawn` starts without an `env` (Effect's process
// spawner, which runs `git`) gets the env its worker started with, not the one
// the setup built. Each file's sandbox is made directly under `tmpdir()`, so
// this is the same ceiling the setup sets, and git run in a sandbox never
// finds a checkout that encloses TMPDIR.
mkdirSync(tmpdir(), { recursive: true });
for (const key of REPOSITORY_SELECTING_GIT_VARS) delete process.env[key];
process.env.GIT_CEILING_DIRECTORIES = realpathSync(tmpdir());

// `scripts/sign-macos.ts` reads Bun's `import.meta.dir`, which vite's module
// runner leaves undefined. Rewritten for that one file, so any other use of it
// in code tests load still fails.
const signMacosImportMetaDir = {
  name: "sign-macos-import-meta-dir",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!id.endsWith("/scripts/sign-macos.ts")) return;
    return code.replaceAll(/\bimport\.meta\.dir\b/g, "import.meta.dirname");
  },
};

export default defineConfig({
  plugins: [bunFileImports(), signMacosImportMetaDir],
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
            "install.test.ts",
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
