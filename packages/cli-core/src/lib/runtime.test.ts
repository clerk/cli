import { describe, expect, it, onTestFinished } from "@effect/vitest";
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
import { forceMode } from "../test/lib/effect.ts";

class Greeting extends Context.Service<Greeting, { readonly text: string }>()(
  "clerk-cli/test/Greeting",
) {}

const GreetingLayer = Layer.succeed(Greeting, Greeting.of({ text: "hi" }));

// `runCliEffect` is the promise boundary Commander actions call, so these
// tests drive it as a promise.
describe("runCliEffect", () => {
  it("resolves with the program's value using the provided layer", async () => {
    const value = await runCliEffect(
      Effect.gen(function* () {
        return (yield* Greeting).text;
      }),
      GreetingLayer,
    );

    expect(value).toBe("hi");
  });

  it("rejects with the failure a tagged error reports", async () => {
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

  it("rejects with an auth_required failure for AuthRequiredError", async () => {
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

  it("a Ctrl-C interrupts the running program and runs its finalizers", async () => {
    // The abort latches in the Effect-free `startup/signals.ts`.
    onTestFinished(_resetInterruptState);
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
  // The program's own scope closes before the test asserts on what it left
  // behind (stopped servers, closed sockets).
  const run = <A, E>(
    platform: ReturnType<typeof fakePlatform>,
    program: Effect.Effect<A, E, MainServices | Scope.Scope>,
  ) => Effect.scoped(program).pipe(Effect.provide(makeMainLayer(platform.layer)));

  it.effect("runs processes through the platform's spawner", () =>
    Effect.gen(function* () {
      const platform = fakePlatform({
        spawn: ({ command }) => (command === "git" ? { stdout: "main\n" } : undefined),
      });

      const output = yield* run(
        platform,
        Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
          spawner.string(ChildProcess.make("git", ["branch", "--show-current"])),
        ),
      );

      expect(output).toBe("main\n");
      expect(platform.spawned).toEqual([{ command: "git", args: ["branch", "--show-current"] }]);
    }),
  );

  it.effect("serves requests delivered to the platform's HTTP server until its scope closes", () =>
    Effect.gen(function* () {
      const platform = fakePlatform();

      const body = yield* run(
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
    }),
  );

  it.effect("answers prompts from the platform's script", () =>
    Effect.gen(function* () {
      // Agent mode refuses to prompt; the test may run under an agent.
      yield* forceMode("human");
      const platform = fakePlatform({ confirms: [false] });

      const answer = yield* run(
        platform,
        Effect.flatMap(Prompts, (prompts) => prompts.confirm({ message: "Re-authenticate?" })),
      );

      expect(answer).toBe(false);
      expect(platform.prompted).toEqual(["Re-authenticate?"]);
    }),
  );

  it.effect("opens WebSockets the platform scripts from the server's side", () =>
    Effect.gen(function* () {
      const platform = fakePlatform();

      const result = yield* run(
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
    }),
  );

  it.effect("closes a scripted WebSocket normally when its scope closes", () =>
    Effect.gen(function* () {
      const platform = fakePlatform();

      yield* run(
        platform,
        Effect.flatMap(WebSocketClient, (client) => client.connect("wss://relay.test/")),
      );

      expect(platform.webSockets).toMatchObject([{ isClosed: true, closedByClient: 1000 }]);
    }),
  );

  it.effect("fails scripted WebSocket connects and pings", () =>
    Effect.gen(function* () {
      const platform = fakePlatform({ webSocketOpens: (_url, attempt) => attempt > 0 });

      const outcome = yield* run(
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
    }),
  );

  it.effect("picks from the platform's scripted selects", () =>
    Effect.gen(function* () {
      yield* forceMode("human");
      const platform = fakePlatform({ selects: ["staging"] });

      const answer = yield* run(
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
    }),
  );

  // Live, so the 0 comes from the platform's clock rather than the TestClock.
  it.live("reads time from the platform's clock", () =>
    Effect.gen(function* () {
      expect(yield* run(fakePlatform(), Clock.currentTimeMillis)).toBe(0);
    }),
  );
});
