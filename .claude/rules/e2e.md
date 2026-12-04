---
description: E2E test instructions and required env vars
paths:
  - "test/e2e/**"
  - "scripts/run-e2e-op.ts"
  - "scripts/refresh-e2e-fixtures.ts"
alwaysApply: false
---

E2E tests verify that `clerk init` produces a buildable, type-safe project with working auth for each supported framework. They live in `test/e2e/`, with fixture directories under `test/e2e/fixtures/`.

## Supported frameworks

Astro, Expo, Express, Fastify, Next.js App Router, Next.js App Router (Next 14, pinned), Next.js Pages Router, Nuxt, React (Vite), React Router, TanStack Start, Vue (Vite) — plus init-behavior tests for iOS and Android.

Not every fixture runs the full build + browser pipeline; coverage depth varies by what the framework can do headless:

- **Browser-tested** (build + typecheck + Playwright sign-in): Astro, Next.js (all variants), Nuxt, React, React Router, TanStack Start, Vue.
- **Server-tested** (typecheck + live HTTP request via `runServerTests`): Express, Fastify. No UI to drive a browser through; instead the dev server is started and a request must come back with the `x-clerk-auth-status` header, proving the scaffolded middleware/plugin runs with the pulled keys. These fixtures come from hand-authored templates in `test/e2e/templates/` (no official scaffolder exists); the refresh script copies the template and pins its `latest` dependency specs.
- **Build-tested** (typecheck + `expo export --platform web`): Expo. Metro bundles the ClerkProvider-wrapped layout, so a broken scaffold fails the export; native binaries would need Xcode/Gradle.
- **Init-behavior-tested** (`test/e2e/native-init.test.ts`): iOS, Android. No package.json, so these skip the manifest/harness entirely: hand-authored marker fixtures (`test/e2e/fixtures/ios/`, `test/e2e/fixtures/android/`, never touched by the refresh script) verify detection, keys pulled into `.env`, zero project writes, and the printed SDK quickstart.

## Required env vars

```sh
CLERK_PLATFORM_API_KEY=<key>    # Platform API key (ak_* format)
CLERK_CLI_TEST_APP_ID=<app-id>  # Clerk application ID to run tests against
```

Both are required. Without `CLERK_PLATFORM_API_KEY` set, all fixture tests will fail immediately.

**Locally, prefer `bun run test:e2e:op`** (see Scripts below). It wraps `test:e2e` in `op run` and resolves `CLERK_PLATFORM_API_KEY` and `CLERK_CLI_TEST_APP_ID` from 1Password in-memory, so no plaintext secrets touch disk. Use `bun run test:e2e` directly only when those env vars are already exported (CI, or contributors without 1Password access).

### Optional env vars

```sh
CLERK_E2E_DEBUG=1                    # Enable verbose logging from test helpers
CLERK_PLATFORM_API_URL=<url>         # Override Platform API base URL (e.g. staging)
CLERK_BACKEND_API_URL=<url>          # Override Backend API base URL (bridged to CLERK_API_URL for @clerk/testing)
CLERK_FAPI=<url>                     # Override Frontend API URL for setupClerkTestingToken
E2E_HAR_DIR=<path>                   # Directory to write HAR files per fixture for network debugging
```

## Scripts

Preferred (secrets resolved from 1Password, no plaintext on disk):

```sh
bun run test:e2e:op                            # Run all fixture tests (workers default to CPU count)
CLERK_E2E_DEBUG=1 bun run test:e2e:op          # Verbose helper logging
E2E_HAR_DIR=test/e2e/.har bun run test:e2e:op  # Capture HAR files for network debugging
```

Extra args after `--` are forwarded to `vitest run --project e2e`. A positional filter narrows the run to matching test files (the file is `test/e2e/<name>.test.ts`, not the `test/e2e/fixtures/<name>/` project dir):

```sh
bun run test:e2e:op -- test/e2e/react.test.ts
```

Direct (CI / contributors without 1Password — env vars must already be set):

