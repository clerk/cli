/**
 * Runs migrate programs over the real service graph with a fake platform,
 * moving the fake platform's `TestClock` until the program settles, so rate
 * pacing and 429 backoffs pass without waiting in real time.
 */

import fs from "node:fs";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Cause, Effect, Exit, Fiber, FileSystem, Layer, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { toFailure } from "../../lib/errors.ts";
import type { MainServices, PlatformServices } from "../../lib/runtime.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { CommandFailure } from "../../startup/failure.ts";
import type { SoftExitOutcome, TelemetryStage } from "../../startup/telemetry.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { runCommand } from "../../test/lib/effect.ts";
import { failureOf, fakePlatform } from "../../test/lib/platform.ts";
import { captureTelemetryPayload } from "../../test/lib/stubs.ts";
import { setAssumeYes } from "./lib/assume-yes.ts";
import { terminal } from "./lib/terminal.ts";
import { loadUsersFromFile } from "./lib/transform.ts";
import { __resetCustomSourcesForTesting } from "./sources/registry.ts";

export interface DriveOptions {
  readonly mode?: "human" | "agent";
  /** How far the clock moves per step. */
  readonly stepMs?: number;
  /** The clock time after which the program is left to finish on its own. */
  readonly maxMs?: number;
  /** Runs alongside the program once it has started, e.g. to interrupt it. */
  readonly during?: (
    fiber: Fiber.Fiber<unknown, unknown>,
  ) => Effect.Effect<void, never, MainServices>;
}

/** Steps the platform's `TestClock` until `program` exits, then joins it. */
const stepClock = <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  { stepMs = 10, maxMs = 600_000, during }: DriveOptions,
) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(program);
    if (during) yield* Effect.forkChild(during(fiber));
    for (let elapsed = 0; elapsed < maxMs && !fiber.pollUnsafe(); elapsed += stepMs) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust(stepMs);
    }
    return yield* Fiber.join(fiber);
  });

/**
 * Runs `program` over the full service graph on `platform`, advancing the fake
 * platform's clock a step at a time (yielding between steps, so requests the
 * fake platform answers from promises resolve) until it exits. Returns the
 * `Exit`; `yield*` it inside `it.effect`.
 */
export const drive = <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  platform: Layer.Layer<PlatformServices>,
  options: DriveOptions = {},
) => runCommand(stepClock(program, options), platform, options.mode);

/**
 * Promise form of {@link drive}, for tests not yet on `@effect/vitest`.
 * Run `program` against `makeMainLayer(platform)`, advancing the clock a step
 * at a time (yielding between steps, so requests the fake platform answers
 * from promises resolve) until it exits.
 */
export async function driveEffect<A, E>(
  program: Effect.Effect<A, E, MainServices>,
  platform: Layer.Layer<PlatformServices>,
  { mode = "human", ...options }: DriveOptions = {},
) {
  return runCommandEffect(stepClock(program, options), platform, mode);
}

/**
 * Runs `f` with the OS temp directory pointed at `dir`.
 *
 * An import's lock lives in `os.tmpdir()`, keyed by the file and the instance.
 * On the real disk, another process running the same test (a second checkout's
 * suite, run at the same time) holds the very same lock, and the import is
 * refused as "Another process is importing this file". A temp dir of the
 * test's own keeps its locks to itself.
 */
export async function inTmpdir<T>(dir: string, f: () => Promise<T>): Promise<T> {
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    return await f();
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
}

/** The real disk, as the platform `FileSystem`, for tests that work in a temp dir. */
export const realFileSystem = (): FileSystem.FileSystem =>
  Effect.runSync(
    Effect.gen(function* () {
      return yield* FileSystem.FileSystem;
    }).pipe(Effect.provide(BunFileSystem.layer)),
  );

/**
 * Loads `file` (relative to the process's cwd) from the real disk, failing
 * with what the global handler would print.
 */
export async function loadFromDisk(
  file: string,
  key: string,
  options: Omit<Parameters<typeof loadUsersFromFile>[2], "cwd"> = {},
) {
  const exit = await driveEffect(
    loadUsersFromFile(file, key, { ...options, cwd: process.cwd() }),
    fakePlatform({ fileSystem: realFileSystem() }).layer,
  );
  if (Exit.isFailure(exit)) throw new CommandFailure(toFailure(Cause.squash(exit.cause)));
  return exit.value;
}

/** A new directory on the real disk (its real path), removed when the scope closes. */
export const tempDir = (prefix?: string): Effect.Effect<string, never, Scope.Scope> =>
  realFileSystem()
    .makeTempDirectoryScoped(prefix === undefined ? undefined : { prefix })
    .pipe(
      Effect.map((dir) => fs.realpathSync(dir)),
      Effect.orDie,
    );

