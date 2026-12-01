/**
 * Runs migrate programs over the real service graph with a fake platform,
 * moving the fake platform's `TestClock` until the program settles, so rate
 * pacing and 429 backoffs pass without waiting in real time.
 */

import fs from "node:fs";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Exit, Fiber, FileSystem, Layer, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { toFailure } from "../../lib/errors.ts";
import type { MainServices, PlatformServices } from "../../lib/runtime.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import type { SoftExitOutcome, TelemetryStage } from "../../startup/telemetry.ts";
import { captureTelemetry, runCommand } from "../../test/lib/effect.ts";
import { failureOf } from "../../test/lib/platform.ts";
import { setAssumeYes } from "./lib/assume-yes.ts";
import { terminal } from "./lib/terminal.ts";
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

/** The real disk, as the platform `FileSystem`, for tests that work in a temp dir. */
export const realFileSystem = (): FileSystem.FileSystem =>
  Effect.runSync(
    Effect.gen(function* () {
      return yield* FileSystem.FileSystem;
    }).pipe(Effect.provide(BunFileSystem.layer)),
  );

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
 * Runs `run` inside the telemetry context `captureTelemetry` opens for
 * `command`, and returns the payload sent. A failed exit is classified as the
 * global handler's failure; with `softExit`, a run that succeeded with an exit
 * code sets it, as the command's adapter does.
 */
export const telemetryOf = <A, E, R>(
  command: string,
  run: Effect.Effect<Exit.Exit<A, E>, never, R>,
  { softExit = false }: { readonly softExit?: boolean } = {},
) =>
  Effect.gen(function* () {
    const telemetry = yield* captureTelemetry(command);
    const exit = yield* run;
    const failure = failureOf(exit);
    const code = Exit.isSuccess(exit)
      ? (exit.value as { exitCode?: number } | undefined)?.exitCode
      : undefined;
    if (softExit && code) process.exitCode = code;
    return yield* telemetry.payload({
      failure: failure === undefined ? undefined : toFailure(failure),
    });
  });

/** Records `-y` as `value` until the scope closes, as the `migrate` group's hook does. */
export const assumeYes = (value = true): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => setAssumeYes(value)),
    () => Effect.sync(() => setAssumeYes(false)),
  );

/**
 * Runs `effect` inside the telemetry context `captureTelemetry` opens for
 * `command`, and returns that payload with `effect`'s value. The context is
 * opened before `effect` starts and finalized after it ends, as `runProgram`
 * does around a command.
 */
export const underTelemetry = <A, E, R>(command: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const telemetry = yield* captureTelemetry(command);
    const value = yield* effect;
    const payload = yield* telemetry.payload();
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
