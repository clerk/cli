import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Clock, Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  fakeEnvironment,
  fakePlatform,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../test/lib/platform.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { CredentialStore, type OAuthSession } from "./credential-store.ts";
import { Credentials, Session } from "./credentials.ts";
import { AuthRequiredError, CredentialStoreError, TokenExchangeError } from "./errors.ts";
import { setLogLevel } from "../startup/log.ts";
import { Log } from "./log.ts";
import { makeMainLayer } from "./runtime.ts";
import { TokenExchange, type TokenResponse } from "./token-exchange.ts";

const NOW = 1_800_000_000_000;

const session = (overrides: Partial<OAuthSession> = {}): OAuthSession => ({
  accessToken: "oat_live",
  refreshToken: "ort_1",
  expiresAt: NOW + 60 * 60 * 1000,
  tokenType: "Bearer",
  ...overrides,
});

const expired = (overrides: Partial<OAuthSession> = {}) =>
  session({ accessToken: "oat_expired", expiresAt: NOW - 1, ...overrides });

/**
 * A JWT-shaped token whose payload carries `exp` (in seconds).
 */
const jwt = (exp: number) =>
  `header.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.signature`;

/**
 * A CredentialStore whose stored value is chosen per read by `at`, given the
 * clock time of the read, so a test can have another process save a session
 * at a known moment. Records each session read's time, and every store and
 * delete.
 */
function fakeStore(
  at: (now: number) => { raw: Option.Option<string>; session: Option.Option<OAuthSession> },
  failure?: CredentialStoreError,
) {
  const sessionReads: number[] = [];
  const stored: OAuthSession[] = [];
  const deletes = { count: 0 };
  const layer = Layer.succeed(
    CredentialStore,
    CredentialStore.of({
      read: Effect.map(Clock.currentTimeMillis, (now) => at(now).raw),
      session: Effect.flatMap(Clock.currentTimeMillis, (now) => {
        sessionReads.push(now - NOW);
        return Effect.succeed(at(now).session);
      }),
      store: (value) =>
        failure
          ? Effect.fail(failure)
          : Effect.sync(() => {
              stored.push(value);
            }),
      delete: Effect.sync(() => {
        deletes.count++;
      }),
    }),
  );
  return { layer, sessionReads, stored, deletes };
}

const holding = (value: OAuthSession) =>
  fakeStore(() => ({ raw: Option.some(JSON.stringify(value)), session: Option.some(value) }));

/**
 * A store holding `first` that another process overwrites with `later`
 * once the clock reaches `afterMs`.
 */
const replacedAfter = (first: OAuthSession, afterMs: number, later: Option.Option<OAuthSession>) =>
  fakeStore((now) => {
    const value = now - NOW >= afterMs ? later : Option.some(first);
    return { raw: Option.map(value, (s) => JSON.stringify(s)), session: value };
  });

/**
 * A TokenExchange answering every refresh with `result`, recording the
 * refresh tokens it was asked to redeem.
 */
function fakeExchange(result: Effect.Effect<TokenResponse, TokenExchangeError>) {
  const redeemed: string[] = [];
  const layer = Layer.succeed(
    TokenExchange,
    TokenExchange.of({
      authorizeUrl: Effect.die("not used"),
      refresh: (refreshToken) =>
        Effect.suspend(() => {
          redeemed.push(refreshToken);
          return result;
        }),
      exchangeCode: () => Effect.die("not used"),
      userInfo: () => Effect.die("not used"),
      revoke: () => Effect.die("not used"),
    }),
  );
  return { layer, redeemed };
}

const unusedExchange = fakeExchange(Effect.die("refresh not expected"));

const refused = (status: number, body: string) =>
  Effect.fail(
    new TokenExchangeError({ operation: "refresh", reason: { _tag: "Refused", status, body } }),
  );

const INVALID_GRANT = refused(400, '{"error":"invalid_grant","error_description":"spent"}');

