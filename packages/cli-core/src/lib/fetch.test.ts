import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Fiber, Layer } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { _resetMode, setMode } from "../startup/mode.ts";
import { _resetAgentHostStateProbe } from "../startup/host-execution.ts";
import { HostCapability } from "./host-execution.ts";
import { setLogLevel } from "../startup/log.ts";
import { Log } from "./log.ts";
import { ClerkHttpClient } from "./fetch.ts";
import { UserAgent } from "./user-agent.ts";

const USER_AGENT = "Clerk-CLI/0.0.0-test (Bun/1.0.0; linux-x64)";

type Seen = { url: string; method: string; headers: Record<string, string>; signal: AbortSignal };

function fakeClient(
  respond: (seen: Seen) => Effect.Effect<Response, HttpClientError.HttpClientError>,
) {
  const seen: Seen[] = [];
  const userAgentComputed = { count: 0 };
  const client = HttpClient.make((request, url, signal) => {
    const entry = { url: url.toString(), method: request.method, headers: request.headers, signal };
    seen.push(entry);
    return Effect.map(respond(entry), (response) => HttpClientResponse.fromWeb(request, response));
  });
  const userAgent = Layer.effect(
    UserAgent,
    Effect.map(Effect.cached(Effect.sync(() => (userAgentComputed.count++, USER_AGENT))), (value) =>
      UserAgent.of({ forTag: () => value }),
    ),
  );
  const layer = ClerkHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(userAgent),
    Layer.provide(HostCapability.layer),
    Layer.provide(Log.layer),
  );
  return { seen, layer, userAgentComputed };
}

const URL_ = "https://api.clerk.com/v1/platform/applications";

describe("ClerkHttpClient", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    setLogLevel("info");
    _resetAgentHostStateProbe();
    _resetMode();
  });

  test("sends the User-Agent, computed once for every request", async () => {
    const { seen, layer, userAgentComputed } = fakeClient(() => Effect.succeed(new Response("[]")));

    await Effect.runPromise(
      Effect.gen(function* () {
        const http = yield* ClerkHttpClient;
        yield* http.client("plapi").execute(HttpClientRequest.get(URL_));
        yield* http.client("oauth").execute(HttpClientRequest.get(URL_));
      }).pipe(Effect.provide(layer)),
    );

    expect(seen.map((request) => request.headers["user-agent"])).toStrictEqual([
      USER_AGENT,
      USER_AGENT,
    ]);
    expect(userAgentComputed.count).toBe(1);
  });

  test("keeps a User-Agent the caller set", async () => {
    const { seen, layer } = fakeClient(() => Effect.succeed(new Response("[]")));

    await Effect.runPromise(
      Effect.gen(function* () {
        const http = yield* ClerkHttpClient;
        yield* http
          .client("plapi")
          .execute(
            HttpClientRequest.get(URL_).pipe(HttpClientRequest.setHeader("User-Agent", "custom")),
          );
      }).pipe(Effect.provide(layer)),
    );

    expect(seen[0]!.headers["user-agent"]).toBe("custom");
  });

  test("a failed connection is observed for sandbox hints and propagates unchanged", async () => {
    setMode("agent");
    const error = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: HttpClientRequest.get(URL_),
        cause: new Error("EPERM: operation not permitted"),
      }),
    });
    const { layer } = fakeClient(() => Effect.fail(error));

    const failure = await Effect.runPromise(
      Effect.flip(
        Effect.gen(function* () {
          const http = yield* ClerkHttpClient;
          yield* http.client("plapi").execute(HttpClientRequest.get(URL_));
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(failure).toBe(error);
    expect(captured.err).toContain("possible sandboxed run");
  });

  test("logs the request line under the caller's tag", async () => {
    setLogLevel("debug");
    const { layer } = fakeClient(() => Effect.succeed(new Response("[]")));

    await Effect.runPromise(
      Effect.gen(function* () {
        const http = yield* ClerkHttpClient;
        yield* http.client("plapi").execute(HttpClientRequest.get(URL_));
      }).pipe(Effect.provide(layer)),
    );

    expect(captured.err).toContain(`plapi: GET ${URL_}`);
    expect(captured.err).not.toContain("plapi: 200");
  });

  test("logs status and body on a non-ok response and leaves the body readable", async () => {
    setLogLevel("debug");
    const { layer } = fakeClient(() =>
      Effect.succeed(new Response('{"errors":[{"message":"nope"}]}', { status: 401 })),
    );

    const body = await Effect.runPromise(
      Effect.gen(function* () {
        const http = yield* ClerkHttpClient;
        const response = yield* http.client("plapi").execute(HttpClientRequest.get(URL_));
        return yield* response.text;
      }).pipe(Effect.provide(layer)),
    );

    expect(captured.err).toContain(`plapi: 401 GET ${URL_} — {"errors":[{"message":"nope"}]}`);
    expect(body).toBe('{"errors":[{"message":"nope"}]}');
  });

  test("does not add trace propagation headers", async () => {
    const { seen, layer } = fakeClient(() => Effect.succeed(new Response("[]")));

    await Effect.runPromise(
      Effect.gen(function* () {
        const http = yield* ClerkHttpClient;
        yield* http.client("plapi").execute(HttpClientRequest.get(URL_));
      }).pipe(Effect.provide(layer)),
    );

    expect(Object.keys(seen[0]!.headers)).not.toContain("traceparent");
    expect(Object.keys(seen[0]!.headers)).not.toContain("b3");
  });

  test("interrupting the effect aborts the in-flight request", async () => {
    const { seen, layer } = fakeClient(() => Effect.never);

    const fiber = Effect.runFork(
      Effect.gen(function* () {
        const http = yield* ClerkHttpClient;
        yield* http.client("plapi").execute(HttpClientRequest.get(URL_));
      }).pipe(Effect.provide(layer)),
    );
    await Effect.runPromise(Effect.yieldNow);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.signal.aborted).toBe(false);

    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(seen[0]!.signal.aborted).toBe(true);
  });
});
