import { Effect, Option } from "effect";
import { CliConfig } from "../../lib/config.ts";
import { Session } from "../../lib/credentials.ts";
import { Environment } from "../../lib/environment.ts";
import { Log } from "../../lib/log.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";

/**
 * `clerk auth logout` as an Effect program.
 */
export const authLogoutProgram = Effect.fn("auth.logout")(
  function* () {
    const output = yield* Output;
    const log = yield* Log;

    const outcome = yield* output.withSpinner(
      "Revoking session...",
      (yield* Session).revokeAndDelete,
    );
    yield* (yield* CliConfig).clearAuth;

    if (outcome === "failed") {
      // The local credentials are gone either way, but the grant may still be
      // redeemable by anyone holding a copy. Saying "logged out" here would be
      // the false assurance this whole path exists to avoid.
      yield* log.warn(
        "Signed out locally, but the session could not be revoked with Clerk. If the credentials may have been exposed, revoke the session from the dashboard.",
      );
    } else {
      yield* output.success("Logged out successfully");
    }

    if (Option.isSome((yield* Environment).platformApiKey)) {
      yield* log.warn(
        "`CLERK_PLATFORM_API_KEY` is set and still authenticates requests. Unset it to fully sign out.",
      );
    }
  },
  (program) =>
    Output.use((output) =>
      output.withGutter("Signing out", program, {
        nextSteps: () => NEXT_STEPS.LOGOUT,
        leaveOpen: true,
      }),
    ),
);

/**
 * Commander action for `clerk auth logout`.
 */
export async function logout(): Promise<void> {
  return runCliEffect(authLogoutProgram(), MainLayer);
}
