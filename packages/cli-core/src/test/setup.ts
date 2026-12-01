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
 * - `CLERK_CONFIG_DIR`, `CLERK_MIGRATE_DIR`, `CLERK_CACHE_DIR` and the XDG data, cache and state
 *   homes pointed into the dir. Deleting them instead would send writes to the
 *   developer's real config.
 * - Every env var that would change what a command does (credentials, API
 *   URLs, mode, colour, limits) cleared, so an exported value in the shell
 *   that runs the suite can't decide a test. The telemetry opt-outs
 *   (`CLERK_TELEMETRY_DISABLED`, `DO_NOT_TRACK`) stay: CI relies on them.
 * - The env vars that relocate the MCP clients' configs cleared, since the
 *   integration harness inherits `process.env` over a real filesystem.
 *
 * The e2e project has its own setup (`test/e2e/setup.ts`): it needs the
 * credentials this one clears.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";
import { REPOSITORY_SELECTING_GIT_VARS } from "../lib/git.ts";
import { MCP_CLIENT_ENV_VARS } from "./lib/mcp-client-env.ts";
// Load the version module before any test file, so its build-time fallback
// resolves the same way in every worker.
import "../startup/version.ts";

/** Env vars the CLI reads that would make a test depend on the developer's shell. */
const AMBIENT_ENV_VARS = [
  "CLERK_SECRET_KEY",
  "CLERK_PLATFORM_API_KEY",
  "CLERK_PUBLISHABLE_KEY",
  "CLERK_PLATFORM_API_URL",
  "CLERK_BACKEND_API_URL",
  "CLERK_DASHBOARD_URL",
  "CLERK_MCP_URL",
  "CLERK_OAUTH_BASE_URL",
  "CLERK_OAUTH_CLIENT_ID",
  "CLERK_OAUTH_SCOPES",
  "CLERK_TELEMETRY_URL",
  "CLERK_MODE",
  "CLERK_EXPERIMENTAL",
  "CLERK_AUTH_TIMEOUT_MS",
  "CLERK_MIGRATE_RATE_LIMIT",
  "CLERK_MIGRATE_BATCH_LIMIT",
  "CLERK_MIGRATE_CONCURRENCY_LIMIT",
  "CLERK_MIGRATE_DEV_USER_LIMIT",
  "CLERK_UPDATE_CHANNEL",
  "CLERK_INSTALL_METHOD",
  // `clerk migrate import --source firebase` falls back to these when a flag
  // is missing.
  "CLERK_FIREBASE_SIGNER_KEY",
  "CLERK_FIREBASE_SALT_SEPARATOR",
  "CLERK_FIREBASE_ROUNDS",
  "CLERK_FIREBASE_MEM_COST",
  "NO_COLOR",
  "FORCE_COLOR",
] as const;

// An inherited TMPDIR that doesn't exist yet would fail every file.
mkdirSync(tmpdir(), { recursive: true });
const sandbox = mkdtempSync(join(tmpdir(), "clerk-cli-test-"));
const subdir = (name: string) => {
  const path = join(sandbox, name);
  mkdirSync(path, { recursive: true });
  return path;
};

for (const key of [...AMBIENT_ENV_VARS, ...MCP_CLIENT_ENV_VARS, ...REPOSITORY_SELECTING_GIT_VARS]) {
  delete process.env[key];
}
process.env.TMPDIR = sandbox;
process.env.GIT_CEILING_DIRECTORIES = dirname(realpathSync(sandbox));
process.env.CLERK_CONFIG_DIR = subdir("config");
process.env.CLERK_MIGRATE_DIR = subdir("migrate");
process.env.CLERK_CACHE_DIR = subdir("clerk-cache");
process.env.XDG_DATA_HOME = subdir("data");
process.env.XDG_CACHE_HOME = subdir("cache");
process.env.XDG_STATE_HOME = subdir("state");

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});
