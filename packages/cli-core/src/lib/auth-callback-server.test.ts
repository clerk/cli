import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { fakePlatform, type FakePlatformOptions, failureOf } from "../test/lib/platform.ts";
import { captureLog, withLogLevel } from "../test/lib/effect.ts";
import {
  AuthCallbackServer,
  type CallbackListener,
  parseCallback,
} from "./auth-callback-server.ts";
import { AUTH_TIMEOUT_MS } from "../startup/constants.ts";
import { ERROR_CODE, EXIT_CODE } from "../startup/errors.ts";
import { AuthCallbackError, toFailure } from "./errors.ts";
import { fakeHostCapability } from "../test/lib/host-capability.ts";
import { HttpServerFactory } from "./http-server.ts";
import { Log } from "./log.ts";
import { _resetInterruptState, beginInterrupt } from "../startup/signals.ts";

const STATE = "state_1";

/**
 * Start a callback server over the fake platform, run `drive` against it, and
 * close the scope. Succeeds with the callback's exit and the platform.
 */
const withServer = (
  drive: (
    listener: CallbackListener,
    platform: ReturnType<typeof fakePlatform>,
  ) => Effect.Effect<void>,
  options: FakePlatformOptions = {},
) =>
  Effect.gen(function* () {
    const platform = fakePlatform(options);
    const exit = yield* Effect.exit(
      Effect.scoped(
        Effect.gen(function* () {
          const listener = yield* (yield* AuthCallbackServer).start(STATE);
          const waiting = yield* Effect.forkChild(listener.callback);
          yield* drive(listener, platform);
          return yield* Fiber.join(waiting);
        }),
      ).pipe(Effect.provide(AuthCallbackServer.layer.pipe(Layer.provideMerge(platform.layer)))),
    );
    return { exit, platform };
  });

const deliver = (platform: ReturnType<typeof fakePlatform>, query: string, path = "/callback") =>
  Effect.promise(() => platform.deliver(new Request(`http://127.0.0.1:49152${path}?${query}`)));

/**
 * Deliver `query` and keep the browser's response for assertions.
 */
const respond = (query: string, path?: string) => {
  const seen: { response?: Response } = {};
  return {
    seen,
    drive: (_: CallbackListener, platform: ReturnType<typeof fakePlatform>) =>
      Effect.map(deliver(platform, query, path), (response) => {
        seen.response = response;
      }),
  };
};

