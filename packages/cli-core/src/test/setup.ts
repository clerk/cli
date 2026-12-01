/**
 * Vitest setup for the unit and integration suite (the `unit` project in the
 * root `vitest.config.mts`). Vitest runs it in every test file's worker before
 * the file loads, so each file gets its own sandbox:
 *
 * - A fresh temp dir, which becomes `TMPDIR` and is removed when the file's
 *   tests finish. Nothing a test writes through `os.tmpdir()` (the migrate
 *   import lock, `mkdtemp` fixtures) is shared between files or runs.
 * - `GIT_CEILING_DIRECTORIES` set to that dir's parent, so git run in it never
 *   discovers the checkout the suite runs from, even when the inherited TMPDIR
 *   is inside one. Git still searches upward from the ceiling directory
 *   itself, which is why the ceiling is the parent and not the dir.
 * - `CLERK_CONFIG_DIR`, `CLERK_CACHE_DIR` and the XDG data, cache and state
 *   homes pointed into the dir. Deleting them instead would send writes to the
 *   developer's real config. `CLERK_MIGRATE_DIR` stays unset: migrate tests
 *   expect the project-relative default, which the git ceiling keeps inside
 *   the dir.
 * - Every other `CLERK_*` var and the colour vars cleared, so an exported
 *   value in the shell that runs the suite can't decide a test. The telemetry
 *   opt-outs (`CLERK_TELEMETRY_DISABLED`, `DO_NOT_TRACK`) stay: CI relies on
 *   them. So do `CLERK_RECORD_FAILURE_REPORT` and `CLERK_RECORD_CLERK_ERRORS`,
 *   which a developer sets on purpose to re-record a recording.
 * - The env vars that relocate the MCP clients' configs cleared, since the
 *   integration harness inherits `process.env` over a real filesystem.
 *
 * `Bun.spawn`/`spawnSync` without an `env` option pass on the env the worker
 * started with and miss all of this: a test that spawns the CLI passes
 * `env: process.env` (or a copy).
 *
 * The e2e project has its own setup (`test/e2e/setup.ts`): it needs the
 * credentials this one clears.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";
import { MCP_CLIENT_ENV_VARS } from "./lib/mcp-client-env.ts";

// An inherited TMPDIR that doesn't exist yet would fail mkdtemp.
mkdirSync(tmpdir(), { recursive: true });
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "clerk-cli-test-")));
const subdir = (name: string) => {
  const path = join(sandbox, name);
  mkdirSync(path, { recursive: true });
  return path;
};

for (const key of MCP_CLIENT_ENV_VARS) delete process.env[key];
// A developer's CLERK_* settings change what the CLI resolves (credentials, API URLs, mode,
// migrate limits, the firebase fallbacks). Clear them all but the telemetry opt-out, which CI
// sets for every job, and the switches that re-record `failure-report.expected.json` and
// `clerk-errors.expected.json`. Colour vars change rendered output.
const KEPT_CLERK_VARS = new Set([
  "CLERK_TELEMETRY_DISABLED",
  "CLERK_RECORD_FAILURE_REPORT",
  "CLERK_RECORD_CLERK_ERRORS",
]);
for (const key of Object.keys(process.env)) {
  if (key.startsWith("CLERK_") && !KEPT_CLERK_VARS.has(key)) delete process.env[key];
}
delete process.env.NO_COLOR;
delete process.env.FORCE_COLOR;
process.env.TMPDIR = sandbox;
process.env.GIT_CEILING_DIRECTORIES = dirname(sandbox);
process.env.CLERK_CONFIG_DIR = subdir("config");
process.env.CLERK_CACHE_DIR = subdir("clerk-cache");
process.env.XDG_DATA_HOME = subdir("data");
process.env.XDG_CACHE_HOME = subdir("cache");
process.env.XDG_STATE_HOME = subdir("state");

// Product modules load only now: `startup/constants.ts` reads CLERK_CONFIG_DIR
// at module scope, so a static import that reached it would resolve the
// developer's real config dir before the lines above ran.
const { REPOSITORY_SELECTING_GIT_VARS } = await import("../lib/git.ts");
for (const key of REPOSITORY_SELECTING_GIT_VARS) delete process.env[key];
// Load the version module before any test file, so its build-time fallback
// resolves the same way in every worker.
await import("../startup/version.ts");

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});
