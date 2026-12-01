import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Layer, Option } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TokenExchangeError, UserInfoError } from "./errors.ts";
import { ClerkHttpClient } from "./fetch.ts";
import { Log } from "./log.ts";
import { TokenExchange, type TokenTypeHint } from "./token-exchange.ts";
import { fakeEnvironment } from "../test/lib/platform.ts";
import { captureLog, withLogLevel } from "../test/lib/effect.ts";

const OAUTH_BASE = "https://clerk.oauth.test";
const TOKEN_URL = `${OAUTH_BASE}/oauth/token`;
const REVOKE_URL = `${OAUTH_BASE}/oauth/token/revoke`;

type Seen = {
  tag: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
};

/**
 * A ClerkHttpClient whose clients answer every request with `respond`,
 * recording the tag each client was made with and what it was sent.
 */
function fakeHttp(respond: () => Effect.Effect<Response, HttpClientError.HttpClientError>) {
  const seen: Seen[] = [];
  const layer = Layer.succeed(
    ClerkHttpClient,
    ClerkHttpClient.of({
      client: (tag) =>
        HttpClient.make((request, url) => {
          seen.push({
            tag,
            method: request.method,
            url: url.toString(),
            headers: request.headers,
            body:
              request.body._tag === "Uint8Array"
                ? new TextDecoder().decode(request.body.body)
                : undefined,
          });
          return Effect.map(respond(), (response) => HttpClientResponse.fromWeb(request, response));
        }),
    }),
  );
  return { seen, layer };
}

const environment = fakeEnvironment({
  oauth: {
    clientId: "client_cli",
    scopes: "",
    baseUrl: OAUTH_BASE,
  },
});

/**
 * An environment whose `CLERK_OAUTH_BASE_URL` is not a URL.
 */
const malformedBase = fakeEnvironment({
  oauth: { clientId: "client_cli", scopes: "", baseUrl: "not-a-url" },
});

const run = <A, E>(
  http: ReturnType<typeof fakeHttp>,
  program: Effect.Effect<A, E, TokenExchange>,
  env = environment,
) =>
  Effect.exit(
    program.pipe(
      Effect.provide(
        TokenExchange.layer.pipe(Layer.provide(Layer.mergeAll(http.layer, env, Log.layer))),
      ),
    ),
  );

const refresh = (http: ReturnType<typeof fakeHttp>) =>
  run(
    http,
    Effect.gen(function* () {
      return yield* (yield* TokenExchange).refresh("ort_1");
    }),
  );

const revoke = (
  http: ReturnType<typeof fakeHttp>,
  hint: TokenTypeHint = "refresh_token",
  env = environment,
) =>
  run(
    http,
    Effect.gen(function* () {
      return yield* (yield* TokenExchange).revoke("ort_1", hint);
    }),
    env,
  );

const json = (body: unknown, status = 200) =>
  Effect.succeed(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );

const TOKEN_RESPONSE = {
  access_token: "oat_2",
  token_type: "Bearer",
  expires_in: 3600,
  refresh_token: "ort_2",
};

