---
description: Unit test conventions using bun:test
paths:
  - "**/*.test.ts"
  - "**/*.test.tsx"
  - "test/e2e/lib/**"
alwaysApply: false
---

Use `bun:test` for all unit and integration tests.

```ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

Run the unit and integration test suite with:

```sh
bun run test
```

This runs `bun test` with `--parallel`, which executes each test file in its own worker process, isolating module state between files. E2E fixtures are excluded and require separate setup (see `rules/e2e.md`).

When running multiple test files directly with `bun test`, always pass `--isolate` or `--parallel`. `--parallel` implies `--isolate`. Without isolation, Bun can share module mocks across files and produce order-dependent failures. These flags require Bun >= 1.3.13 — older versions silently ignore them — so `bun run test` and `bun run test:e2e` first run `scripts/check-bun-version.ts`, which fails fast when the installed Bun is older than the `engines.bun` floor in package.json.

Prefer `spyOn()` for mocking, and always restore spies in `afterAll` with `mockRestore()`.

Never use `for` or `forEach` loops inside a single test to verify multiple inputs or cases — use `test.each` (or `it.each` / `describe.each`) so each case is its own reported test case with its own name, setup/teardown, and pinpointed failure output.

```ts
// ❌ Don't
test("normalizes inputs", () => {
  for (const [input, expected] of cases) {
    expect(normalize(input)).toBe(expected);
  }
});