describe("AuthCallbackServer", () => {
  // RFC 8252 §7.3: the loopback IP literal, on whatever port the OS assigned.
  it.effect("binds the loopback IP literal on an ephemeral port", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let port = 0;
      const { platform } = yield* withServer((listener, platform) =>
        Effect.andThen(
          Effect.sync(() => {
            port = listener.port;
          }),
          deliver(platform, `code=c&state=${STATE}`),
        ),
      );

      expect(platform.servers).toMatchObject([{ hostname: "127.0.0.1", port: 49152 }]);
      expect(port).toBe(49152);
    }),
  );

  it.effect("a valid callback resolves with the code and shows the success page", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const browser = respond(`code=code_1&state=${STATE}`);

      const { exit } = yield* withServer(browser.drive);

      expect(exit).toStrictEqual(Exit.succeed({ code: "code_1" }));
      expect(browser.seen.response?.status).toBe(200);
      expect(browser.seen.response?.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(yield* Effect.promise(async () => browser.seen.response?.text())).toContain(
        "You may close this window.",
      );
    }),
  );

  it.effect("a mismatched state is rejected with a 400 page", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const browser = respond("code=code_1&state=forged");

      const { exit } = yield* withServer(browser.drive);

      expect(failureOf(exit)).toStrictEqual(
        new AuthCallbackError({ reason: { _tag: "StateMismatch" } }),
      );
      expect(browser.seen.response?.status).toBe(400);
      expect(yield* Effect.promise(async () => browser.seen.response?.text())).toContain(
        "Invalid state parameter.",
      );
    }),
  );

  it.effect("a callback without a code is rejected with a 400 page", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const browser = respond(`state=${STATE}`);

      const { exit } = yield* withServer(browser.drive);

      expect(failureOf(exit)).toStrictEqual(
        new AuthCallbackError({ reason: { _tag: "MissingCode" } }),
      );
      expect(browser.seen.response?.status).toBe(400);
      expect(yield* Effect.promise(async () => browser.seen.response?.text())).toContain(
        "No authorization code received.",
      );
    }),
  );

  it.effect("a provider error is rejected with its description on the error page", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const browser = respond(
        `error=access_denied&error_description=${encodeURIComponent("User <denied>")}&state=${STATE}`,
      );

      const { exit } = yield* withServer(browser.drive);

      expect(failureOf(exit)).toStrictEqual(
        new AuthCallbackError({ reason: { _tag: "Denied", description: "User <denied>" } }),
      );
      const page = yield* Effect.promise(async () => browser.seen.response?.text());
      expect(page).toContain("Authentication failed");
      expect(page).toContain("User &lt;denied&gt;");
    }),
  );

  it.effect("a provider error without a description reports the error code", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit } = yield* withServer(respond(`error=access_denied&state=${STATE}`).drive);

      expect(failureOf(exit)).toStrictEqual(
        new AuthCallbackError({ reason: { _tag: "Denied", description: "access_denied" } }),
      );
    }),
  );

  it.effect("any other path answers with the waiting message", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const browser = respond("", "/");

      yield* withServer((listener, platform) =>
        Effect.andThen(
          browser.drive(listener, platform),
          deliver(platform, `code=c&state=${STATE}`),
        ),
      );

      expect(yield* Effect.promise(async () => browser.seen.response?.text())).toBe(
        "Clerk CLI is waiting for authentication...",
      );
    }),
  );

  it.effect("the wait times out on the Effect clock with the auth_timeout code", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("debug");

      const { exit } = yield* withServer(() => TestClock.adjust(AUTH_TIMEOUT_MS));

      const failure = failureOf(exit);
      expect(failure).toStrictEqual(new AuthCallbackError({ reason: { _tag: "Timeout" } }));
      expect(toFailure(failure)).toMatchObject({ code: ERROR_CODE.AUTH_TIMEOUT });
      expect(captured.err).toContain(`auth-server: timed out after ${AUTH_TIMEOUT_MS}ms`);
    }),
  );

  // Waiting on the person in the browser: Ctrl-C then is a clean exit, as
  // `whileAwaitingUser` makes it for the legacy server.
  it.effect("Ctrl-C during the wait settles on a clean exit", () =>
    Effect.gen(function* () {
      yield* captureLog;
      yield* Effect.addFinalizer(() => Effect.sync(_resetInterruptState));
      let code: number | undefined;
      yield* withServer((_, platform) =>
        Effect.andThen(
          // Once the forked wait has started.
          Effect.andThen(
            Effect.yieldNow,
            Effect.sync(() => {
              code = beginInterrupt();
            }),
          ),
          deliver(platform, `code=c&state=${STATE}`),
        ),
      );

      expect(code).toBe(EXIT_CODE.SUCCESS);
    }),
  );

  it.effect("the server stops when the scope closes", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { platform } = yield* withServer(respond(`code=c&state=${STATE}`).drive);

      expect(platform.servers).toMatchObject([{ stopped: true }]);
    }),
  );

  it.effect("a refused bind fails with the callback_bind_failed code", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("debug");
      const platform = fakePlatform({ listenError: new Error("EPERM: operation not permitted") });

      const exit = yield* Effect.exit(
        Effect.scoped(Effect.flatMap(AuthCallbackServer, (server) => server.start(STATE))).pipe(
          Effect.provide(AuthCallbackServer.layer.pipe(Layer.provide(platform.layer))),
        ),
      );

      expect(toFailure(failureOf(exit))).toMatchObject({
        code: ERROR_CODE.CALLBACK_BIND_FAILED,
        message:
          "Could not start the local sign-in callback server: EPERM: operation not permitted",
      });
      expect(platform.hostCapabilityCalls).toMatchObject([
        { capability: "listen", details: { operation: "listen", target: "127.0.0.1:0" } },
      ]);
      expect(captured.err).toContain("auth-server: bind failed — Error: EPERM");
    }),
  );

  it.effect("a bind that yields no IP port fails with the callback_bind_failed code", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = fakePlatform({ listenUnixPath: "/tmp/clerk-auth.sock" });

      const exit = yield* Effect.exit(
        Effect.scoped(Effect.flatMap(AuthCallbackServer, (server) => server.start(STATE))).pipe(
          Effect.provide(AuthCallbackServer.layer.pipe(Layer.provide(platform.layer))),
        ),
      );

      expect(failureOf(exit)).toMatchObject({ reason: { _tag: "ListenFailed" } });
      expect(toFailure(failureOf(exit))).toMatchObject({
        code: ERROR_CODE.CALLBACK_BIND_FAILED,
        message:
          "Could not start the local sign-in callback server: the server did not bind an IP port",
      });
    }),
  );

  it.effect("--verbose names the address it listens on", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("debug");

      yield* withServer(respond(`code=c&state=${STATE}`).drive);

      expect(captured.err).toContain("auth-server: listening on 127.0.0.1:49152 for /callback");
      expect(captured.err).toContain("auth-server: callback received with valid code and state");
    }),
  );
});