```sh
bun run test:e2e
```

Fixture maintenance:

```sh
bun run e2e:refresh-fixtures                             # Re-scaffold every fixture (pinned included)
bun run e2e:refresh-fixtures -- --only nextjs-app-router # Refresh one fixture
```

## Test runner

`bun run test:e2e` runs the `e2e` project in `vitest.config.mts` on the Bun runtime (`bun --bun vitest run --project e2e`). Each test file runs in its own forked worker, so env vars and module singletons never leak between fixtures. The project retries a failed test once (`retry: 1`) for transient FAPI throttling and Playwright timeouts, and loads `test/e2e/setup.ts`, which keeps the credentials but clears the MCP client config vars and drops the `node` shim `bun --bun` puts first on `PATH` (`/tmp/bun-node-*`), so `npx`, the fixture dev servers and their builds run on Node as in CI. Run the CLI through the `clerk` template in `test/e2e/lib/cli.ts` (`` clerk`users list --json` ``), never `Bun.$` with `bun ${CLI_PATH}`: it reads stdin from `/dev/null`, because a vitest fork worker's stdin is a pipe that never closes, and `clerk api` without `-d` reads a non-terminal stdin to its end for a body. Give a fixture's own tooling (`npm ci`, its build, typecheck and dev server) `toolEnv()` from `test/e2e/lib/tool-env.ts`, which drops the env vars vitest sets in its workers: Astro's dev server skips its request handler when `VITEST` is set. `setupFixture()` runs once more in fresh temp dirs when the Platform API throttles it (HTTP 429), since `retry` does not rerun a `beforeAll`. The script first runs `scripts/check-bun-version.ts` to fail fast on an outdated Bun. Vitest takes a test's timeout as its numeric third argument (`test(name, fn, 120_000)`), not Bun's `{ timeout }` object.

## How fixtures work

Each fixture directory contains:

- Framework source files (scaffolded by `config.scaffoldCmd`)
- A checked-in `package-lock.json` (fixtures use npm; the refresh script generates the lockfile so setup can run `npm ci`)
- A `.test.ts` file that calls `createFixtureHarness("<name>")` and passes the returned harness to `runFixtureTests()` and `runBrowserTests()`

Fixture config is no longer exported from each test file. It lives in a single manifest keyed by fixture name (`test/e2e/fixtures.manifest.ts`), which is the source of truth shared by both the test files and `scripts/refresh-e2e-fixtures.ts`. The manifest keys double as the fixture directory names (`test/e2e/fixtures/<name>/`) and as the typed argument to `createFixtureHarness()`. `createFixtureHarness(name)` looks up the entry and threads the resolved `config` and `fixtureDir` through to the setup and test helpers.

### FixtureConfig

The manifest entries satisfy `FixtureConfig`, defined in `test/e2e/lib/types.ts`:

- `scaffoldCmd` - command the refresh script uses to scaffold the project
- `clerkSdk` - Clerk SDK package name (e.g. `@clerk/nextjs`)
- `buildCmd` - build command (e.g. `["next", "build"]`)
- `devCmd` - dev server command; port flag appended automatically (`-p` for Next.js, `--port` for others)
- `notes` - explains why a pinned variant exists (required when `pinnedDependencyRanges` is set)
- `pinnedDependencyRanges` - allowed generated dependency ranges enforced when the refresh script regenerates a pinned fixture
- `packageJsonOverrides` - `package.json` `dependencies` / `devDependencies` merged in after scaffolding and before the fixture is copied

### Setup flow (`fixture-setup.ts`)

`setupFixture(name)` looks up the manifest entry, then:

1. Copy fixture to a temp directory
2. Git init and commit (so the CLI profile key is stable)
3. `clerk link --app $CLERK_CLI_TEST_APP_ID` with an isolated `CLERK_CONFIG_DIR`
4. `clerk init --yes --no-skills` (skills install is skipped so skill template files don't break framework typecheck)
5. Parse `.env` / `.env.local` for publishable and secret keys (key names come from a small dependency table in `fixture-setup.ts`, not the CLI's own detection)
6. `npm ci --ignore-scripts --legacy-peer-deps` (installs from the fixture's checked-in `package-lock.json`)

### Build + typecheck test (`runFixtureTests`)

Runs the framework build command, then `tsc --noEmit`. If the fixture has a `typecheck` script in its `package.json`, that's used instead of bare `tsc` (handles React Router's `react-router typegen`).

### Browser auth test (`runBrowserTests`)

1. Creates a disposable test user via `clerk api /users -X POST` (uses `+clerk_test` email suffix for OTP bypass)
2. Starts the framework's dev server on a dynamic port
3. Launches a Playwright chromium browser
4. Uses `@clerk/testing/playwright` to set up testing tokens and run `clerk.signIn()`
5. Verifies Clerk loaded successfully after sign-in
6. Cleans up: closes browser, kills dev server, deletes test user

On failure: takes a screenshot to `/tmp/clerk-e2e-<name>-failure.png` and logs dev server stdout/stderr.

### Playwright patch

`playwright-core` is patched via `patchedDependencies` in `package.json` to work around a `route.fetch()` incompatibility under Bun. The patch file lives at `patches/playwright-core@1.63.0.patch`.

### Additional dependency

Playwright chromium must be installed: `bunx playwright install chromium`

In CI, use `bunx playwright install chromium --with-deps` to include system-level browser dependencies.

## Concurrency

Fixture files run in parallel (vitest's worker count defaults to the CPU count). Each fixture uses an isolated temp directory and `CLERK_CONFIG_DIR`, so there is no shared mutable state. Do not use `test.concurrent` within individual fixture files.

Within each test file, `createFixtureHarness()` runs `setupFixture()` once in `beforeAll` and shares the result with both the build test and browser test. This avoids duplicating the expensive setup.

## Adding a new fixture

1. Add an entry to `test/e2e/fixtures.manifest.ts` keyed by `<name>` (this drives both scaffolding and the tests)
2. Scaffold the framework via `bun run e2e:refresh-fixtures -- --only <name>` (generates `test/e2e/fixtures/<name>/`, including its `package-lock.json`)
3. Add a `<name>.test.ts` that calls `createFixtureHarness("<name>")` and passes the harness to `runFixtureTests()` and `runBrowserTests()`
4. Add a `README.md` in the fixture directory describing the project

Helper functions are in `test/e2e/lib/`:

- `fixture-setup.ts` - `setupFixture`
- `fixture-test.ts` - `createFixtureHarness`, `runFixtureTests`, `runFileExistsTest`, `runBrowserTests`
- `dev-server.ts` - `startDevServer` (allocates a port internally and retries on collision), `killDevServer`, `buildDevCommand`
- `test-user.ts` - `createTestUser`, `deleteTestUser`
- `logger.ts` - `log`, `debug` (shared logging; set `CLERK_E2E_DEBUG=1` for verbose output)
- `types.ts` - `FixtureConfig`

## CI

E2E tests run in the `test-e2e` job in `.github/workflows/ci.yml`. Key details:

- Only runs for PRs from the same repository (skipped for external forks)
- Runs on `blacksmith-8vcpu-ubuntu-2404` with a 30-minute timeout
- Requires Node.js 24 (for Playwright) alongside Bun
- Secrets `CLERK_CLI_TEST_APP_ID`, `CLERK_PLATFORM_API_KEY` are injected from GitHub Actions secrets
- Targets the production Clerk API (no `CLERK_PLATFORM_API_URL` / `CLERK_BACKEND_API_URL` overrides are set, so the defaults in `packages/cli-core/src/startup/environment.ts` apply). The local `bun run test:e2e:op` flow likewise resolves secrets from the `Clerk CLI - E2E Production Secrets` 1Password item. Test users are created with the `+clerk_test` email suffix and torn down at the end of each fixture run.