describe("TokenExchange", () => {
  it.effect(
    "RFC 6749 §6, §3.2.1: posts a form-encoded refresh_token grant with client_id to the token endpoint",
    () =>
      Effect.gen(function* () {
        const http = fakeHttp(() => json(TOKEN_RESPONSE));

        expect(yield* refresh(http)).toStrictEqual(Exit.succeed(TOKEN_RESPONSE));
        expect(http.seen).toStrictEqual([
          {
            tag: "oauth",
            method: "POST",
            url: TOKEN_URL,
            headers: expect.objectContaining({
              "content-type": "application/x-www-form-urlencoded",
            }),
            body: "grant_type=refresh_token&refresh_token=ort_1&client_id=client_cli",
          },
        ]);
      }),
  );

  it.effect("keeps fields the CLI does not model out of the result", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => json({ ...TOKEN_RESPONSE, scope: "profile email" }));

      expect(yield* refresh(http)).toStrictEqual(Exit.succeed(TOKEN_RESPONSE));
    }),
  );

  // RFC 6749 §5.1 only RECOMMENDS `expires_in`.
  it.effect("a response without expires_in succeeds without an expiry", () =>
    Effect.gen(function* () {
      const { expires_in: _, ...body } = TOKEN_RESPONSE;
      const http = fakeHttp(() => json(body));

      expect(yield* refresh(http)).toStrictEqual(
        Exit.succeed({ ...TOKEN_RESPONSE, expires_in: undefined }),
      );
    }),
  );

  it.effect.each<[number, string]>([
    [400, '{"error":"invalid_grant"}'],
    [401, '{"error":"invalid_client"}'],
    [429, "slow down"],
    [500, "upstream unavailable"],
  ])("a %d response is refused with its status and body", ([status, body]) =>
    Effect.gen(function* () {
      const http = fakeHttp(() => Effect.succeed(new Response(body, { status })));

      expect(Exit.findErrorOption(yield* refresh(http))).toStrictEqual(
        Option.some(
          new TokenExchangeError({
            operation: "refresh",
            reason: { _tag: "Refused", status, body },
          }),
        ),
      );
    }),
  );

  it.effect.each<[string, unknown]>([
    ["no refresh token", { access_token: "oat_2", token_type: "Bearer", expires_in: 3600 }],
    ["an empty refresh token", { ...TOKEN_RESPONSE, refresh_token: "" }],
  ])("a response with %s fails as MissingRefreshToken", ([, body]) =>
    Effect.gen(function* () {
      const http = fakeHttp(() => json(body));

      expect(Exit.findErrorOption(yield* refresh(http))).toStrictEqual(
        Option.some(
          new TokenExchangeError({ operation: "refresh", reason: { _tag: "MissingRefreshToken" } }),
        ),
      );
    }),
  );

  it.effect.each<[string, () => Effect.Effect<Response, HttpClientError.HttpClientError>]>([
    ["not JSON", () => Effect.succeed(new Response("<html>"))],
    ["missing the access token", () => json({ ...TOKEN_RESPONSE, access_token: undefined })],
  ])("a 200 body that is %s fails as Failed", ([, respond]) =>
    Effect.gen(function* () {
      const exit = yield* refresh(fakeHttp(respond));

      expect(Exit.isFailure(exit) && exit.cause.reasons[0]).toMatchObject({
        error: { _tag: "TokenExchangeError", reason: { _tag: "Failed" } },
      });
    }),
  );

  it.effect("a failed connection fails as Failed, carrying the transport error", () =>
    Effect.gen(function* () {
      const error = new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request: HttpClientRequest.post(TOKEN_URL),
          cause: new Error("ECONNREFUSED"),
        }),
      });

      expect(
        Exit.findErrorOption(yield* refresh(fakeHttp(() => Effect.fail(error)))),
      ).toStrictEqual(
        Option.some(
          new TokenExchangeError({
            operation: "refresh",
            reason: { _tag: "Failed", cause: error },
          }),
        ),
      );
    }),
  );
});

