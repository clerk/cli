---
description: Unit test conventions using vitest and @effect/vitest
paths:
  - "**/*.test.ts"
  - "**/*.test.tsx"
  - "test/e2e/lib/**"
alwaysApply: false
---

Unit and integration tests run on [vitest](https://vitest.dev) under the Bun runtime (`bun --bun vitest`, so `Bun.*` APIs work), with [`@effect/vitest`](https://github.com/Effect-TS/effect/tree/main/packages/vitest) for anything that runs an Effect. Import `describe`, `expect` and `it` from `@effect/vitest` in Effect tests and from `vitest` in plain ones; never from `bun:test`.

```ts
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { fakePlatform } from "../../test/lib/platform.ts";

describe("whoami", () => {
  it.effect("prints the signed-in user", () =>
    Effect.gen(function* () {
      const out = yield* captureLog;
      const exit = yield* runCommand(
        whoamiProgram(),
        fakePlatform({ env: { CLERK_CONFIG_DIR: "/cfg" } }).layer,
      );
      expect(exit._tag).toBe("Success");
      expect(out.out).toContain("user@example.com");
    }),
  );
});
```

Run the unit and integration suite with:

```sh
bun run test                                   # the `unit` project in vitest.config.mts
bun --bun vitest run --project unit <paths>    # a subset
```

`vitest.config.mts` at the repo root defines two projects, `unit` (`packages/*/src`, `scripts`, and the root `install.test.ts` for `install.sh`) and `e2e` (`test/e2e`, see `rules/e2e.md`). Each test file runs in its own forked worker (`pool: "forks"`, `isolate: true`), so module state, env vars and globals never leak between files. Always pass `--bun`: without it vitest runs on Node, where `Bun.*`, `bun:sqlite` and `import.meta.dir` are missing. Use `import.meta.dirname`/`import.meta.filename` in code tests load, since vite's module runner provides those but not Bun's `import.meta.dir`/`path`. `bun run test` first runs `scripts/check-bun-version.ts`, which fails fast when Bun is older than the `engines.bun` floor.

## Test isolation

`src/test/setup.ts` runs in every unit test file's worker before the file loads. It gives the file its own temp dir as `TMPDIR` (removed afterwards), sets `GIT_CEILING_DIRECTORIES` to that dir's parent, points `CLERK_CONFIG_DIR`, `CLERK_CACHE_DIR` and the XDG data, cache and state homes into it, and clears every other `CLERK_*` var (except `CLERK_TELEMETRY_DISABLED` and the re-record switches `CLERK_RECORD_FAILURE_REPORT` and `CLERK_RECORD_CLERK_ERRORS`), `NO_COLOR`, `FORCE_COLOR`, the repository-selecting `GIT_*` vars and the MCP client config vars. `CLERK_MIGRATE_DIR` stays unset so migrate resolves its project-relative default inside the temp dir. Product modules load only after that, through a dynamic import, because `startup/constants.ts` reads `CLERK_CONFIG_DIR` at module scope.

`Bun.spawn`/`spawnSync` without an `env` option pass on the env the worker started with, not the sandboxed one: a test that spawns a process passes `env: process.env` (or a copy). Effect's process spawner, which runs `git`, does the same, so `vitest.config.mts` also sets the git ceiling before the workers fork.

## Effect tests

Command and service tests are `it.effect` programs. `it.effect` provides `TestClock` (time starts at 0 and advances only with `TestClock.adjust`) and a `Scope`; use `it.live` only where the code needs the real clock or real processes (real `git`, a real server). Don't call `Effect.runPromise` or `runPromiseExit` inside a test. `Effect.runSync` and `runSyncExit` are fine for one thing: calling a pure, synchronous parser or validator that does no I/O, reads no clock and needs no service beyond `Log.layer` (`parseHeaderFlag` in `commands/webhooks/forward.test.ts`).

The CLI's process-wide state lives in the Effect-free startup modules, which can't take a Layer. `src/test/lib/effect.ts` wraps each piece as a scoped fixture that the test yields and that restores itself when the test ends, replacing `beforeEach`/`afterEach` reset pairs:

| Fixture                         | What it holds                                                      |
| ------------------------------- | ------------------------------------------------------------------ |
| `captureLog`                    | The `log` capture buffer (`out` for stdout, `err` for stderr)      |
| `captureUi`                     | The frame UI output (spinner, intro, outro)                        |
| `captureLogOnly`                | `captureLog`, with `captureUi` only keeping UI off the terminal    |
| `captureLogAndUi`               | Both, as `{ captured, uiCapture }`                                 |
| `captureDebugLog`               | `captureLog` at the `"debug"` log level                            |
| `forceMode(mode)`               | The human/agent mode                                               |
| `withLogLevel(level)`           | The log level (`"debug"` for `--verbose` output)                   |
| `runCommand(program, platform)` | Runs a command program over `testMainLayer` and returns its `Exit` |
| `testMainLayer(platform, mode)` | Every service a command program needs, over a fake platform        |
| `captureTelemetry(command)`     | The telemetry event the command's run posts                        |
| `preserveExitCode`              | `process.exitCode`, which a soft exit sets                         |

Fake the outside world through the platform layer, never by patching globals: `fakePlatform({ env, files, … }).layer`, `mcpPlatform()`, `apiPlatform()`, the integration harness's `integrationPlatform`. The config dir is `CLERK_CONFIG_DIR` in the fake platform's `env`. When a function under test reads a process global (an env var, `fetch`, `console`, the clock), add an optional parameter that defaults to the global and pass a value in the test, with a test that pins the default.

The exception is a process property no Layer reaches (`stdin`/`stdout`/`stderr` `isTTY` and `write`, `process.platform`, the cwd, `process.exit`/`kill`, `process.exitCode`). Set it with `vi.spyOn(process, …)` or a patch that something puts back (a scoped `acquireRelease` fixture such as `preserveExitCode`, or `onTestFinished`). A file whose tests all need the same value may set it in `beforeEach` instead, since each file has its own worker.

## Mocks and stubs

What's left for code no Layer reaches, in order of preference:

- `vi.stubEnv` and `vi.stubGlobal` for startup code that reads `process.env` or the global `fetch` directly. Vitest undoes both after each test (`unstubEnvs`/`unstubGlobals` in the config), so there is no restore to write.
- A hoisted, file-scoped `vi.mock(mod, async (importOriginal) => ({ ...(await importOriginal()), fn: vi.fn(…) }))` for a module dependency of Effect-free startup code (the `./config.ts` mock in `startup/telemetry.test.ts`). `vi.spyOn` can't patch an ESM namespace export; read the mock back with `vi.mocked(fn)`.

Bun's `mock.module`, `spyOn`, `mock()` and `setSystemTime` don't exist here, nor do the Bun-only matchers `toStartWith`, `toEndWith` and `toBeString` (use `toMatch(/^…/)` or `startsWith(…)`). `expect(…).toThrow(new SomeError(…))` compares differently from Bun; pass the message string.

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

`it.effect.each(cases)(name, (c) => Effect.gen(…))` is the Effect form. Vitest's name placeholders are `%s`, `%d`, `%j`, `%o` and `$property`; Bun's `%p` prints literally.

Exceptions where a loop in the test body is fine:

- The iteration itself is the behavior under test (asserting an event fires N times, accumulating state across steps).
- The data being iterated is collected at runtime inside the test and cannot be expressed as a static array at module-load time (e.g. `http.requests` after the action runs, files map captured from a callback).

Telemetry must never be sent from a test. Set `CLERK_TELEMETRY_DISABLED` on every subprocess that runs the CLI:

```ts
clerk`link --app ${appId}`.env({
  CLERK_CONFIG_DIR: configDir,
  CLERK_TELEMETRY_DISABLED: "1",
});
```

`Bun.$.env()` replaces the environment rather than extending it, so a call site that builds its own object drops any ambient opt-out — including the workflow-level one in `.github/workflows/ci.yml`. Spreading `...process.env` inherits it instead, but only do that where the test tolerates ambient credentials: fixture setup does not, since an inherited `CLERK_SECRET_KEY` would satisfy a run whose whole purpose is resolving its own (see `rules/e2e.md`).

A source checkout sends nothing today because the dev-build guard in `telemetryEnabled()` short-circuits it, but that is a property of how the CLI was built, not of the test — a test that runs a compiled binary gets no such protection. Tests that exercise telemetry directly must clear `CLERK_TELEMETRY_DISABLED`, `DO_NOT_TRACK`, and `CLERK_TELEMETRY_URL` with `vi.stubEnv(name, undefined)` before each test — clearing before is what stops a pre-set shell variable from deciding the first test's outcome, and vitest restores them after. `CLERK_TELEMETRY_URL` is the one to not forget: it lifts the dev-build guard, so an ambient value turns telemetry on rather than off. `packages/cli-core/src/startup/telemetry.test.ts` has the shape.

Native Apple setup reads and writes Xcode projects only through the `SafeFiles` platform service in `src/lib/safe-files.ts` (no-follow reads, inode identity, symbolic-link checks, exclusive creates, hard links, folder listings). Its live layer is pinned against real temporary directories in `safe-files.test.ts`, the one place those semantics touch the disk in tests. Everywhere else, `fakePlatform` serves an in-memory `SafeFiles` over the same `files` map: `symlinks` marks paths as symbolic links, `safeFilesFailure` fails a call with an `errno` code, and `onSafeFilesCall` can `replace`, `symlink`, or `chmod` a file mid-run (`src/commands/init/ios/files.test.ts` has the shape). Native init and doctor program tests build their project with `nativeProject()` from `src/commands/init/ios/native-project-test-helpers.ts`, which keeps files, their identities, and a fake Git repository across a preview and its apply; pass it as `project` to `runNative` / `runNativeExit`, or wrap it in `nativeInitWorld()` for whole `clerk init` runs. The fixture builders (`createIOSFixture`, `useStarterSources`, `convertFixtureToXCProj`) write through a `FixtureFiles`, the real disk by default, so the macOS probes in `scripts/apple-setup` reuse them with `runOnHost`.

The `clerk mcp` programs read client configs and run client CLIs through the platform, so their tests use `mcpPlatform()` from `src/test/lib/mcp-platform.ts`: configs live in the in-memory filesystem under the real home directory (nothing touches disk), client CLIs are scripted binaries on a fake `PATH`, and the program sees only the env vars the test passes. Env vars that relocate a client's config (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`, `HERMES_HOME`, and base dirs like `XDG_CONFIG_HOME`/`APPDATA`) would still point a test that inherits `process.env` over a real filesystem (the integration harness) at the developer's real configs, so `src/test/setup.ts` clears the list in `packages/cli-core/src/test/lib/mcp-client-env.ts` before any test file loads. When a client gains another config-relocating env var, add it to that list.

`clerk init`'s framework scaffolders are tested on an in-memory project. A scaffolder (`FrameworkScaffold` in `src/commands/init/frameworks/types.ts`) reads through the platform FileSystem, using the helpers in `frameworks/helpers.ts`, so its plan tests run it with `planInProject` / `runInProject` from `src/test/lib/scaffold-platform.ts` over files keyed relative to `PROJECT`. Whole `init` runs use `makeInitWorld()` with `runInit` from `src/test/lib/init-platform.ts`, which keeps the project, the CLI config, and `PATH` in the fake platform's in-memory files; a scripted `spawn` gets those files too, so a project generator can create the project it was asked for. No `init` test creates a real project directory: an unreadable file is `unreadable`, and a symbolic link the FileSystem follows is one of `fakePlatform`'s `links` (path to target). `src/commands/init/frameworks/react.test.ts` has both shapes.
