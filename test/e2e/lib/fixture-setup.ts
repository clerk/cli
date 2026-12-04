import { mkdtemp, cp, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseEnv } from "node:util";
import { fixtures, type FixtureName } from "../fixtures.manifest.ts";
import type { FixtureConfig } from "./types.ts";
import { log } from "./logger.ts";
import { clerk } from "./cli.ts";
import { toolEnv } from "./tool-env.ts";

const FIXTURES_DIR = join(import.meta.dirname, "..", "fixtures");

function requireEnv(name: string): string {
  const val = process.env[name];
  if (!val) throw new Error(`Missing required env var: ${name}. Set it before running e2e tests.`);
  return val;
}

/** Throw with a descriptive message if a shell command failed. */
function assertSuccess(
  label: string,
  result: { exitCode: number; stderr: { toString(): string } },
): void {
  if (result.exitCode !== 0) {
    throw new Error(`${label}:\n${result.stderr.toString()}`);
  }
}

/**
 * Copy the fixture directory into an existing project dir.
 */
async function copyFixture(fixtureDir: string, projectDir: string): Promise<void> {
  await cp(fixtureDir, projectDir, { recursive: true });
}

/**
 * Best-effort recursive remove. Cleanup runs after the test has already
 * passed, so a stray filesystem error here must not fail the test. Bun's
 * node:fs/promises is known to surface transient EFAULT from rm under
 * concurrent load (oven-sh/bun#28958, #9298); the OS reclaims /tmp anyway.
 */
async function safeRm(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (err) {
    log(`rm failed for ${path}: ${err}`);
  }
}

/**
 * Pre-link the project to the test Clerk application using an isolated
 * CLERK_CONFIG_DIR, so `clerk init` finds an existing link and skips the
 * interactive app picker.
 */
export async function linkProject(
  projectDir: string,
  configDir: string,
  options: { platformApiUrl?: string } = {},
): Promise<void> {
  const appId = requireEnv("CLERK_CLI_TEST_APP_ID");
  const platformAPIKey = requireEnv("CLERK_PLATFORM_API_KEY");

  const result = await clerk`--mode human link --app ${appId}`
    .cwd(projectDir)
    .env({
      CLERK_CONFIG_DIR: configDir,
      CLERK_PLATFORM_API_KEY: platformAPIKey,
      CLERK_TELEMETRY_DISABLED: "1",
      ...(options.platformApiUrl ? { CLERK_PLATFORM_API_URL: options.platformApiUrl } : {}),
    })
    .quiet()
    .nothrow();

  assertSuccess("clerk link failed", result);
}

export async function gitInit(projectDir: string): Promise<void> {
  const result =
    await Bun.$`git -c commit.gpgsign=false init && git add -A && git -c commit.gpgsign=false commit -m "init" --allow-empty`
      .cwd(projectDir)
      .env({
        ...process.env,
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@test.com",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@test.com",
      })
      .quiet()
      .nothrow();

  assertSuccess("git init failed", result);
}

/**
 * Run `clerk init --yes --no-skills` against the project directory using the
 * pre-linked config. Skills install is skipped to avoid polluting the project
 * with skill template files that break framework typecheck.
 */
async function runClerkInit(projectDir: string, configDir: string): Promise<void> {
  const platformAPIKey = requireEnv("CLERK_PLATFORM_API_KEY");

  const result = await clerk`--mode human init --yes --no-skills`
    .cwd(projectDir)
    .env({
      CLERK_CONFIG_DIR: configDir,
      CLERK_PLATFORM_API_KEY: platformAPIKey,
      CLERK_TELEMETRY_DISABLED: "1",
    })
    .quiet()
    .nothrow();

  assertSuccess("clerk init failed", result);
}

/**
 * Publishable key names by the fixture dependency that selects them, most
 * specific first (`expo` and the Vite frameworks also depend on `react`).
 * Kept here rather than imported from the CLI so the fixture checks the names
 * `clerk init` writes instead of trusting the CLI's own detection.
 */
const PUBLISHABLE_KEY_NAMES: ReadonlyArray<readonly [dep: string, name: string]> = [
  ["next", "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY"],
  ["astro", "PUBLIC_CLERK_PUBLISHABLE_KEY"],
  ["nuxt", "NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY"],
  ["expo", "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY"],
  ["@tanstack/react-start", "VITE_CLERK_PUBLISHABLE_KEY"],
  ["react-router", "VITE_CLERK_PUBLISHABLE_KEY"],
  ["vue", "VITE_CLERK_PUBLISHABLE_KEY"],
  ["react", "VITE_CLERK_PUBLISHABLE_KEY"],
];

