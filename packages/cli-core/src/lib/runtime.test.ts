import { afterEach, describe, expect, test } from "bun:test";
import { Clock, Context, Effect, Layer, type Scope, Stream } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { CommandFailure } from "../startup/failure.ts";
import { AuthRequiredError, PlapiRequestError } from "./errors.ts";
import { _resetInterruptState, abortInFlight } from "../startup/signals.ts";
import { makeMainLayer, type MainServices, runCliEffect } from "./runtime.ts";
import { HttpServerFactory } from "./http-server.ts";
import { Prompts } from "./prompts.ts";
import { WebSocketClient, WebSocketError } from "./websocket.ts";
import { fakePlatform } from "../test/lib/platform.ts";
import { _resetMode, setMode } from "../startup/mode.ts";

class Greeting extends Context.Service<Greeting, { readonly text: string }>()(
  "clerk-cli/test/Greeting",
) {}

const GreetingLayer = Layer.succeed(Greeting, Greeting.of({ text: "hi" }));

describe("runCliEffect", () => {
  afterEach(() => {
    _resetInterruptState();
  });

  test("resolves with the program's value using the provided layer", async () => {
    const value = await runCliEffect(
      Effect.gen(function* () {
        return (yield* Greeting).text;
      }),
      GreetingLayer,
    );

    expect(value).toBe("hi");
  });

  test("rejects with the failure a tagged error reports", async () => {
    const run = runCliEffect(
      Effect.fail(
        new PlapiRequestError({
          status: 500,
          body: "",
          url: "https://x",
          context: "Failed to list applications",
        }),
      ),
      GreetingLayer,
    );

    const error = await run.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CommandFailure);
    expect((error as CommandFailure).failure).toMatchObject({
      kind: "api",
      status: 500,
      context: "Failed to list applications",
    });
  });

  test("rejects with an auth_required failure for AuthRequiredError", async () => {
    const error = await runCliEffect(
      Effect.fail(new AuthRequiredError({ reason: "not_logged_in", message: undefined })),
      GreetingLayer,
    ).catch((e: unknown) => e);

    expect((error as CommandFailure).failure).toMatchObject({
      kind: "cli",
      code: "auth_required",
      message: "Not logged in. Run `clerk auth login` to authenticate",
    });
  });

  test("a Ctrl-C interrupts the running program and runs its finalizers", async () => {
    let finalized = false;
    const run = runCliEffect(
      Effect.never.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            finalized = true;
          }),
        ),
      ),
      GreetingLayer,
    );

    abortInFlight();
    const outcome = await run.then(
      () => "resolved",
      () => "rejected",
    );

    expect(outcome).toBe("rejected");
    expect(finalized).toBe(true);
  });
});

describe("makeMainLayer", () => {
  afterEach(() => {
    _resetMode();
  });

  const run = <A, E>(
    platform: ReturnType<typeof fakePlatform>,
    program: Effect.Effect<A, E, MainServices | Scope.Scope>,
  ) =>
    Effect.runPromise(Effect.scoped(program).pipe(Effect.provide(makeMainLayer(platform.layer))));

  test("runs processes through the platform's spawner", async () => {
    const platform = fakePlatform({
      spawn: ({ command }) => (command === "git" ? { stdout: "main\n" } : undefined),
    });

    const output = await run(
      platform,
      Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
        spawner.string(ChildProcess.make("git", ["branch", "--show-current"])),
      ),
    );

    expect(output).toBe("main\n");
    expect(platform.spawned).toEqual([{ command: "git", args: ["branch", "--show-current"] }]);
  });

  test("serves requests delivered to the platform's HTTP server until its scope closes", async () => {
    const platform = fakePlatform();

    const body = await run(
      platform,
      Effect.gen(function* () {
        const server = yield* (yield* HttpServerFactory).make({ hostname: "127.0.0.1", port: 0 });
        yield* server.serve(
          Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
            HttpServerResponse.text(`got ${request.url}`),
          ),
        );
        const response = yield* Effect.promise(async () =>
          platform.deliver(new Request("http://127.0.0.1/callback?code=abc")),
        );
        return yield* Effect.promise(async () => response.text());
      }),
    );

    expect(body).toBe("got /callback?code=abc");
    expect(platform.servers).toMatchObject([{ hostname: "127.0.0.1", stopped: true }]);
  });

  test("answers prompts from the platform's script", async () => {
    // Agent mode refuses to prompt; the test may run under an agent.
    setMode("human");
    const platform = fakePlatform({ confirms: [false] });

    const answer = await run(
      platform,
      Effect.flatMap(Prompts, (prompts) => prompts.confirm({ message: "Re-authenticate?" })),
    );

    expect(answer).toBe(false);
    expect(platform.prompted).toEqual(["Re-authenticate?"]);
  });

  test("opens WebSockets the platform scripts from the server's side", async () => {
    const platform = fakePlatform();

    const result = await run(
      platform,
      Effect.gen(function* () {
        const connection = yield* (yield* WebSocketClient).connect("wss://relay.test/");
        yield* connection.send("start");
        yield* connection.ping;
        const socket = platform.webSockets[0]!;
        socket.receive("first");
        socket.receive("second");
        socket.close(1008, "token in use");
        const messages = yield* Stream.runCollect(connection.messages);
        return { messages, closed: yield* connection.closed };
      }),
    );

    expect(result).toEqual({
      messages: ["first", "second"],
      closed: { code: 1008, reason: "token in use" },
    });
    expect(platform.webSockets).toMatchObject([
      { url: "wss://relay.test/", sent: ["start"], pings: 1, closedByClient: undefined },
    ]);
  });

  test("closes a scripted WebSocket normally when its scope closes", async () => {
    const platform = fakePlatform();

    await run(
      platform,
      Effect.flatMap(WebSocketClient, (client) => client.connect("wss://relay.test/")),
    );

    expect(platform.webSockets).toMatchObject([{ isClosed: true, closedByClient: 1000 }]);
  });

  test("fails scripted WebSocket connects and pings", async () => {
    const platform = fakePlatform({ webSocketOpens: (_url, attempt) => attempt > 0 });

    const outcome = await run(
      platform,
      Effect.gen(function* () {
        const client = yield* WebSocketClient;
        const refused = yield* Effect.flip(client.connect("wss://relay.test/"));
        const connection = yield* client.connect("wss://relay.test/");
        platform.webSockets[0]!.pingFails = true;
        const pingFailure = yield* Effect.flip(connection.ping);
        return [refused, pingFailure];
      }),
    );

    expect(outcome).toEqual([expect.any(WebSocketError), expect.any(WebSocketError)]);
    expect(platform.webSockets).toHaveLength(1);
  });

  test("picks from the platform's scripted selects", async () => {
    setMode("human");
    const platform = fakePlatform({ selects: ["staging"] });

    const answer = await run(
      platform,
      Effect.flatMap(Prompts, (prompts) =>
        prompts.select({
          message: "Switch to environment:",
          choices: [
            { name: "production", value: "production" },
            { name: "staging", value: "staging" },
          ],
        }),
      ),
    );

    expect(answer).toBe("staging");
    expect(platform.prompted).toEqual(["Switch to environment:"]);
  });

  test("reads time from the platform's clock", async () => {
    expect(await run(fakePlatform(), Clock.currentTimeMillis)).toBe(0);
  });
});