// ✅ Do
test.each(cases)("normalizes %s -> %s", (input, expected) => {
  expect(normalize(input)).toBe(expected);
});
```

Bun's `test.each` rejects `readonly`/`as const` arrays via its literal-inferring overload. Spread to a mutable copy so the literal union is preserved in the callback type:

```ts
const MODES = ["human", "agent"] as const;
test.each([...MODES])("mode %s", (mode) => {
  /* mode: "human" | "agent" */
});
```

Exceptions where a loop in the test body is fine:

- The iteration itself is the behavior under test (asserting an event fires N times, accumulating state across steps).
- The data being iterated is collected at runtime inside the test and cannot be expressed as a static array at module-load time (e.g. `http.requests` after the action runs, files map captured from a callback).

Telemetry must never be sent from a test. Set `CLERK_TELEMETRY_DISABLED` on every subprocess that runs the CLI:

```ts
Bun.$`bun ${CLI_PATH} link --app ${appId}`.env({
  CLERK_CONFIG_DIR: configDir,
  CLERK_TELEMETRY_DISABLED: "1",
});
```

`Bun.$.env()` replaces the environment rather than extending it, so a call site that builds its own object drops any ambient opt-out — including the workflow-level one in `.github/workflows/ci.yml`. Spreading `...process.env` inherits it instead, but only do that where the test tolerates ambient credentials: fixture setup does not, since an inherited `CLERK_SECRET_KEY` would satisfy a run whose whole purpose is resolving its own (see `rules/e2e.md`).

A source checkout sends nothing today because the dev-build guard in `telemetryEnabled()` short-circuits it, but that is a property of how the CLI was built, not of the test — a test that runs a compiled binary gets no such protection. Tests that exercise telemetry directly must delete `CLERK_TELEMETRY_DISABLED`, `DO_NOT_TRACK`, and `CLERK_TELEMETRY_URL` from `process.env` in both `beforeEach` and `afterEach` — clearing before, not only after, is what stops a pre-set shell variable from deciding the first test's outcome. `CLERK_TELEMETRY_URL` is the one to not forget: it lifts the dev-build guard, so an ambient value turns telemetry on rather than off. `packages/cli-core/src/startup/telemetry.test.ts` has the shape.

`mock.module()` is acceptable only when registered at file top, before any consumer of the mocked module is loaded (`packages/cli-core/src/startup/spinner.test.ts` follows this pattern). Command and integration tests don't mock modules at all: they fake the platform (`fakePlatform`, or the integration harness's `integrationPlatform`) instead. In Bun 1.x, `mock.module()` registrations are process-lifetime and will pollute the module registry for any later test file that imports the same module via a non-mocked path, so do not call `mock.module()` from inside `beforeEach`/`describe`/`test`, and do not introduce it in test files that will run alongside files importing the real module.

`src/test/preload.ts` isolates every unit test file from the host before any test code runs (registered in both the root and `packages/cli-core` `bunfig.toml`, since Bun only reads the one in the working directory; E2E uses `test/e2e/bunfig.toml` and skips it). Bun runs a preload once per test file, so each file gets:

- Its own temp dir as `TMPDIR`, removed in a preload-level `afterAll`. Concurrent files and concurrent `bun run test` processes never share an `os.tmpdir()` path.
- `GIT_CEILING_DIRECTORIES` set to that dir's parent, and the repo-selecting `GIT_*` vars (`REPOSITORY_GIT_VARIABLES` in `startup/git-env.ts`) deleted, so git never finds a checkout that encloses `TMPDIR`. Tests that `git init` inside the temp dir still work.
- `CLERK_CONFIG_DIR` pointing at a subdir of it, so nothing reaches the developer's real config or data dirs.
- Every other `CLERK_*` var deleted, including `CLERK_MIGRATE_DIR` (migrate runs go to the project-relative default, which the git ceiling keeps inside the temp dir), except `CLERK_TELEMETRY_DISABLED`, plus `NO_COLOR` and `FORCE_COLOR`. A test that needs one sets it.

`Bun.spawn`/`spawnSync` without an `env` option pass on the env the test process started with, not these changes. Pass `env: process.env` (or use `Bun.$`) when a spawned process must see them.

Native Apple setup reads and writes Xcode projects only through the `SafeFiles` platform service in `src/lib/safe-files.ts` (no-follow reads, inode identity, symbolic-link checks, exclusive creates, hard links, folder listings). Its live layer is pinned against real temporary directories in `safe-files.test.ts`, the one place those semantics touch the disk in tests. Everywhere else, `fakePlatform` serves an in-memory `SafeFiles` over the same `files` map: `symlinks` marks paths as symbolic links, `safeFilesFailure` fails a call with an `errno` code, and `onSafeFilesCall` can `replace`, `symlink`, or `chmod` a file mid-run (`src/commands/init/ios/files.test.ts` has the shape). Native init and doctor program tests build their project with `nativeProject()` from `src/commands/init/ios/native-project-test-helpers.ts`, which keeps files, their identities, and a fake Git repository across a preview and its apply; pass it as `project` to `runNative` / `runNativeExit`, or wrap it in `nativeInitWorld()` for whole `clerk init` runs. The fixture builders (`createIOSFixture`, `useStarterSources`, `convertFixtureToXCProj`) write through a `FixtureFiles`, the real disk by default, so the macOS probes in `scripts/apple-setup` reuse them with `runOnHost`.

The `clerk mcp` programs read client configs and run client CLIs through the platform, so their tests use `mcpPlatform()` from `src/test/lib/mcp-platform.ts`: configs live in the in-memory filesystem under the real home directory (nothing touches disk), client CLIs are scripted binaries on a fake `PATH`, and the program sees only the env vars the test passes. Env vars that relocate a client's config (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`, `HERMES_HOME`, and base dirs like `XDG_CONFIG_HOME`/`APPDATA`) would still point a test that inherits `process.env` over a real filesystem (the integration harness) at the developer's real configs, so `src/test/preload.ts` clears the list in `packages/cli-core/src/test/lib/mcp-client-env.ts` before any test file loads (and `test/e2e/preload.ts` does the same for E2E). When a client gains another config-relocating env var, add it to that list.

`clerk init`'s framework scaffolders are tested on an in-memory project. A scaffolder (`FrameworkScaffold` in `src/commands/init/frameworks/types.ts`) reads through the platform FileSystem, using the helpers in `frameworks/helpers.ts`, so its plan tests run it with `planInProject` / `runInProject` from `src/test/lib/scaffold-platform.ts` over files keyed relative to `PROJECT`. Whole `init` runs use `makeInitWorld()` with `runInit` from `src/test/lib/init-platform.ts`, which keeps the project, the CLI config, and `PATH` in the fake platform's in-memory files; a scripted `spawn` gets those files too, so a project generator can create the project it was asked for. No `init` test creates a real project directory: an unreadable file is `unreadable`, and a symbolic link the FileSystem follows is one of `fakePlatform`'s `links` (path to target). `src/commands/init/frameworks/react.test.ts` has both shapes.