describe("TokenExchange.exchangeCode", () => {
  const exchange = (http: ReturnType<typeof fakeHttp>) =>
    run(
      http,
      Effect.gen(function* () {
        return yield* (yield* TokenExchange).exchangeCode({
          code: "code_1",
          codeVerifier: "verifier_1",
          redirectUri: "http://127.0.0.1:49152/callback",
        });
      }),
    );

  // RFC 6749 §4.1.3 (grant_type, code, the identical redirect_uri, and
  // client_id for a public client) and RFC 7636 §4.5 (code_verifier).
  it.effect(
    "posts the authorization_code grant with the code verifier, redirect URI, and client_id",
    () =>
      Effect.gen(function* () {
        const http = fakeHttp(() => json(TOKEN_RESPONSE));

        expect(yield* exchange(http)).toStrictEqual(Exit.succeed(TOKEN_RESPONSE));
        expect(http.seen).toStrictEqual([
          {
            tag: "oauth",
            method: "POST",
            url: TOKEN_URL,
            headers: expect.objectContaining({
              "content-type": "application/x-www-form-urlencoded",
            }),
            body: "grant_type=authorization_code&code=code_1&client_id=client_cli&code_verifier=verifier_1&redirect_uri=http%3A%2F%2F127.0.0.1%3A49152%2Fcallback",
          },
        ]);
      }),
  );

  it.effect("a refused exchange is reported as an exchange, not a refresh", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => Effect.succeed(new Response("bad code", { status: 400 })));

      expect(Exit.findErrorOption(yield* exchange(http))).toStrictEqual(
        Option.some(
          new TokenExchangeError({
            operation: "exchange",
            reason: { _tag: "Refused", status: 400, body: "bad code" },
          }),
        ),
      );
    }),
  );

  it.effect("a response without a refresh token fails as MissingRefreshToken", () =>
    Effect.gen(function* () {
      const { refresh_token: _, ...body } = TOKEN_RESPONSE;

      expect(Exit.findErrorOption(yield* exchange(fakeHttp(() => json(body))))).toStrictEqual(
        Option.some(
          new TokenExchangeError({
            operation: "exchange",
            reason: { _tag: "MissingRefreshToken" },
          }),
        ),
      );
    }),
  );
});

describe("TokenExchange.userInfo", () => {
  const userInfo = (http: ReturnType<typeof fakeHttp>) =>
    run(
      http,
      Effect.gen(function* () {
        return yield* (yield* TokenExchange).userInfo("oat_1");
      }),
    );

  it.effect("reads the subject and email with the access token as a bearer token", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => json({ sub: "user_1", email: "me@example.com", name: "Me" }));

      expect(yield* userInfo(http)).toStrictEqual(
        Exit.succeed({ userId: "user_1", email: "me@example.com" }),
      );
      expect(http.seen).toStrictEqual([
        {
          tag: "oauth",
          method: "GET",
          url: `${OAUTH_BASE}/oauth/userinfo`,
          headers: expect.objectContaining({ authorization: "Bearer oat_1" }),
          body: undefined,
        },
      ]);
    }),
  );

  // OIDC Core §5.4: `email` comes only with the `email` scope.
  it.effect("a body without an email identifies the user with no email", () =>
    Effect.gen(function* () {
      const exit = yield* userInfo(fakeHttp(() => json({ sub: "user_1" })));

      expect(exit).toStrictEqual(Exit.succeed({ userId: "user_1", email: undefined }));
    }),
  );

  it.effect("a non-2xx response is refused with its status and body", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => Effect.succeed(new Response("expired", { status: 401 })));

      expect(Exit.findErrorOption(yield* userInfo(http))).toStrictEqual(
        Option.some(
          new UserInfoError({ reason: { _tag: "Refused", status: 401, body: "expired" } }),
        ),
      );
    }),
  );

  it.effect("a body without a subject fails as Failed", () =>
    Effect.gen(function* () {
      const exit = yield* userInfo(fakeHttp(() => json({ email: "me@example.com" })));

      expect(Exit.isFailure(exit) && exit.cause.reasons[0]).toMatchObject({
        error: { _tag: "UserInfoError", reason: { _tag: "Failed" } },
      });
    }),
  );
});

describe("TokenExchange.authorizeUrl", () => {
  it.effect("is the authorize endpoint on the OAuth instance", () =>
    Effect.gen(function* () {
      const exit = yield* run(
        fakeHttp(() => json({})),
        Effect.gen(function* () {
          return (yield* (yield* TokenExchange).authorizeUrl).href;
        }),
      );

      expect(exit).toStrictEqual(Exit.succeed(`${OAUTH_BASE}/oauth/authorize`));
    }),
  );
});

