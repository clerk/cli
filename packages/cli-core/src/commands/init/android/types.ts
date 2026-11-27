import { Effect } from "effect";
import { ERROR_CODE } from "../../../startup/errors.ts";
import {
  AndroidSetupError,
  AndroidUnsupportedLayoutError,
  InitStepError,
} from "../../../lib/errors.ts";

export type AndroidSdk = "core" | "ui";

export const ANDROID_QUICKSTART = "https://clerk.com/docs/android/getting-started/quickstart";
export const NATIVE_APPLICATIONS_DASHBOARD = "https://dashboard.clerk.com/~/native-applications";

/** A setup condition the user can act on, as opposed to a bug in the CLI. */
export function setupError(message: string, stale = false): AndroidSetupError {
  return new AndroidSetupError({
    message,
    code: stale ? ERROR_CODE.ANDROID_SETUP_STALE : ERROR_CODE.ANDROID_SETUP_BLOCKED,
  });
}

/**
 * A project layout this setup doesn't edit: says why, and where the manual steps are. `clerk
 * init` falls back to the manual path on it (the key in the env file plus the quickstart steps).
 */
export function unsupported(reason: string): AndroidUnsupportedLayoutError {
  return new AndroidUnsupportedLayoutError({
    message: `${reason} No Android project files were changed. See ${ANDROID_QUICKSTART} for manual setup.`,
    reason,
  });
}

const thrown = (cause: unknown) =>
  cause instanceof AndroidSetupError || cause instanceof AndroidUnsupportedLayoutError
    ? cause
    : new InitStepError({ cause });

/**
 * A pure project or build-script parser that throws on input it can't handle. A setup condition
 * or unsupported layout it throws stays tagged; anything else reaches the CLI exactly as it was
 * thrown.
 */
export const parse = <A>(run: () => A) => Effect.try({ try: run, catch: thrown });
