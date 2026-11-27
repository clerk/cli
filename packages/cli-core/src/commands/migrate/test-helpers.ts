/**
 * Runs migrate programs over the real service graph with a fake platform,
 * moving the fake platform's `TestClock` until the program settles, so rate
 * pacing and 429 backoffs pass without waiting in real time.
 */

import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Cause, Effect, Exit, Fiber, FileSystem, type Layer } from "effect";
import { TestClock } from "effect/testing";
import { toFailure } from "../../lib/errors.ts";
import { CommandFailure } from "../../startup/failure.ts";
import type { MainServices, PlatformServices } from "../../lib/runtime.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { loadUsersFromFile } from "./lib/transform.ts";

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

/**
 * Run `program` against `makeMainLayer(platform)`, advancing the clock a step
 * at a time (yielding between steps, so requests the fake platform answers
 * from promises resolve) until it exits.
 */
export async function driveEffect<A, E>(
  program: Effect.Effect<A, E, MainServices>,
  platform: Layer.Layer<PlatformServices>,
  { mode = "human", stepMs = 10, maxMs = 600_000, during }: DriveOptions = {},
) {
  return runCommandEffect(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(program);
      if (during) yield* Effect.forkChild(during(fiber));
      for (let elapsed = 0; elapsed < maxMs && !fiber.pollUnsafe(); elapsed += stepMs) {
        yield* Effect.yieldNow;
        yield* TestClock.adjust(stepMs);
      }
      return yield* Fiber.join(fiber);
    }),
    platform,
    mode,
  );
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
