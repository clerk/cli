/**
 * What a failed run reports, as plain data the global handler renders.
 *
 * The handler in `cli-program.ts` and the error telemetry in `telemetry.ts`
 * load at startup, before any command, so they cannot import Effect or the
 * tagged errors in `lib/errors.ts`. `runCliEffect` translates a program's
 * tagged failure into a {@link Failure} and rejects with a
 * {@link CommandFailure} carrying it; code that throws before any program runs
 * throws the `CliError` and `UserAbortError` classes in `errors.ts`, which
 * {@link failureOfThrown} reads the same way.
 */

import { CliError, EXIT_CODE, parseApiBody, UserAbortError } from "./errors.ts";
import type { Example } from "./help.ts";

/**
 * A failure as the handler renders it:
 * - `abort`: the user cancelled; exits 0 with no output.
 * - `cli`: a known failure with a message, an `ERROR_CODE`, and an exit code.
 * - `api`: a Clerk API answered with an error status; rendered from its body.
 * - `unexpected`: anything else; agents get the `unexpected_error` code.
 */
export type Failure =
  | { readonly kind: "abort"; readonly message: string }
  | {
      readonly kind: "cli";
      readonly message: string;
      readonly code?: string;
      readonly exitCode: number;
      readonly docsUrl?: string;
      readonly examples?: readonly Example[];
    }
  | ApiFailure
  | { readonly kind: "unexpected"; readonly message: string };

/**
 * A Clerk API error response, with the first entry of its error body parsed.
 */
export interface ApiFailure {
  readonly kind: "api";
  readonly status: number;
  readonly body: string;
  /** Printed before the API's own message, in place of "Request failed". */
  readonly context?: string;
  /** The request URL, shown in verbose mode. */
  readonly url?: string;
  readonly code: string | null;
  readonly message: string;
  readonly longMessage: string | null;
  readonly meta: Record<string, unknown> | null;
  readonly clerkTraceId: string | null;
}

/**
 * The {@link ApiFailure} for an error response, parsing its body.
 */
export function apiFailure(
  status: number,
  body: string,
  options: { context?: string; url?: string } = {},
): ApiFailure {
  return {
    kind: "api",
    status,
    body,
    ...(options.context === undefined ? {} : { context: options.context }),
    ...(options.url === undefined ? {} : { url: options.url }),
    ...parseApiBody(status, body),
  };
}

/**
 * The user cancelled.
 */
export const ABORTED: Failure = { kind: "abort", message: "User aborted" };

/**
 * What `runCliEffect` rejects with when a program fails.
 */
export class CommandFailure extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message);
    this.name = "CommandFailure";
  }
}

/**
 * The {@link Failure} a thrown or rejected value reports.
 */
export function failureOfThrown(error: unknown): Failure {
  if (error instanceof CommandFailure) return error.failure;
  if (error instanceof UserAbortError) return ABORTED;
  if (error instanceof CliError) {
    return {
      kind: "cli",
      message: error.message,
      ...(error.code === undefined ? {} : { code: error.code }),
      exitCode: error.exitCode,
      ...(error.docsUrl === undefined ? {} : { docsUrl: error.docsUrl }),
      ...(error.examples === undefined ? {} : { examples: error.examples }),
    };
  }
  if (error instanceof Error) return { kind: "unexpected", message: error.message };
  return { kind: "unexpected", message: "An unexpected error occurred" };
}

/**
 * The exit code a failure produces.
 */
export function failureExitCode(failure: Failure): number {
  switch (failure.kind) {
    case "abort":
      return EXIT_CODE.SUCCESS;
    case "cli":
      return failure.exitCode;
    case "api":
    case "unexpected":
      return EXIT_CODE.GENERAL;
  }
}
