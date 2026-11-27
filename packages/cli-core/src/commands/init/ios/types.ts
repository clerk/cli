import { Effect } from "effect";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { InitStepError, IOSSetupError } from "../../../lib/errors.ts";

export type IOSNativePlatform = "ios" | "macos";

/** A setup condition the user can act on, as opposed to a bug in the CLI. */
export function setupError(message: string, stale = false): IOSSetupError {
  return new IOSSetupError({
    message,
    code: stale ? ERROR_CODE.IOS_SETUP_STALE : ERROR_CODE.IOS_SETUP_BLOCKED,
  });
}

const thrown = (cause: unknown) =>
  cause instanceof IOSSetupError ? cause : new InitStepError({ cause });

/**
 * A pure project or settings parser that throws on input it can't handle. A
 * setup condition it throws stays tagged; anything else reaches the CLI
 * exactly as it was thrown.
 */
export const parse = <A>(run: () => A) => Effect.try({ try: run, catch: thrown });
