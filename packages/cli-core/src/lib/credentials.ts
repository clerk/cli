/**
 * The stored OAuth access token, refreshed when it has expired, including the
 * recovery from losing a refresh race to another CLI process.
 */

import { Clock, Context, Duration, Effect, Layer, Option, Schedule, Schema } from "effect";
import { CredentialStore, type OAuthSession } from "./credential-store.ts";
import { Environment } from "./environment.ts";
import { AUTH_ERROR_REASON, parseApiBody } from "../startup/errors.ts";
import {
  AuthRequiredError,
  CredentialStoreError,
  TokenExchangeError,
  failureMessage,
} from "./errors.ts";
import { Log } from "./log.ts";
import { type RevocationResult, TokenExchange, type TokenResponse } from "./token-exchange.ts";

const JWT_EXPIRY_LEEWAY_MS = 30_000;

const INVALID_GRANT_RECOVERY = Schedule.exponential("25 millis").pipe(Schedule.upTo({ times: 3 }));

const decodeJwtPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ exp: Schema.Number })),
);

function jwtExpiryMs(token: string): Option.Option<number> {
  const [, payload] = token.split(".");
  if (!payload) return Option.none();
  return decodeJwtPayload(Buffer.from(payload, "base64url").toString("utf8")).pipe(
    Option.map(({ exp }) => exp * 1000),
  );
}

/**
 * Whether `session` expires within the leeway of `now`. A session without a
 * finite `expiresAt` falls back to its access token's JWT `exp`, and counts
 * as expired when that can't be read.
 */
function isExpiredSession(session: OAuthSession, now: number): boolean {
  const expiresAt = Number.isFinite(session.expiresAt)
    ? Option.some(session.expiresAt)
    : jwtExpiryMs(session.accessToken);
  return Option.match(expiresAt, {
    onNone: () => true,
    onSome: (expiresAt) => expiresAt <= now + JWT_EXPIRY_LEEWAY_MS,
  });
}

const sessionFromToken = (token: TokenResponse): Effect.Effect<OAuthSession> =>
  Effect.map(Clock.currentTimeMillis, (now) => ({
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    // A missing `expires_in` stores NaN, encoded as `null`, which the next
    // read rejects as an expired session.
    expiresAt: token.expires_in === undefined ? Number.NaN : now + token.expires_in * 1000,
    tokenType: token.token_type,
  }));

const sessionExpired = () =>
  new AuthRequiredError({ reason: AUTH_ERROR_REASON.SESSION_EXPIRED, message: undefined });

/**
 * The refresh token itself is spent, typically rotated away by a sibling
 * process that refreshed first.
 */
const isInvalidGrant = (status: number, body: string) =>
  (status === 400 || status === 401) && /\binvalid_grant\b/i.test(body);

/**
 * Any other 4xx means this stored session will never refresh, so it reads as
 * expired. 5xx and network failures are transient, and 429 is a rate limit,
 * so those propagate rather than sending the user to log in again.
 */
const isUnrecoverable = (status: number) => status >= 400 && status < 500 && status !== 429;

/**
 * A valid access token from `clerk auth login`. `None` means no credentials
 * are stored.
 */
