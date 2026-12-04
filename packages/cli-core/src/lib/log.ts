/**
 * Effect wrapper over the CLI logger in `log.ts`.
 *
 * Delegates rather than using Effect's built-in Logger so the `--verbose`
 * gate, the stdout/stderr split, gutter prefixing, and `useCaptureLog()` test
 * capture keep working.
 */

import { Context, Effect, Layer } from "effect";
import { log } from "../startup/log.ts";

/**
 * CLI log output. `data` goes to stdout; everything else to stderr.
 */
export class Log extends Context.Service<
  Log,
  {
    debug(message: string): Effect.Effect<void>;
    info(message: string): Effect.Effect<void>;
    success(message: string): Effect.Effect<void>;
    warn(message: string): Effect.Effect<void>;
    /**
     * An error on stderr, red and prefixed with `error:`.
     */
    error(message: string): Effect.Effect<void>;
    data(message: string): Effect.Effect<void>;
    /**
     * A line on stderr as given: no color, no gutter prefix, no level gate.
     */
    raw(message: string): Effect.Effect<void>;
    /**
     * Pre-formatted text on stderr, written as is: no prefix, no throttle, and
     * no added newline.
     */
    ui(message: string): Effect.Effect<void>;
    /**
     * A blank line, gutter-prefixed inside an intro/outro frame.
     */
    readonly blank: Effect.Effect<void>;
  }
>()("clerk-cli/lib/Log") {
  static readonly layer: Layer.Layer<Log> = Layer.succeed(
    Log,
    Log.of({
      debug: (message) => Effect.sync(() => log.debug(message)),
      info: (message) => Effect.sync(() => log.info(message)),
      success: (message) => Effect.sync(() => log.success(message)),
      warn: (message) => Effect.sync(() => log.warn(message)),
      error: (message) => Effect.sync(() => log.error(message)),
      data: (message) => Effect.sync(() => log.data(message)),
      raw: (message) => Effect.sync(() => log.raw(message)),
      ui: (message) => Effect.sync(() => log.ui(message)),
      blank: Effect.sync(() => log.blank()),
    }),
  );
}