describe("a malformed OAuth base URL", () => {
  it.effect.each<[string, string, Effect.Effect<unknown, unknown, TokenExchange>]>([
    [
      "the authorize URL",
      "exchange",
      Effect.gen(function* () {
        return yield* (yield* TokenExchange).authorizeUrl;
      }),
    ],
    [
      "a refresh",
      "refresh",
      Effect.gen(function* () {
        return yield* (yield* TokenExchange).refresh("ort_1");
      }),
    ],
    [
      "a code exchange",
      "exchange",
      Effect.gen(function* () {
        return yield* (yield* TokenExchange).exchangeCode({
          code: "code_1",
          codeVerifier: "verifier_1",
          redirectUri: "http://127.0.0.1:49152/callback",
        });
      }),
    ],
  ])("fails %s as a %s Failed with the URL error, sending nothing", ([, operation, program]) =>
    Effect.gen(function* () {
      const http = fakeHttp(() => json(TOKEN_RESPONSE));

      const exit = yield* run<unknown, unknown>(http, program, malformedBase);

      expect(Option.getOrThrow(Exit.findErrorOption(exit))).toMatchObject({
        _tag: "TokenExchangeError",
        operation,
        reason: { _tag: "Failed", cause: expect.any(TypeError) },
      });
      expect(http.seen).toStrictEqual([]);
    }),
  );

  it.effect("fails user info as Failed with the URL error, sending nothing", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => json({ sub: "user_1" }));

      const exit = yield* run(
        http,
        Effect.gen(function* () {
          return yield* (yield* TokenExchange).userInfo("oat_1");
        }),
        malformedBase,
      );

      expect(Option.getOrThrow(Exit.findErrorOption(exit))).toMatchObject({
        _tag: "UserInfoError",
        reason: { _tag: "Failed", cause: expect.any(TypeError) },
      });
      expect(http.seen).toStrictEqual([]);
    }),
  );
});

describe("TokenExchange.revoke", () => {
  // `client_id` because the CLI is a public client (RFC 6749 §3.2.1).
  it.effect.each(["refresh_token" as const, "access_token" as const])(
    "RFC 7009 §2.1: posts the token, the %s hint, and client_id to the revocation endpoint",
    (hint) =>
      Effect.gen(function* () {
        const http = fakeHttp(() => Effect.succeed(new Response(null, { status: 200 })));

        expect(yield* revoke(http, hint)).toStrictEqual(Exit.succeed("revoked"));
        expect(http.seen).toStrictEqual([
          {
            tag: "oauth",
            method: "POST",
            url: REVOKE_URL,
            headers: expect.objectContaining({
              "content-type": "application/x-www-form-urlencoded",
            }),
            body: `token=ort_1&token_type_hint=${hint}&client_id=client_cli`,
          },
        ]);
      }),
  );

  it.effect.each([400, 401, 503])("a %d response is failed, not revoked", (status) =>
    Effect.gen(function* () {
      const http = fakeHttp(() => Effect.succeed(new Response("nope", { status })));

      expect(yield* revoke(http)).toStrictEqual(Exit.succeed("failed"));
    }),
  );

  it.effect("reports failure without throwing when the OAuth base URL is malformed", () =>
    Effect.gen(function* () {
      const http = fakeHttp(() => Effect.succeed(new Response(null, { status: 200 })));

      // Resolving the endpoint fails here. If that escaped, it would abort the
      // caller's teardown partway through: credentials deleted, config left
      // stale. It must surface as a failed result instead.
      expect(yield* revoke(http, "refresh_token", malformedBase)).toStrictEqual(
        Exit.succeed("failed"),
      );
      expect(http.seen).toStrictEqual([]);
    }),
  );

  it.effect("a failed connection is failed, explained under --verbose", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("debug");
      const error = new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request: HttpClientRequest.post(REVOKE_URL),
          cause: new Error("ECONNREFUSED"),
        }),
      });

      expect(yield* revoke(fakeHttp(() => Effect.fail(error)))).toStrictEqual(
        Exit.succeed("failed"),
      );
      expect(captured.err).toContain("oauth: token revocation failed — ECONNREFUSED");
    }),
  );
});