export class Credentials extends Context.Service<Credentials>()("clerk-cli/lib/Credentials", {
  make: Effect.gen(function* () {
    const store = yield* CredentialStore;
    const exchange = yield* TokenExchange;
    const { platformApiKey } = yield* Environment;
    const log = yield* Log;

    /**
     * After our refresh lost a race with another process, wait briefly for
     * the winner's session to appear. The server rotates the refresh token
     * on every exchange, so a different one means a newer session.
     */
    const awaitConcurrentRefresh = Effect.fn("Credentials.awaitConcurrentRefresh")(
      function* (session: OAuthSession) {
        const stored = yield* store.session;
        if (Option.isNone(stored) || stored.value.refreshToken === session.refreshToken) {
          return Option.none<string>();
        }
        yield* log.debug("credentials: detected a newer stored session after invalid_grant");
        if (isExpiredSession(stored.value, yield* Clock.currentTimeMillis)) {
          return Option.none<string>();
        }
        return Option.some(stored.value.accessToken);
      },
      Effect.repeat({ schedule: INVALID_GRANT_RECOVERY, until: Option.isSome }),
    );

    const recoverFromInvalidGrant = Effect.fn("Credentials.recoverFromInvalidGrant")(function* (
      session: OAuthSession,
    ) {
      const giveUp = () =>
        Effect.as(
          log.debug("credentials: recovery from invalid_grant failed, cleaning up"),
          Option.none<string>(),
        );
      // Defects too: any failure to recover ends in the same cleanup and
      // re-login prompt.
      const recovered = yield* awaitConcurrentRefresh(session).pipe(
        Effect.catch(giveUp),
        Effect.catchDefect(giveUp),
      );
      if (Option.isSome(recovered)) return recovered.value;
      yield* store.delete;
      return yield* sessionExpired();
    });

    const onRefreshFailure = Effect.fn("Credentials.onRefreshFailure")(function* (
      session: OAuthSession,
      error: TokenExchangeError,
    ) {
      if (error.reason._tag !== "Refused") return yield* error;
      const { status, body } = error.reason;
      if (isInvalidGrant(status, body)) return yield* recoverFromInvalidGrant(session);
      if (!isUnrecoverable(status)) return yield* error;
      // The stored session isn't provably spent the way a rotated refresh
      // token is, so leave it alone rather than log the user out for it.
      const { message } = parseApiBody(status, body);
      yield* log.debug(`credentials: refresh refused, treating session as expired (${message})`);
      return yield* sessionExpired();
    });

    const refresh = Effect.fn("Credentials.refresh")(function* (session: OAuthSession) {
      yield* log.debug("credentials: refreshing OAuth session");
      const next = yield* sessionFromToken(yield* exchange.refresh(session.refreshToken));
      yield* store.store(next);
      yield* log.debug("credentials: stored refreshed OAuth session");
      return next.accessToken;
    });

    const resolveValidToken = Effect.gen(function* () {
      const session = yield* store.session;
      if (Option.isNone(session)) {
        // Something is stored but it isn't a session. Re-read rather than
        // reuse the first read so `--verbose` shows both lookups.
        if (Option.isSome(yield* store.read)) return yield* sessionExpired();
        return Option.none<string>();
      }
      if (isExpiredSession(session.value, yield* Clock.currentTimeMillis)) {
        // Only the exchange fails with a TokenExchangeError.
        const token = yield* refresh(session.value).pipe(
          Effect.catchTag("TokenExchangeError", (error) => onRefreshFailure(session.value, error)),
        );
        return Option.some(token);
      }
      return Option.some(session.value.accessToken);
    });

    /**
     * Refresh tokens rotate when redeemed, so concurrent callers share one
     * in-flight resolution instead of racing each other to `invalid_grant`.
     * Nothing is kept once it settles; `recoverFromInvalidGrant` still handles
     * another process winning.
     */
    const validToken = yield* Effect.cachedWithTTL(resolveValidToken, Duration.zero);

    const hasStoredCredentials = Effect.map(store.read, Option.isSome);

    return {
      validToken,
      /**
       * Whether anything is stored, session or not. A presence check only: no
       * refresh, so an expired session still counts.
       */
      hasStoredCredentials,
      /**
       * Whether the CLI has credentials for a Clerk account: a platform API
       * key or stored credentials. Like `hasStoredCredentials`, never touches
       * the network, so an expired token or an API outage won't demote a
       * logged-in user into an unauthenticated code path.
       */
      hasAccountCredentials: Option.isSome(platformApiKey)
        ? Effect.succeed(true)
        : hasStoredCredentials,
      /**
       * The stored session as it is, without refreshing it; `None` when
       * nothing is stored or it is not a session.
       */
      storedSession: store.session,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<
    Credentials,
    never,
    CredentialStore | TokenExchange | Environment | Log
  > = Layer.effect(this, this.make);
}

/**
 * Result of tearing down the stored session. Distinguishes "there was nothing
 * redeemable to revoke" from "we tried and could not", because only the second
 * one should warn the user.
 */
export type RevocationOutcome = RevocationResult | "nothing_to_revoke";

/**
 * Saving a new OAuth session, and deliberate teardown of the stored one.
 */
export class Session extends Context.Service<Session>()("clerk-cli/lib/Session", {
  make: Effect.gen(function* () {
    const store = yield* CredentialStore;
    const exchange = yield* TokenExchange;
    const log = yield* Log;

    const logUnreadable = (what: string, error: CredentialStoreError) =>
      log.debug(`credentials: could not read ${what} — ${failureMessage(error)}`);

    const revoke = Effect.gen(function* () {
      const session = yield* store.session;
      if (Option.isSome(session)) {
        yield* log.debug("credentials: revoking stored OAuth session");
        return yield* exchange.revoke(session.value.refreshToken, "refresh_token");
      }
      // A pre-JSON raw token, or a corrupt blob, decodes to nothing. There
      // are credentials here and they may still be redeemable, but there
      // is no refresh token to present, so this is a failure to revoke.
      if (Option.isSome(yield* store.read)) {
        yield* log.debug("credentials: stored credentials are not a revocable OAuth session");
        return "failed" as const;
      }
      return "nothing_to_revoke" as const;
    });

    const persist = Effect.fn("Session.persist")(function* (token: TokenResponse) {
      yield* store.store(yield* sessionFromToken(token));
    });

    const snapshotForRevocation = store.session.pipe(
      Effect.catchTag("CredentialStoreError", (error) =>
        Effect.as(logUnreadable("outgoing session", error), Option.none<OAuthSession>()),
      ),
    );

    const revokeAndDelete = revoke.pipe(
      // "Nothing is stored" and "the store could not be read" lead to
      // opposite security conclusions, so they must not collapse into the
      // same branch.
      Effect.catchTag("CredentialStoreError", (error) =>
        Effect.as(logUnreadable("stored session", error), "failed" as const),
      ),
      Effect.ensuring(store.delete),
    );

    return {
      /**
       * Store the session a login's token response describes, replacing any
       * stored one.
       */
      persist,
      /**
       * The stored session, captured before a login replaces it so the
       * outgoing grant can be revoked afterwards. An unreadable store is
       * `None`: it must not fail an otherwise successful login, which only
       * loses the ability to revoke whatever was there.
       */
      snapshotForRevocation,
      /**
       * Revoke the stored grant server-side, then delete it locally.
       *
       * The local delete always runs, even when revocation fails or the run is
       * interrupted, because leaving the session on disk is not what the user
       * asked for. An unreadable store, or a stored value that is not a
       * session, is `"failed"`: there may be a redeemable grant behind it that
       * this run cannot present.
       */
      revokeAndDelete,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<Session, never, CredentialStore | TokenExchange | Log> =
    Layer.effect(this, this.make);
}
