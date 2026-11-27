/**
 * OAuth token endpoint calls against the Clerk system instance: the code
 * exchange, refresh, user info, and revocation, sent through an
 * `oauth`-tagged client.
 */

import { Context, Effect, Layer, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import { Environment } from "./environment.ts";
import { TokenExchangeError, failureMessage, UserInfoError } from "./errors.ts";
import { ClerkHttpClient, isOkStatus } from "./fetch.ts";
import { Log } from "./log.ts";

/**
 * The token endpoint's response body.
 */
const TokenEndpointBody = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.String,
  expires_in: Schema.optionalKey(Schema.Number),
  refresh_token: Schema.optionalKey(Schema.String),
});

/**
 * A token endpoint response that carries a refresh token to store.
 */
export interface TokenResponse {
  readonly access_token: string;
  readonly token_type: string;
  readonly expires_in: number | undefined;
  readonly refresh_token: string;
}

/**
 * `token_type_hint` values registered for the revocation endpoint
 * (RFC 7009 §4.1.2.2).
 */
export type TokenTypeHint = "access_token" | "refresh_token";

/**
 * Outcome of a revocation attempt. `"failed"` means the server was not
 * reached or refused the request, so the grant should be assumed still live.
 */
export type RevocationResult = "revoked" | "failed";

/**
 * The userinfo endpoint's response body; only the claims the CLI uses.
 * OIDC returns `email` only under the `email` scope (OpenID Connect Core
 * 1.0 §5.4), and the CLI requests the client's default scopes.
 */
const UserInfoBody = Schema.Struct({
  sub: Schema.String,
  email: Schema.optionalKey(Schema.String),
});

/**
 * The account `clerk auth login` signed in as.
 */
export interface UserInfo {
  readonly userId: string;
  /**
   * `undefined` when the userinfo response carried no `email` claim.
   */
  readonly email: string | undefined;
}

/**
 * How the CLI names the signed-in account to the user: its email, or its
 * user ID when the userinfo response carried no email.
 */
export const userLabel = (info: UserInfo): string => info.email ?? info.userId;

/**
 * The authorization code a login received, with what it must be redeemed
 * alongside.
 */
export interface CodeExchange {
  readonly code: string;
  /**
   * The PKCE secret behind the authorize request's `code_challenge`.
   */
  readonly codeVerifier: string;
  /**
   * The exact `redirect_uri` the authorize request carried.
   */
  readonly redirectUri: string;
}

/**
 * Why an OAuth endpoint did not hand back a decodable body: a non-2xx
 * response, or a request that could not be made or a body not read.
 */
type RequestFailure = UserInfoError["reason"];

/**
 * Redeems and revokes tokens at the OAuth token endpoints, and identifies the
 * signed-in user.
 */
