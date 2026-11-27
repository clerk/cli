import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { fakePlatform, type FakePlatformOptions, failureOf } from "../test/lib/platform.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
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
import { setLogLevel } from "../startup/log.ts";
import { Log } from "./log.ts";
import { _resetInterruptState, beginInterrupt } from "../startup/signals.ts";

const STATE = "state_1";

/**
 * Start a callback server over the fake platform, run `drive` against it, and
 * close the scope. Resolves with the callback's exit and the platform.
 */
async function withServer(
  drive: (
    listener: CallbackListener,
    platform: ReturnType<typeof fakePlatform>,
  ) => Effect.Effect<void>,
  options: FakePlatformOptions = {},
) {
  const platform = fakePlatform(options);
  const exit = await Effect.runPromiseExit(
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
}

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
  const captured = useCaptureLog();

  afterEach(() => {
    setLogLevel("info");
  });

  // RFC 8252 §7.3: the loopback IP literal, on whatever port the OS assigned.
  test("binds the loopback IP literal on an ephemeral port", async () => {
    let port = 0;
    const { platform } = await withServer((listener, platform) =>
      Effect.andThen(
        Effect.sync(() => {
          port = listener.port;
        }),
        deliver(platform, `code=c&state=${STATE}`),
      ),
    );

    expect(platform.servers).toMatchObject([{ hostname: "127.0.0.1", port: 49152 }]);
    expect(port).toBe(49152);
  });

  test("a valid callback resolves with the code and shows the success page", async () => {
    const browser = respond(`code=code_1&state=${STATE}`);

    const { exit } = await withServer(browser.drive);

    expect(exit).toStrictEqual(Exit.succeed({ code: "code_1" }));
    expect(browser.seen.response?.status).toBe(200);
    expect(browser.seen.response?.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await browser.seen.response?.text()).toContain("You may close this window.");
  });

  test("a mismatched state is rejected with a 400 page", async () => {
    const browser = respond("code=code_1&state=forged");

    const { exit } = await withServer(browser.drive);

    expect(failureOf(exit)).toStrictEqual(
      new AuthCallbackError({ reason: { _tag: "StateMismatch" } }),
    );
    expect(browser.seen.response?.status).toBe(400);
    expect(await browser.seen.response?.text()).toContain("Invalid state parameter.");
  });

  test("a callback without a code is rejected with a 400 page", async () => {
    const browser = respond(`state=${STATE}`);

    const { exit } = await withServer(browser.drive);

    expect(failureOf(exit)).toStrictEqual(
      new AuthCallbackError({ reason: { _tag: "MissingCode" } }),
    );
    expect(browser.seen.response?.status).toBe(400);
    expect(await browser.seen.response?.text()).toContain("No authorization code received.");
  });

  test("a provider error is rejected with its description on the error page", async () => {
    const browser = respond(
      `error=access_denied&error_description=${encodeURIComponent("User <denied>")}&state=${STATE}`,
    );

    const { exit } = await withServer(browser.drive);

    expect(failureOf(exit)).toStrictEqual(
      new AuthCallbackError({ reason: { _tag: "Denied", description: "User <denied>" } }),
    );
    const page = await browser.seen.response?.text();
    expect(page).toContain("Authentication failed");
    expect(page).toContain("User &lt;denied&gt;");
  });

  test("a provider error without a description reports the error code", async () => {
    const { exit } = await withServer(respond(`error=access_denied&state=${STATE}`).drive);

    expect(failureOf(exit)).toStrictEqual(
      new AuthCallbackError({ reason: { _tag: "Denied", description: "access_denied" } }),
    );
  });

  test("any other path answers with the waiting message", async () => {
    const browser = respond("", "/");

    await withServer((listener, platform) =>
      Effect.andThen(browser.drive(listener, platform), deliver(platform, `code=c&state=${STATE}`)),
    );

    expect(await browser.seen.response?.text()).toBe("Clerk CLI is waiting for authentication...");
  });

  test("the wait times out on the Effect clock with the auth_timeout code", async () => {
    setLogLevel("debug");

    const { exit } = await withServer(() => TestClock.adjust(AUTH_TIMEOUT_MS));

    const failure = failureOf(exit);
    expect(failure).toStrictEqual(new AuthCallbackError({ reason: { _tag: "Timeout" } }));
    expect(toFailure(failure)).toMatchObject({ code: ERROR_CODE.AUTH_TIMEOUT });
    expect(captured.err).toContain(`auth-server: timed out after ${AUTH_TIMEOUT_MS}ms`);
  });

  // Waiting on the person in the browser: Ctrl-C then is a clean exit, as
  // `whileAwaitingUser` makes it for the legacy server.
  test("Ctrl-C during the wait settles on a clean exit", async () => {
    let code: number | undefined;
    try {
      await withServer((_, platform) =>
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
    } finally {
      _resetInterruptState();
    }

    expect(code).toBe(EXIT_CODE.SUCCESS);
  });

  test("the server stops when the scope closes", async () => {
    const { platform } = await withServer(respond(`code=c&state=${STATE}`).drive);

    expect(platform.servers).toMatchObject([{ stopped: true }]);
  });

  test("a refused bind fails with the callback_bind_failed code", async () => {
    setLogLevel("debug");
    const platform = fakePlatform({ listenError: new Error("EPERM: operation not permitted") });

    const exit = await Effect.runPromiseExit(
      Effect.scoped(Effect.flatMap(AuthCallbackServer, (server) => server.start(STATE))).pipe(
        Effect.provide(AuthCallbackServer.layer.pipe(Layer.provide(platform.layer))),
      ),
    );

    expect(toFailure(failureOf(exit))).toMatchObject({
      code: ERROR_CODE.CALLBACK_BIND_FAILED,
      message: "Could not start the local sign-in callback server: EPERM: operation not permitted",
    });
    expect(platform.hostCapabilityCalls).toMatchObject([
      { capability: "listen", details: { operation: "listen", target: "127.0.0.1:0" } },
    ]);
    expect(captured.err).toContain("auth-server: bind failed — Error: EPERM");
  });

  test("a bind that yields no IP port fails with the callback_bind_failed code", async () => {
    const platform = fakePlatform({ listenUnixPath: "/tmp/clerk-auth.sock" });

    const exit = await Effect.runPromiseExit(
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
  });

  test("--verbose names the address it listens on", async () => {
    setLogLevel("debug");

    await withServer(respond(`code=c&state=${STATE}`).drive);

    expect(captured.err).toContain("auth-server: listening on 127.0.0.1:49152 for /callback");
    expect(captured.err).toContain("auth-server: callback received with valid code and state");
  });
});

// Over Bun's real HTTP server: the port is a real ephemeral loopback port, and
// closing the scope frees it.
describe("AuthCallbackServer over Bun", () => {
  useCaptureLog();

  test("serves the callback on a real loopback port and frees it when the scope closes", async () => {
    let url = "";
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const listener = yield* (yield* AuthCallbackServer).start(STATE);
          url = `http://127.0.0.1:${listener.port}/callback?code=live&state=${STATE}`;
          const response = yield* Effect.promise(() => fetch(url));
          return { status: response.status, callback: yield* listener.callback };
        }),
      ).pipe(
        Effect.provide(
          AuthCallbackServer.layer.pipe(
            Layer.provide(
              Layer.mergeAll(HttpServerFactory.layer, fakeHostCapability().layer, Log.layer),
            ),
          ),
        ),
      ),
    );

    expect(result).toStrictEqual({ status: 200, callback: { code: "live" } });
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/callback/);
    await expect(fetch(url)).rejects.toThrow();
  });

  test("still answers the browser when the scope closes as soon as the code arrives", async () => {
    let browser: Promise<Response> | undefined;
    const callback = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const listener = yield* (yield* AuthCallbackServer).start(STATE);
          browser = fetch(`http://127.0.0.1:${listener.port}/callback?code=live&state=${STATE}`);
          return yield* listener.callback;
        }),
      ).pipe(
        Effect.provide(
          AuthCallbackServer.layer.pipe(
            Layer.provide(
              Layer.mergeAll(HttpServerFactory.layer, fakeHostCapability().layer, Log.layer),
            ),
          ),
        ),
      ),
    );

    const response = await browser!;
    expect(callback).toStrictEqual({ code: "live" });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<html");
  });
});

// The paste-back prompt checks a pasted URL with this too, so it passes
// exactly the checks the loopback redirect does.
describe("parseCallback", () => {
  const callback = (query: string) => new URL(`http://127.0.0.1:54321/callback?${query}`);

  test("returns the code when the state matches", () => {
    expect(parseCallback(callback(`code=abc&state=${STATE}`), STATE)).toStrictEqual({
      ok: true,
      code: "abc",
    });
  });

  test.each([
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
