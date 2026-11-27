import { Effect, Option } from "effect";
import { Credentials } from "../../lib/credentials.ts";
import { AuthRequiredError } from "../../lib/errors.ts";
import { TokenExchange, userLabel } from "../../lib/token-exchange.ts";

export const CLERK_CLI_ISSUER = "clerk-cli";

/**
 * Verify the CLI has an active login session and answer the operator's
 * login email, or their user ID when the userinfo response has no email.
 * Impersonation always requires `clerk login` — there is no
 * secret-key bypass, because the actor stamp on every actor token must
 * identify a real Clerk account for audit purposes.
 */
export const requireLoginEmail = Effect.fn("impersonate.requireLoginEmail")(function* () {
  const token = yield* (yield* Credentials).validToken;
  if (Option.isNone(token)) {
    return yield* new AuthRequiredError({ reason: "not_logged_in", message: undefined });
  }

  const userInfo = yield* (yield* TokenExchange)
    .userInfo(token.value)
    .pipe(
      Effect.catch(() =>
        Effect.fail(new AuthRequiredError({ reason: "session_expired", message: undefined })),
      ),
    );
  return userLabel(userInfo);
});

/**
 * Build the actor stamp embedded in every actor token: `cli:<login-email>`,
 * or `cli:<login-email>+<context>` when `--actor <context>` is supplied.
 * This is a write-only audit label — never parse it back apart.
 */
export function buildActorStamp(
  loginEmail: string,
  actorContext?: string,
): { sub: string; iss: typeof CLERK_CLI_ISSUER } {
  const sub = actorContext ? `cli:${loginEmail}+${actorContext}` : `cli:${loginEmail}`;
  return { sub, iss: CLERK_CLI_ISSUER };
}