/**
 * Run `validToken`, advancing the test clock by `advanceMs` while it runs so
 * any retry delays elapse without real sleeps. Resolves with its exit, or
 * with `None` when it was still running once the clock had advanced.
 */
const pollValidToken = (
  store: { layer: Layer.Layer<CredentialStore> },
  exchange: { layer: Layer.Layer<TokenExchange> },
  advanceMs: number,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const fiber = yield* Effect.forkChild((yield* Credentials).validToken);
      yield* TestClock.adjust(advanceMs);
      const exit = fiber.pollUnsafe();
      yield* Fiber.interrupt(fiber);
      return Option.fromUndefinedOr(exit);
    }).pipe(
      Effect.provide(
        Credentials.layer.pipe(
          Layer.provide(Layer.mergeAll(store.layer, exchange.layer, fakeEnvironment(), Log.layer)),
        ),
      ),
      Effect.provide(TestClock.layer()),
    ),
  );

/**
 * Run `validToken` to completion; see {@link pollValidToken}.
 */
const validToken = async (
  store: { layer: Layer.Layer<CredentialStore> },
  exchange: { layer: Layer.Layer<TokenExchange> } = unusedExchange,
  advanceMs = 0,
) => Option.getOrThrow(await pollValidToken(store, exchange, advanceMs));

/**
 * Run `validToken` twice on one Credentials, at once or one after the other,
 * advancing the test clock by `advanceMs`; see {@link pollValidToken}.
 * Resolves with both exits.
 */
const validTokenTwice = (
  store: { layer: Layer.Layer<CredentialStore> },
  exchange: { layer: Layer.Layer<TokenExchange> },
  {
    advanceMs = 0,
    concurrency = "unbounded",
  }: { advanceMs?: number; concurrency?: "unbounded" | 1 },
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const run = Effect.exit((yield* Credentials).validToken);
      const fiber = yield* Effect.forkChild(Effect.all([run, run], { concurrency }));
      yield* TestClock.adjust(advanceMs);
      return yield* Fiber.join(fiber);
    }).pipe(
      Effect.provide(
        Credentials.layer.pipe(
          Layer.provide(Layer.mergeAll(store.layer, exchange.layer, fakeEnvironment(), Log.layer)),
        ),
      ),
      Effect.provide(TestClock.layer()),
    ),
  );

const SESSION_EXPIRED = Option.some(
  new AuthRequiredError({ reason: "session_expired", message: undefined }),
);