// Over Bun's real HTTP server: the port is a real ephemeral loopback port, and
// closing the scope frees it.
const liveServer = AuthCallbackServer.layer.pipe(
  Layer.provide(Layer.mergeAll(HttpServerFactory.layer, fakeHostCapability().layer, Log.layer)),
);

describe("AuthCallbackServer over Bun", () => {
  it.live("serves the callback on a real loopback port and frees it when the scope closes", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let url = "";
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const listener = yield* (yield* AuthCallbackServer).start(STATE);
          url = `http://127.0.0.1:${listener.port}/callback?code=live&state=${STATE}`;
          const response = yield* Effect.promise(() => fetch(url));
          return { status: response.status, callback: yield* listener.callback };
        }),
      ).pipe(Effect.provide(liveServer));

      expect(result).toStrictEqual({ status: 200, callback: { code: "live" } });
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/callback/);
      yield* Effect.promise(() => expect(fetch(url)).rejects.toThrow());
    }),
  );

  it.live("still answers the browser when the scope closes as soon as the code arrives", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let browser: Promise<Response> | undefined;
      const callback = yield* Effect.scoped(
        Effect.gen(function* () {
          const listener = yield* (yield* AuthCallbackServer).start(STATE);
          browser = fetch(`http://127.0.0.1:${listener.port}/callback?code=live&state=${STATE}`);
          return yield* listener.callback;
        }),
      ).pipe(Effect.provide(liveServer));

      const response = yield* Effect.promise(() => browser!);
      expect(callback).toStrictEqual({ code: "live" });
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(async () => response.text())).toContain("<html");
    }),
  );
});

// The paste-back prompt checks a pasted URL with this too, so it passes
// exactly the checks the loopback redirect does.
describe("parseCallback", () => {
  const callback = (query: string) => new URL(`http://127.0.0.1:54321/callback?${query}`);

  it("returns the code when the state matches", () => {
    expect(parseCallback(callback(`code=abc&state=${STATE}`), STATE)).toStrictEqual({
      ok: true,
      code: "abc",
    });
  });

  it.each([
    ["a state mismatch", "code=abc&state=other", "StateMismatch", 400],
    ["a missing state", "code=abc", "StateMismatch", 400],
    ["a missing code", `state=${STATE}`, "MissingCode", 400],
    ["an OAuth error", "error=access_denied", "Denied", 200],
  ])("rejects %s", (_label, query, reason, status) => {
    expect(parseCallback(callback(query), STATE)).toMatchObject({
      ok: false,
      error: { reason: { _tag: reason } },
      status,
    });
  });
});
