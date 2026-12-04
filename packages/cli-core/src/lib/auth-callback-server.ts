/**
 * The loopback server `clerk auth login` receives its OAuth redirect on, for
 * the Effect code path.
 *
 * The server is a scoped resource, so it stops and frees its port whenever
 * the caller's scope closes, interruption included, instead of on the paths
 * that remember to.
 */

import { Context, Deferred, Effect, Layer } from "effect";
import { HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { NetAddress } from "effect/net";
import { ERROR_HTML, SUCCESS_HTML } from "./auth-pages.ts";
import { AUTH_TIMEOUT_MS, CALLBACK_PATH } from "../startup/constants.ts";
import { AuthCallbackError } from "./errors.ts";
import { HostCapability } from "./host-execution.ts";
import { HttpServerFactory } from "./http-server.ts";
import { Log } from "./log.ts";
import { beginAwaitingUser } from "../startup/signals.ts";

/**
 * The loopback IP literal the server binds and the redirect URI names
 * (RFC 8252 §7.3), rather than `localhost`.
 */
export const LOOPBACK_HOST = "127.0.0.1";

/**
 * What the authorization server redirected back with.
 */
export interface AuthCallback {
  readonly code: string;
}

/**
 * A running callback server.
 */
export interface CallbackListener {
  /**
   * The ephemeral port the OS assigned, for the redirect URI.
   */
  readonly port: number;
  /**
   * The first callback's outcome. Waiting on it is waiting on the person in
   * the browser, so Ctrl-C meanwhile is a clean exit.
   */
  readonly callback: Effect.Effect<AuthCallback, AuthCallbackError>;
}

const html = (body: string, status = 200) =>
  HttpServerResponse.text(body, { status, contentType: "text/html; charset=utf-8" });

const fail = (reason: AuthCallbackError["reason"]) => new AuthCallbackError({ reason });

/**
 * The result of checking an OAuth redirect URL. A failure carries the error
 * the login fails with, the page and status the browser is shown, and the
 * line `--verbose` logs.
 */
export type CallbackOutcome =
  | { readonly ok: true; readonly code: string }
  | {
      readonly ok: false;
      readonly error: AuthCallbackError;
      readonly page: string;
      readonly status: number;
      readonly debug: string;
    };

/**
 * Check an OAuth redirect against the state this login generated. Shared by
 * the loopback route and login's paste-back prompt, so a pasted URL passes
 * exactly the checks a browser redirect does: in particular the state check,
 * which is what stops someone getting a user to paste a code from *their*
 * login.
 */
export const parseCallback = (url: URL, expectedState: string): CallbackOutcome => {
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");

  if (error) {
    const description = url.searchParams.get("error_description") || error;
    return {
      ok: false,
      error: fail({ _tag: "Denied", description }),
      page: description,
      status: 200,
      debug: `OAuth error in callback — ${error}: ${description}`,
    };
  }

  if (state !== expectedState) {
    return {
      ok: false,
      error: fail({ _tag: "StateMismatch" }),
      page: "Invalid state parameter.",
      status: 400,
      debug: `state mismatch (expected=${expectedState}, got=${state})`,
    };
  }

  if (!code) {
    return {
      ok: false,
      error: fail({ _tag: "MissingCode" }),
      page: "No authorization code received.",
      status: 400,
      debug: "callback received with no authorization code",
    };
  }

  return { ok: true, code };
};

/**
 * The loopback OAuth callback server.
 */
export class AuthCallbackServer extends Context.Service<AuthCallbackServer>()(
  "clerk-cli/lib/AuthCallbackServer",
  {
    make: Effect.gen(function* () {
      const factory = yield* HttpServerFactory;
      const host = yield* HostCapability;
      const log = yield* Log;

      const listenFailed = (error: unknown) => {
        const cause = error instanceof HttpServerError.ServeError ? error.cause : error;
        // A sandbox or firewall that forbids binding loopback fails every
        // login on the machine; it is a distinct condition from anything the
        // user did.
        return Effect.andThen(
          log.debug(
            `auth-server: bind failed — ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`,
          ),
          Effect.fail(fail({ _tag: "ListenFailed", cause })),
        );
      };

      const listen = host
        .listen(
          { operation: "listen", target: `${LOOPBACK_HOST}:0`, label: CALLBACK_PATH },
          // `Bun.serve` throws synchronously, which surfaces as a defect.
          factory
            .make({ hostname: LOOPBACK_HOST, port: 0 })
            .pipe(Effect.catchDefect((defect) => Effect.fail(defect))),
        )
        .pipe(Effect.catch(listenFailed));

      const start = Effect.fn("AuthCallbackServer.start")(function* (expectedState: string) {
        const result = yield* Deferred.make<AuthCallback, AuthCallbackError>();
        const server = yield* listen;
        if (!NetAddress.isInetAddress(server.address)) {
          return yield* listenFailed(new Error("the server did not bind an IP port"));
        }
        const { port } = server.address;

        /**
         * Settle the callback and answer the browser with `page`. Only the
         * first callback settles it; later ones still get a page.
         */
        const settle = (
          outcome: Effect.Effect<AuthCallback, AuthCallbackError>,
          page: HttpServerResponse.HttpServerResponse,
        ) => Effect.as(Deferred.completeWith(result, outcome), page);

        const handler = Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const url = new URL(request.url, `http://${LOOPBACK_HOST}`);
          if (request.method !== "GET" || url.pathname !== CALLBACK_PATH) {
            return HttpServerResponse.text("Clerk CLI is waiting for authentication...");
          }

          const outcome = parseCallback(url, expectedState);
          if (!outcome.ok) {
            yield* log.debug(`auth-server: ${outcome.debug}`);
            return yield* settle(
              Effect.fail(outcome.error),
              html(ERROR_HTML(outcome.page), outcome.status),
            );
          }

          yield* log.debug("auth-server: callback received with valid code and state");
          return yield* settle(Effect.succeed({ code: outcome.code }), html(SUCCESS_HTML));
        });

        yield* server.serve(handler);
        yield* log.debug(`auth-server: listening on ${LOOPBACK_HOST}:${port} for ${CALLBACK_PATH}`);

        // Counted from the server starting, and interrupted when the scope
        // closes. Under `TestClock` it only fires
        // when the test advances the clock.
        yield* log
          .debug(`auth-server: timed out after ${AUTH_TIMEOUT_MS}ms`)
          .pipe(
            Effect.andThen(Deferred.fail(result, fail({ _tag: "Timeout" }))),
            Effect.delay(AUTH_TIMEOUT_MS),
            Effect.forkScoped({ startImmediately: true }),
          );

        const callback = Effect.acquireUseRelease(
          Effect.sync(beginAwaitingUser),
          () => Deferred.await(result),
          (end) => Effect.sync(end),
        );

        return { port, callback };
      });

      return {
        /**
         * Listen on {@link LOOPBACK_HOST} at an ephemeral port for the redirect
         * carrying `expectedState`, until the scope closes. The callback times
         * out {@link AUTH_TIMEOUT_MS} after the server starts.
         */
        start,
      } as const;
    }),
  },
) {
  static readonly layer: Layer.Layer<
    AuthCallbackServer,
    never,
    HttpServerFactory | HostCapability | Log
  > = Layer.effect(this, this.make);
}