describe("Credentials", () => {
  const captured = useCaptureLog();

  beforeEach(() => {
    setLogLevel("debug");
  });

  afterEach(() => {
    setLogLevel("info");
  });

  test("no stored credentials yields none", async () => {
    const store = fakeStore(() => ({ raw: Option.none(), session: Option.none() }));

    expect(await validToken(store)).toStrictEqual(Exit.succeed(Option.none()));
  });

  test("an unexpired session yields its access token", async () => {
    expect(await validToken(holding(session()))).toStrictEqual(
      Exit.succeed(Option.some("oat_live")),
    );
  });

  test("stored credentials that are not a session fail with session_expired", async () => {
    const store = fakeStore(() => ({ raw: Option.some("oat_raw"), session: Option.none() }));

    expect(Exit.findErrorOption(await validToken(store))).toStrictEqual(SESSION_EXPIRED);
  });

  describe("without a finite expiresAt, the access token's JWT exp decides", () => {
    test("a future exp is valid", async () => {
      const token = jwt(NOW / 1000 + 3600);

      expect(
        await validToken(holding(session({ accessToken: token, expiresAt: Infinity }))),
      ).toStrictEqual(Exit.succeed(Option.some(token)));
    });

    test.each([
      ["a past exp", jwt(NOW / 1000 - 1)],
      ["a token that is not a JWT", "oat_opaque"],
    ])("%s is refreshed", async (_, accessToken) => {
      const exchange = fakeExchange(INVALID_GRANT);

      await validToken(holding(session({ accessToken, expiresAt: Number.NaN })), exchange, 1000);

      expect(exchange.redeemed).toStrictEqual(["ort_1"]);
    });
  });

  test("a store failure propagates", async () => {
    const failure = new CredentialStoreError({
      path: "/x/credentials",
      cause: new Error("EACCES"),
    });
    const store = Layer.succeed(
      CredentialStore,
      CredentialStore.of({
        read: Effect.fail(failure),
        session: Effect.fail(failure),
        store: () => Effect.die("not used"),
        delete: Effect.die("not used"),
      }),
    );

    expect(Exit.findErrorOption(await validToken({ layer: store }))).toStrictEqual(
      Option.some(failure),
    );
  });

  describe("an expired session", () => {
    const REFRESHED: TokenResponse = {
      access_token: "oat_2",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "ort_2",
    };

    test.each([
      ["has expired", NOW - 1],
      ["expires within the 30s leeway", NOW + 29_000],
    ])("that %s is refreshed, stored, and its new token used", async (_, expiresAt) => {
      const store = holding(expired({ expiresAt }));
      const exchange = fakeExchange(Effect.succeed(REFRESHED));

      expect(await validToken(store, exchange)).toStrictEqual(Exit.succeed(Option.some("oat_2")));
      expect(exchange.redeemed).toStrictEqual(["ort_1"]);
      expect(store.stored).toStrictEqual([
        {
          accessToken: "oat_2",
          refreshToken: "ort_2",
          expiresAt: NOW + 3_600_000,
          tokenType: "Bearer",
        },
      ]);
      expect(captured.err).toContain("credentials: refreshing OAuth session");
      expect(captured.err).toContain("credentials: stored refreshed OAuth session");
    });

    test("refreshed without expires_in is used now and stored with a non-finite expiry", async () => {
      const store = holding(expired());
      const exchange = fakeExchange(Effect.succeed({ ...REFRESHED, expires_in: undefined }));

      expect(await validToken(store, exchange)).toStrictEqual(Exit.succeed(Option.some("oat_2")));
      expect(store.stored).toStrictEqual([
        { accessToken: "oat_2", refreshToken: "ort_2", expiresAt: Number.NaN, tokenType: "Bearer" },
      ]);
    });

    test("whose refreshed session cannot be stored fails with the store error", async () => {
      const failure = new CredentialStoreError({
        path: "/x/credentials",
        cause: new Error("EACCES"),
      });
      const value = expired();
      const store = fakeStore(
        () => ({ raw: Option.some(JSON.stringify(value)), session: Option.some(value) }),
        failure,
      );

      expect(
        Exit.findErrorOption(await validToken(store, fakeExchange(Effect.succeed(REFRESHED)))),
      ).toStrictEqual(Option.some(failure));
      expect(captured.err).not.toContain("credentials: stored refreshed OAuth session");
    });

    describe("refused with invalid_grant", () => {
      test("recovers the session another process saved, re-reading at 0, 25 and 75ms", async () => {
        const newer = session({ accessToken: "oat_sibling", refreshToken: "ort_sibling" });
        const store = replacedAfter(expired(), 75, Option.some(newer));

        expect(await validToken(store, fakeExchange(INVALID_GRANT), 1000)).toStrictEqual(
          Exit.succeed(Option.some("oat_sibling")),
        );
        // The first read is the expired session itself.
        expect(store.sessionReads).toStrictEqual([0, 0, 25, 75]);
        expect(store.deletes.count).toBe(0);
        expect(store.stored).toStrictEqual([]);
        expect(captured.err).toContain(
          "credentials: detected a newer stored session after invalid_grant",
        );
      });

      test("deletes the credentials and fails once the 25, 50 and 100ms retries run out", async () => {
        const store = holding(expired());

        expect(
          Exit.findErrorOption(await validToken(store, fakeExchange(INVALID_GRANT), 1000)),
        ).toStrictEqual(SESSION_EXPIRED);
        expect(store.sessionReads).toStrictEqual([0, 0, 25, 75, 175]);
        expect(store.deletes.count).toBe(1);
        expect(captured.err).not.toContain("credentials: detected a newer stored session");
      });

      test("does not finish before the last retry is due", async () => {
        const store = holding(expired());

        expect(await pollValidToken(store, fakeExchange(INVALID_GRANT), 174)).toStrictEqual(
          Option.none(),
        );
        expect(store.sessionReads).toStrictEqual([0, 0, 25, 75]);
        expect(store.deletes.count).toBe(0);
      });

      test("keeps waiting past a newer session that has itself expired", async () => {
        const store = replacedAfter(
          expired(),
          25,
          Option.some(expired({ accessToken: "oat_stale", refreshToken: "ort_stale" })),
        );

        expect(
          Exit.findErrorOption(await validToken(store, fakeExchange(INVALID_GRANT), 1000)),
        ).toStrictEqual(SESSION_EXPIRED);
        expect(store.sessionReads).toStrictEqual([0, 0, 25, 75, 175]);
        expect(store.deletes.count).toBe(1);
        expect(captured.err).toContain(
          "credentials: detected a newer stored session after invalid_grant",
        );
      });

      test("keeps waiting while nothing is stored", async () => {
        const store = replacedAfter(expired(), 1, Option.none());

        expect(
          Exit.findErrorOption(await validToken(store, fakeExchange(INVALID_GRANT), 1000)),
        ).toStrictEqual(SESSION_EXPIRED);
        expect(store.sessionReads).toStrictEqual([0, 0, 25, 75, 175]);
      });

      test.each([
        [
          "fails",
          Effect.fail(
            new CredentialStoreError({ path: "/x/credentials", cause: new Error("EACCES") }),
          ),
        ],
        ["dies", Effect.die(new Error("keyring crashed"))],
      ])("cleans up and fails when re-reading the store %s", async (_, reread) => {
        const value = expired();
        const reads = { count: 0 };
        const deletes = { count: 0 };
        const store = Layer.succeed(
          CredentialStore,
          CredentialStore.of({
            read: Effect.die("not used"),
            session: Effect.suspend(() =>
              reads.count++ === 0 ? Effect.succeed(Option.some(value)) : reread,
            ),
            store: () => Effect.die("not used"),
            delete: Effect.sync(() => {
              deletes.count++;
            }),
          }),
        );

        expect(
          Exit.findErrorOption(
            await validToken({ layer: store }, fakeExchange(INVALID_GRANT), 1000),
          ),
        ).toStrictEqual(SESSION_EXPIRED);
        expect(reads.count).toBe(2);
        expect(deletes.count).toBe(1);
        expect(captured.err).toContain(
          "credentials: recovery from invalid_grant failed, cleaning up",
        );
      });

      test.each([
        [401, '{"error":"invalid_grant"}'],
        [400, "Invalid_Grant: token revoked"],
      ])("a %d whose body names invalid_grant counts", async (status, body) => {
        const store = holding(expired());

        await validToken(store, fakeExchange(refused(status, body)), 1000);

        expect(store.deletes.count).toBe(1);
      });
    });

    describe("refused for any other 4xx", () => {
      test.each([
        [401, '{"error":"invalid_client"}'],
        [400, '{"error":"invalid_request"}'],
        [403, '{"error":"invalid_grant"}'],
        [404, "not found"],
      ])("%d %s fails with session_expired and leaves the store alone", async (status, body) => {
        const store = holding(expired());

        expect(
          Exit.findErrorOption(await validToken(store, fakeExchange(refused(status, body)))),
        ).toStrictEqual(SESSION_EXPIRED);
        expect(store.sessionReads).toStrictEqual([0]);
        expect(store.deletes.count).toBe(0);
        expect(store.stored).toStrictEqual([]);
        expect(captured.err).toContain(
          `credentials: refresh refused, treating session as expired (${body})`,
        );
      });
    });

    test.each([
      [
        "a 429",
        new TokenExchangeError({
          operation: "refresh",
          reason: { _tag: "Refused", status: 429, body: "" },
        }),
      ],
      [
        "a 5xx",
        new TokenExchangeError({
          operation: "refresh",
          reason: { _tag: "Refused", status: 502, body: "" },
        }),
      ],
      [
        "a failed request",
        new TokenExchangeError({ operation: "refresh", reason: { _tag: "Failed", cause: "down" } }),
      ],
      [
        "no refresh token",
        new TokenExchangeError({ operation: "refresh", reason: { _tag: "MissingRefreshToken" } }),
      ],
    ])("refused with %s propagates the TokenExchangeError", async (_, failure) => {
      const store = holding(expired());

      expect(
        Exit.findErrorOption(await validToken(store, fakeExchange(Effect.fail(failure)))),
      ).toStrictEqual(Option.some(failure));
      expect(store.deletes.count).toBe(0);
      expect(store.stored).toStrictEqual([]);
    });

    describe("read by concurrent callers", () => {
      test("is refreshed once and both get the new token", async () => {
        const store = holding(expired());
        const exchange = fakeExchange(Effect.delay(Effect.succeed(REFRESHED), "10 millis"));

        expect(await validTokenTwice(store, exchange, { advanceMs: 10 })).toStrictEqual([
          Exit.succeed(Option.some("oat_2")),
          Exit.succeed(Option.some("oat_2")),
        ]);
        expect(exchange.redeemed).toStrictEqual(["ort_1"]);
        expect(store.stored).toHaveLength(1);
      });

      test("is refreshed again after a shared refresh fails", async () => {
        const store = holding(expired());
        const failure = new TokenExchangeError({
          operation: "refresh",
          reason: { _tag: "Failed", cause: "down" },
        });
        const calls = { count: 0 };
        const exchange = fakeExchange(
          Effect.suspend(() =>
            calls.count++ === 0 ? Effect.fail(failure) : Effect.succeed(REFRESHED),
          ),
        );

        const [first, second] = await validTokenTwice(store, exchange, { concurrency: 1 });

        expect(Exit.findErrorOption(first)).toStrictEqual(Option.some(failure));
        expect(second).toStrictEqual(Exit.succeed(Option.some("oat_2")));
        expect(exchange.redeemed).toStrictEqual(["ort_1", "ort_1"]);
      });

      test("share the recovery from invalid_grant when another process refreshed", async () => {
        const newer = session({ accessToken: "oat_sibling", refreshToken: "ort_sibling" });
        const store = replacedAfter(expired(), 10, Option.some(newer));
        const exchange = fakeExchange(Effect.delay(INVALID_GRANT, "10 millis"));

        expect(await validTokenTwice(store, exchange, { advanceMs: 1000 })).toStrictEqual([
          Exit.succeed(Option.some("oat_sibling")),
          Exit.succeed(Option.some("oat_sibling")),
        ]);
        expect(exchange.redeemed).toStrictEqual(["ort_1"]);
        expect(store.deletes.count).toBe(0);
      });
    });
  });
});

