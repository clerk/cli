import type { AndroidSetupError, IOSSetupError } from "../../../lib/errors.ts";

/** The tagged error a native engine fails with for a setup condition the user can act on. */
export type NativeSetupError = IOSSetupError | AndroidSetupError;

/**
 * Builds the error a native engine raises for a setup condition the user can act on, as opposed
 * to a bug in the CLI. Each engine binds its own error codes (`ios_setup_blocked`,
 * `android_setup_blocked`, and their `_stale` variants), so shared code takes the factory.
 */
export type SetupErrorFactory<E extends NativeSetupError = NativeSetupError> = (
  message: string,
  stale?: boolean,
) => E;
