/**
 * Runs an Effect command program over the real service graph for command
 * tests, with the platform replaced by fakes.
 */

import { Effect, type Layer } from "effect";
import { makeMainLayer, type MainServices, type PlatformServices } from "../../lib/runtime.ts";
import { setMode } from "../../startup/mode.ts";

/**
 * Run `program` in `mode` against `makeMainLayer(platform)`, typically a
 * `fakePlatform().layer`. Pair with `_resetMode()` in `afterEach`.
 */
export function runCommandEffect<A, E>(
  program: Effect.Effect<A, E, MainServices>,
  platform: Layer.Layer<PlatformServices>,
  mode: "human" | "agent",
) {
  // `Mode.layer` and the legacy intro/outro helpers Output delegates to both
  // read the global mode.
  setMode(mode);
  return Effect.runPromiseExit(program.pipe(Effect.provide(makeMainLayer(platform))));
}
