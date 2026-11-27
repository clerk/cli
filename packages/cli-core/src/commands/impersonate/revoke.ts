import { Effect, Option } from "effect";
import { isActorTokenNotRevocable, revokeActorToken } from "../../lib/actor-tokens.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { ImpersonationError, UsageError, withBapiContext } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { listUserSessions, revokeSession } from "../../lib/sessions.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import { resolveUsersInstanceContext } from "../users/interactive/instance-context.ts";
import { buildActorStamp, requireLoginEmail } from "./actor.ts";

export type RevokeOptions = {
  actorTokenId: string;
  user?: string;
  secretKey?: string;
  app?: string;
  instance?: string;
  /** The directory to resolve the target from; defaults to the process's. */
  cwd?: string;
};

/**
 * Fallback for accepted tokens: the token can't be revoked anymore, but the
 * live impersonation persists as a session stamped with the operator's
 * `cli:<login-email>` actor.
 */
const revokeImpersonationSessions = Effect.fn("impersonate.revokeSessions")(function* (
  options: RevokeOptions,
  secretKey: string,
  loginEmail: string,
) {
  if (!options.user) {
    return yield* new ImpersonationError({
      message: `Actor token ${options.actorTokenId} was already accepted — the sign-in URL was opened, so the token itself can no longer be revoked. The impersonation continues as a session. Re-run with the impersonated user's ID to find and revoke it.`,
      code: ERROR_CODE.ACTOR_TOKEN_ALREADY_ACCEPTED,
      examples: [
        {
          command: `clerk imp revoke ${options.actorTokenId} --user <user_id>`,
          description: "Revoke the impersonation session(s) created from this token",
        },
      ],
    });
  }
  const userId = options.user;
  const { isAgent, isHuman } = yield* Mode;
  const log = yield* Log;

  yield* log.warn("Token already accepted — an active impersonation session exists.");

  const sessions = yield* (yield* Output)
    .withSpinner(
      `Looking up active sessions for ${userId}...`,
      listUserSessions(secretKey, { userId, status: "active" }),
    )
    .pipe(withBapiContext(`Failed to list sessions for ${userId}`));

  // Prefix match so `cli:<email>+<context>` stamps from `--actor` also match.
  const stamp = buildActorStamp(loginEmail).sub;
  const matches = sessions.filter((session) => {
    const sub = session.actor?.sub;
    return sub === stamp || sub?.startsWith(`${stamp}+`);
  });

  if (matches.length === 0) {
    return yield* new ImpersonationError({
      message: `No active impersonation session on ${userId} was started by ${stamp}. Nothing to revoke.`,
      code: ERROR_CODE.IMPERSONATION_SESSION_NOT_FOUND,
    });
  }

  const revokedSessionIds: string[] = [];
  for (const session of matches) {
    if (isHuman) yield* log.info(`Found session ${session.id} (actor: ${session.actor?.sub})`);
    yield* revokeSession(secretKey, session.id).pipe(
      withBapiContext(`Failed to revoke session ${session.id}`),
    );
    revokedSessionIds.push(session.id);
    if (isHuman) yield* log.success(`Revoked session ${session.id} — impersonation ended.`);
  }

  if (isAgent) {
    yield* log.data(
      JSON.stringify({ id: options.actorTokenId, status: "accepted", revokedSessionIds }),
    );
  }
});

/**
 * `clerk impersonate revoke <actorTokenId>` as an Effect program.
 */
export const revokeProgram = Effect.fn("impersonate.revoke")(function* (options: RevokeOptions) {
  if (options.user && !options.user.startsWith("user_")) {
    return yield* new UsageError({
      message: `--user expects a user ID (user_...), got \`${options.user}\`.`,
    });
  }

  // Login is required for revoke too — the login email gates every BAPI call
  // (same as create) and stamps the actor filter used by the session fallback.
  const loginEmail = yield* requireLoginEmail();

  const ctx = yield* resolveUsersInstanceContext({
    secretKey: options.secretKey,
    app: options.app,
    instance: options.instance,
    cwd: options.cwd ?? process.cwd(),
  });

  const log = yield* Log;
  const revoked = yield* (yield* Output)
    .withSpinner(
      `Revoking actor token ${options.actorTokenId}...`,
      revokeActorToken(ctx.secretKey, options.actorTokenId),
    )
    .pipe(
      withBapiContext(`Failed to revoke actor token ${options.actorTokenId}`),
      Effect.map(Option.some),
      Effect.catchIf(isActorTokenNotRevocable, () => Effect.succeedNone),
    );

  if (Option.isNone(revoked)) {
    return yield* revokeImpersonationSessions(options, ctx.secretKey, loginEmail);
  }

  if ((yield* Mode).isAgent) {
    return yield* log.data(
      JSON.stringify({
        id: revoked.value.id ?? options.actorTokenId,
        status: revoked.value.status ?? "revoked",
      }),
    );
  }

  yield* log.success(`Revoked actor token ${options.actorTokenId}.`);
});

/**
 * Commander action for `clerk impersonate revoke`.
 */
export async function revoke(options: RevokeOptions): Promise<void> {
  await runCliEffect(revokeProgram(options), MainLayer);
}
