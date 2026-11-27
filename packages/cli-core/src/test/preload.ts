/**
 * Loaded before every unit test file (see the `bunfig.toml` at the repo root and in
 * `packages/cli-core`, since Bun only reads the one in the working directory). E2E has its own
 * `test/e2e/bunfig.toml` and never loads this file: it needs the credentials cleared here.
 *
 * Bun runs a preload once per test file and resets the env between files, so everything set here
 * is per file. `Bun.spawn`/`spawnSync` without an `env` option pass on the env the process
 * started with and miss these changes; `Bun.$`, `node:child_process` and `env: process.env` see
 * them.
 */
import { afterAll } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REPOSITORY_GIT_VARIABLES } from "../startup/git-env.ts";
import { MCP_CLIENT_ENV_VARS } from "./lib/mcp-client-env.ts";

// A temp dir per test file, so files running concurrently (or several `bun run test` processes)
// never share a path under `os.tmpdir()`, such as the migrate import lock. Removed once the
// file's tests finish; `process.on("exit")` doesn't fire under `--parallel`, `afterAll` does.
const dir = realpathSync(mkdtempSync(join(tmpdir(), "clerk-cli-test-")));
process.env.TMPDIR = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Keep git from finding a repository that encloses the temp dir (a TMPDIR inside a checkout), which
// would let tests write `.clerk/` into it and edit its `.gitignore`. Git still searches upward
// from the ceiling directory itself, so the ceiling is the temp dir's parent; tests that
// `git init` inside the temp dir keep working. The repo-selecting vars would override discovery.
for (const key of REPOSITORY_GIT_VARIABLES) delete process.env[key];
process.env.GIT_CEILING_DIRECTORIES = dirname(dir);

// These env vars relocate the configs the MCP clients read and write
// (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`, `HERMES_HOME`,
// `HERMES_DATA_DIR_SUFFIX`) or the base directories some of them resolve
// under (`XDG_CONFIG_HOME`, `APPDATA`, `LOCALAPPDATA`). A test whose fake
// platform inherits `process.env` (the integration harness) and reaches a
// real filesystem would otherwise operate on a developer's real config files
// — including deleting them — so clear them all before any test code runs.
// MCP tests pass the ones they need in the fake platform's `env`.
for (const key of MCP_CLIENT_ENV_VARS) delete process.env[key];

// A developer's own CLERK_* settings change what the CLI resolves: credentials and API URLs
// (CLERK_SECRET_KEY wins over a linked profile), output mode, migrate limits, the firebase
// fallbacks `clerk migrate import` reads when a flag is missing, and more. Clear them all except
// the telemetry opt-out, which CI sets for every job. Colour vars change rendered output.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("CLERK_") && key !== "CLERK_TELEMETRY_DISABLED") delete process.env[key];
}
delete process.env.NO_COLOR;
delete process.env.FORCE_COLOR;

// Set, don't clear: without it the CLI falls back to the developer's real config and data dirs.
// `constants.ts` reads it at module scope, after this preload has run. CLERK_MIGRATE_DIR stays
// cleared: migrate tests expect the project-relative default (`<project root>/.clerk/migrate`),
// which the git ceiling above keeps inside the temp dir.
process.env.CLERK_CONFIG_DIR = join(dir, "config");