/** The publishable and secret key names the fixture's framework reads. */
async function keyNames(
  projectDir: string,
): Promise<{ publishableKeyName: string; secretKeyName: string }> {
  const pkg: { dependencies?: object; devDependencies?: object } = await Bun.file(
    join(projectDir, "package.json"),
  ).json();
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const match = PUBLISHABLE_KEY_NAMES.find(([dep]) => dep in deps);
  return {
    publishableKeyName: match?.[1] ?? "CLERK_PUBLISHABLE_KEY",
    secretKeyName: "nuxt" in deps ? "NUXT_CLERK_SECRET_KEY" : "CLERK_SECRET_KEY",
  };
}

/** Parse env files written by clerk init into a merged Record<string, string>.
 *  Reads both .env.local and .env since the target depends on the framework. */
async function parseEnvFiles(projectDir: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const name of [".env", ".env.local"]) {
    const file = Bun.file(join(projectDir, name));
    if (await file.exists()) {
      Object.assign(result, parseEnv(await file.text()));
    }
  }
  if (Object.keys(result).length === 0) {
    throw new Error(
      `No .env or .env.local found in ${projectDir}. Did clerk init run successfully?`,
    );
  }
  return result;
}

export type Fixture = {
  name: FixtureName;
  config: FixtureConfig;
  fixtureDir: string;
  projectDir: string;
  configDir: string;
  publishableKey: string;
  secretKey: string;
  cleanup: () => Promise<void>;
};

/** How long to wait before setting a fixture up again after the Clerk API throttled it. */
const THROTTLED_RETRY_DELAY_MS = 15_000;

/** Whether an error, or any error in its `cause` chain, reports an HTTP 429 from the Clerk API. */
function isThrottled(err: unknown): boolean {
  return err instanceof Error && (err.message.includes("(429)") || isThrottled(err.cause));
}

/**
 * Shared setup: look up the fixture in the manifest, copy it to a temp dir,
 * pre-link, run clerk init, npm ci. Returns a `Fixture` that embeds the
 * resolved config and fixtureDir so downstream helpers don't need to thread
 * them separately.
 *
 * Fixture files run in parallel, so their `clerk link` and `clerk init` calls
 * reach the Platform API in a burst that it can throttle. Setup runs in
 * `beforeAll`, which vitest's `retry` does not rerun, so a throttled setup
 * runs once more here, in fresh temp dirs.
 */
export async function setupFixture(name: FixtureName): Promise<Fixture> {
  try {
    return await setupFixtureOnce(name);
  } catch (err) {
    if (!isThrottled(err)) throw err;
    log(`setup throttled by the Clerk API, retrying in ${THROTTLED_RETRY_DELAY_MS / 1000}s`);
    await Bun.sleep(THROTTLED_RETRY_DELAY_MS);
    return setupFixtureOnce(name);
  }
}

async function setupFixtureOnce(name: FixtureName): Promise<Fixture> {
  const config = fixtures[name];
  const fixtureDir = join(FIXTURES_DIR, name);
  log("setup started");

  // Resolve symlinks (macOS /var -> /private/var) so profile keys match across commands
  const tmp = await realpath(tmpdir());
  const projectDir = await mkdtemp(join(tmp, `clerk-e2e-${name}-`));
  const configDir = await mkdtemp(join(tmp, "clerk-e2e-config-"));
  await copyFixture(fixtureDir, projectDir);
  log("fixture copied");

  let publishableKey = "";
  let secretKey = "";

  try {
    // Git-init before linking so the profile key matches for later commands
    await gitInit(projectDir);
    log("git init done");

    // The magic happens here, we actually test out `clerk link` and `clerk init`
    await linkProject(projectDir, configDir);
    log("clerk link done");

    await runClerkInit(projectDir, configDir);
    log("clerk init done");

    // Verify clerk init wrote env files and extract keys.
    const envVars = await parseEnvFiles(projectDir);
    const { publishableKeyName, secretKeyName } = await keyNames(projectDir);

    publishableKey = envVars[publishableKeyName] ?? "";
    if (!publishableKey) {
      throw new Error(`${publishableKeyName} not found in env files written by clerk init.`);
    }

    secretKey = envVars[secretKeyName] ?? "";
    if (!secretKey) {
      throw new Error(`${secretKeyName} not found in env files written by clerk init.`);
    }

    const install = await Bun.$`npm ci --ignore-scripts --legacy-peer-deps`
      .cwd(projectDir)
      .env(toolEnv())
      .quiet()
      .nothrow();
    assertSuccess("npm ci failed", install);
    log("npm ci done");
  } catch (err) {
    await safeRm(projectDir);
    await safeRm(configDir);
    throw new Error("setup failed", { cause: err });
  }

  log("setup complete");

  const cleanup = async () => {
    log("cleanup started");
    await safeRm(projectDir);
    await safeRm(configDir);
    log("cleanup done");
  };

  return {
    name,
    config,
    fixtureDir,
    projectDir,
    configDir,
    publishableKey,
    secretKey,
    cleanup,
  };
}