/**
 * Takes the terminal away until the scope closes, as `CLERK_MODE=human` with
 * no TTY and no `/dev/tty` would.
 */
export const withoutTerminal: Effect.Effect<void, never, Scope.Scope> = Effect.acquireRelease(
  Effect.sync(() => {
    const real = terminal.available;
    terminal.available = () => false;
    return real;
  }),
  (real) =>
    Effect.sync(() => {
      terminal.available = real;
    }),
).pipe(Effect.asVoid);

/**
 * Forgets the sources `--source <path>` registered when the scope closes, so
 * one test's custom source is never another's.
 */
export const customSources: Effect.Effect<void, never, Scope.Scope> = Effect.addFinalizer(() =>
  Effect.sync(__resetCustomSourcesForTesting),
);

/**
 * Runs `run` inside the telemetry context `captureTelemetryPayload` opens for
 * `command`, and returns the payload sent. A failed exit reaches the context as
 * the global handler's `CommandFailure`; with `softExit`, a run that succeeded
 * with an exit code sets it, as the command's adapter does.
 */
export const telemetryOf = <A, E, R>(
  command: string,
  run: Effect.Effect<Exit.Exit<A, E>, never, R>,
  { softExit = false }: { readonly softExit?: boolean } = {},
) =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<Exit.Exit<A, E>>();
    const capture = captureTelemetryPayload(
      command,
      async () => {
        started.resolve();
        const exit = await finished.promise;
        const failure = failureOf(exit);
        if (failure) throw new CommandFailure(toFailure(failure));
        const code = Exit.isSuccess(exit)
          ? (exit.value as { exitCode?: number } | undefined)?.exitCode
          : undefined;
        if (softExit && code) process.exitCode = code;
      },
      { captureError: true },
    );
    // Surfaces a failure of the capture itself instead of waiting forever.
    yield* Effect.promise(async () =>
      Promise.race([started.promise, capture.then(() => undefined)]),
    );
    yield* run.pipe(
      Effect.onExit((outcome) =>
        Effect.sync(() =>
          Exit.isSuccess(outcome)
            ? finished.resolve(outcome.value)
            : finished.reject(new Error("the import did not finish")),
        ),
      ),
    );
    const { payload } = yield* Effect.promise(async () => capture);
    return payload;
  });

/** Records `-y` as `value` until the scope closes, as the `migrate` group's hook does. */
export const assumeYes = (value = true): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => setAssumeYes(value)),
    () => Effect.sync(() => setAssumeYes(false)),
  );

/**
 * Runs `effect` inside the telemetry context `captureTelemetryPayload` opens for
 * `command`, and returns that payload with `effect`'s value. The context is
 * opened before `effect` starts and finalized after it ends, as `runProgram`
 * does around a command.
 */
export const underTelemetry = <A, E, R>(command: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const capture = captureTelemetryPayload(command, async () => {
      started.resolve();
      await finished.promise;
    });
    // Surfaces a failure of the capture itself instead of waiting forever.
    yield* Effect.promise(async () => {
      await Promise.race([started.promise, capture]);
    });
    const value = yield* effect.pipe(Effect.ensuring(Effect.sync(() => finished.resolve())));
    const { payload } = yield* Effect.promise(async () => capture);
    return { payload, value };
  });

type Stage = TelemetryStage | null;
type SoftExit = [outcome: SoftExitOutcome, errorCode?: string];

/**
 * A `Telemetry` that records what a migrate program reports about its run, in
 * call order: the stages it reached, where the users came from, the app and
 * instance it acted on, and how a nonzero exit that did not fail is recorded.
 * Provide `layer` to the program; any other `Telemetry` call is a defect.
 */
export const recordingTelemetry = () => {
  const stages: Stage[] = [];
  const sources: string[] = [];
  const targets: { appId?: string; instanceId?: string }[] = [];
  const softExits: SoftExit[] = [];
  const layer = Layer.mock(Telemetry, {
    setStage: (stage: Stage) => Effect.sync(() => void stages.push(stage)),
    setMigrateSource: (source: string) => Effect.sync(() => void sources.push(source)),
    setTarget: (target: { appId?: string; instanceId?: string }) =>
      Effect.sync(() => void targets.push(target)),
    declareSoftExitOutcome: (...outcome: SoftExit) =>
      Effect.sync(() => void softExits.push(outcome)),
  });
  return { stages, sources, targets, softExits, layer };
};