/**
 * Run `use` against a Session over `store`, with the test clock at {@link NOW}.
 */
const withSession = <A, E>(
  store: { layer: Layer.Layer<CredentialStore> },
  use: (session: Session["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      return yield* use(yield* Session);
    }).pipe(
      Effect.provide(
        Session.layer.pipe(
          Layer.provide(Layer.mergeAll(store.layer, unusedExchange.layer, Log.layer)),
        ),
      ),
      Effect.provide(TestClock.layer()),
    ),
  );

describe("Session", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    setLogLevel("info");
  });

  test("persist stores the token response as a session expiring after expires_in", async () => {
    const store = fakeStore(() => ({ raw: Option.none(), session: Option.none() }));

    const exit = await withSession(store, (s) =>
      s.persist({
        access_token: "oat_new",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "ort_new",
      }),
    );

    expect(exit).toStrictEqual(Exit.void);
    expect(store.stored).toStrictEqual([
      {
        accessToken: "oat_new",
        refreshToken: "ort_new",
        expiresAt: NOW + 3_600_000,
        tokenType: "Bearer",
      },
    ]);
  });

  test("persist surfaces a store that refuses the write", async () => {
    const failure = new CredentialStoreError({ path: "/clerk/credentials", cause: "EACCES" });
    const store = fakeStore(() => ({ raw: Option.none(), session: Option.none() }), failure);

    const exit = await withSession(store, (s) =>
      s.persist({ access_token: "a", token_type: "Bearer", expires_in: 1, refresh_token: "r" }),
    );

    expect(Exit.findErrorOption(exit)).toStrictEqual(Option.some(failure));
  });

  test("snapshotForRevocation returns the stored session", async () => {
    expect(await withSession(holding(session()), (s) => s.snapshotForRevocation)).toStrictEqual(
      Exit.succeed(Option.some(session())),
    );
  });

  test("snapshotForRevocation reads an unreadable store as nothing to revoke", async () => {
    setLogLevel("debug");
    const store = {
      layer: Layer.succeed(
        CredentialStore,
        CredentialStore.of({
          read: Effect.die("not used"),
          session: Effect.fail(
            new CredentialStoreError({ path: "/clerk/credentials", cause: new Error("EACCES") }),
          ),
          store: () => Effect.die("not used"),
          delete: Effect.die("not used"),
        }),
      ),
    };

    expect(await withSession(store, (s) => s.snapshotForRevocation)).toStrictEqual(
      Exit.succeed(Option.none()),
    );
    expect(captured.err).toContain("credentials: could not read outgoing session — EACCES");
  });
});