export class TokenExchange extends Context.Service<TokenExchange>()("clerk-cli/lib/TokenExchange", {
  make: Effect.gen(function* () {
    const { oauth } = yield* Environment;
    const client = (yield* ClerkHttpClient).client("oauth");
    const log = yield* Log;

    /**
     * The endpoint at `path` on the OAuth instance. Resolved per call, so a
     * malformed `CLERK_OAUTH_BASE_URL` fails only the OAuth request that
     * needs it (with the `TypeError` as its cause), not every command.
     */
    const endpoint = (path: string) =>
      Effect.try({ try: () => new URL(path, oauth.baseUrl), catch: (cause) => cause });

    /**
     * Send the request `build` makes for the endpoint at `path` and decode
     * its 2xx JSON body with `schema`, failing with what `fail` makes of a
     * refusal or a failed request.
     */
    const fetchJson = Effect.fnUntraced(function* <A, E>(
      path: string,
      build: (url: URL) => HttpClientRequest.HttpClientRequest,
      schema: Schema.Decoder<A>,
      fail: (reason: RequestFailure) => E,
    ) {
      const failed = (cause: unknown) => fail({ _tag: "Failed", cause });
      const url = yield* Effect.mapError(endpoint(path), failed);
      const response = yield* Effect.mapError(client.execute(build(url)), failed);
      if (!isOkStatus(response)) {
        const body = yield* Effect.mapError(response.text, failed);
        return yield* Effect.fail(fail({ _tag: "Refused", status: response.status, body }));
      }
      return yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.mapError(failed),
      );
    });

    /**
     * Post a grant to the token endpoint and decode the session it mints.
     */
    const redeem = Effect.fnUntraced(function* (
      operation: TokenExchangeError["operation"],
      grant: Record<string, string>,
    ) {
      const token = yield* fetchJson(
        "/oauth/token",
        (url) => HttpClientRequest.post(url).pipe(HttpClientRequest.bodyUrlParams(grant)),
        TokenEndpointBody,
        (reason) => new TokenExchangeError({ operation, reason }),
      );
      if (!token.refresh_token) {
        return yield* new TokenExchangeError({
          operation,
          reason: { _tag: "MissingRefreshToken" },
        });
      }
      return {
        access_token: token.access_token,
        token_type: token.token_type,
        expires_in: token.expires_in,
        refresh_token: token.refresh_token,
      };
    });

    const refresh = Effect.fn("TokenExchange.refresh")(function* (refreshToken: string) {
      return yield* redeem("refresh", {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: oauth.clientId,
      });
    });

    const exchangeCode = Effect.fn("TokenExchange.exchangeCode")(function* ({
      code,
      codeVerifier,
      redirectUri,
    }: CodeExchange) {
      // RFC 6749 §4.1.3: `redirect_uri` must be identical to the authorize
      // request's, and `client_id` identifies a public client. RFC 7636
      // §4.5: `code_verifier` proves this process sent the challenge.
      return yield* redeem("exchange", {
        grant_type: "authorization_code",
        code,
        client_id: oauth.clientId,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      });
    });

    const userInfo = Effect.fn("TokenExchange.userInfo")(function* (accessToken: string) {
      const claims = yield* fetchJson(
        "/oauth/userinfo",
        (url) => HttpClientRequest.get(url).pipe(HttpClientRequest.bearerToken(accessToken)),
        UserInfoBody,
        (reason) => new UserInfoError({ reason }),
      );
      return { userId: claims.sub, email: claims.email };
    });

    // The start of the code exchange, so a malformed base URL fails it as one.
    const authorizeUrl = Effect.mapError(
      endpoint("/oauth/authorize"),
      (cause) =>
        new TokenExchangeError({ operation: "exchange", reason: { _tag: "Failed", cause } }),
    );

    const revocationFailed = (error: unknown) =>
      Effect.as(
        log.debug(`oauth: token revocation failed — ${failureMessage(error)}`),
        "failed" as const,
      );

    const revoke = Effect.fn("TokenExchange.revoke")(
      function* (token: string, hint: TokenTypeHint) {
        // A malformed base URL fails here, before any request, and reads as
        // `"failed"` like any other failure below.
        const url = yield* endpoint("/oauth/token/revoke");
        // RFC 7009 §2.1 asks for client authentication per RFC 6749 §2.3.
        // The CLI is a public client with no credentials, so it identifies
        // itself with `client_id` as RFC 6749 §3.2.1 allows.
        const response = yield* HttpClientRequest.post(url).pipe(
          HttpClientRequest.bodyUrlParams({
            token,
            token_type_hint: hint,
            client_id: oauth.clientId,
          }),
          client.execute,
        );
        // A 4xx here is permanent: a wrong client_id, or an instance whose
        // OAuth provider does not implement revocation. Without this check
        // that failure is indistinguishable from success on every run.
        return isOkStatus(response) ? "revoked" : "failed";
      },
      // Defects too: nothing may abort the caller's teardown partway through.
      Effect.catch(revocationFailed),
      Effect.catchDefect(revocationFailed),
    );

    return {
      /**
       * The authorize endpoint (RFC 6749 §3.1), a fresh `URL` for the caller
       * to add the request's parameters to.
       */
      authorizeUrl,
      /**
       * Redeem a refresh token (RFC 6749 §6) for a new session.
       */
      refresh,
      /**
       * Redeem an authorization code (RFC 6749 §4.1.3) with its PKCE verifier
       * (RFC 7636 §4.5).
       */
      exchangeCode,
      /**
       * The user `accessToken` was issued to, from the userinfo endpoint.
       */
      userInfo,
      /**
       * Revoke `token` at the revocation endpoint (RFC 7009). Never fails: a
       * caller revoking is already discarding the credentials, so a network
       * blip or a server error is reported as `"failed"` rather than aborting
       * its teardown.
       *
       * `"revoked"` is weaker than it looks. The endpoint answers 200 for a
       * token it does not recognise (RFC 7009 §2.2), including one another
       * process already rotated away, and revoking a refresh token does not
       * invalidate a JWT access token from the same grant. Callers must not
       * describe it as ending the session everywhere.
       */
      revoke,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<TokenExchange, never, ClerkHttpClient | Environment | Log> =
    Layer.effect(this, this.make);
}