describe("Credentials presence checks", () => {
  /**
   * Run `select` against `Credentials` over the real service graph, with the
   * keyring holding `keychain` and the environment set to `env`.
   */
  const check = (
    select: (credentials: Credentials["Service"]) => Effect.Effect<boolean, unknown>,
    {
      keychain = {},
      env = {},
    }: { keychain?: Record<string, string>; env?: Record<string, string> },
  ) =>
    Effect.runPromise(
      Credentials.use(select).pipe(
        Effect.provide(makeMainLayer(fakePlatform({ keychain, env }).layer)),
      ),
    );

  const STORED = { [SESSION_KEYCHAIN_KEY]: storedSession() };
  const API_KEY = { CLERK_PLATFORM_API_KEY: "ak_test" };

  interface PresenceCase {
    readonly name: string;
    readonly keychain: Record<string, string>;
    readonly env?: Record<string, string>;
    readonly expected: boolean;
  }

  test.each<PresenceCase>([
    { name: "a stored session", keychain: STORED, expected: true },
    {
      name: "a stored value that isn't a session",
      keychain: { [SESSION_KEYCHAIN_KEY]: "raw" },
      expected: true,
    },
    { name: "nothing stored", keychain: {}, expected: false },
  ])("hasStoredCredentials with $name is $expected", async ({ keychain, expected }) => {
    expect(await check((c) => c.hasStoredCredentials, { keychain })).toBe(expected);
  });

  test("hasStoredCredentials ignores CLERK_PLATFORM_API_KEY", async () => {
    expect(await check((c) => c.hasStoredCredentials, { env: API_KEY })).toBe(false);
  });

  test.each<PresenceCase>([
    { name: "a platform API key", keychain: {}, env: API_KEY, expected: true },
    { name: "a stored session", keychain: STORED, env: {}, expected: true },
    {
      name: "an empty platform API key",
      keychain: {},
      env: { CLERK_PLATFORM_API_KEY: "" },
      expected: false,
    },
    { name: "neither", keychain: {}, env: {}, expected: false },
  ])("hasAccountCredentials with $name is $expected", async ({ keychain, env, expected }) => {
    expect(await check((c) => c.hasAccountCredentials, { keychain, env })).toBe(expected);
  });
});
