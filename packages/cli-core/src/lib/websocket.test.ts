import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber, Stream } from "effect";
import { WebSocketClient, WebSocketError } from "./websocket.ts";

interface Peer {
  readonly received: string[];
  closedWith: number | undefined;
  socket: Bun.ServerWebSocket<unknown> | undefined;
}

let server: ReturnType<typeof Bun.serve> | undefined;

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
});

/** A loopback WebSocket server that records what the client sent. */
function startServer(onOpen: (socket: Bun.ServerWebSocket<unknown>) => void = () => {}) {
  const peer: Peer = { received: [], closedWith: undefined, socket: undefined };
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, srv) {
      if (srv.upgrade(request, { data: undefined })) return undefined;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      open(socket) {
        peer.socket = socket;
        onOpen(socket);
      },
      message(_socket, message) {
        peer.received.push(String(message));
      },
      close(_socket, code) {
        peer.closedWith = code;
      },
    },
  });
  return { peer, url: `ws://127.0.0.1:${server.port}/` };
}

const run = <A, E>(effect: Effect.Effect<A, E, WebSocketClient>) =>
  Effect.runPromiseExit(effect.pipe(Effect.provide(WebSocketClient.layer)));

const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("WebSocketClient.layer", () => {
  test("streams server frames and sends client frames once open", async () => {
    const { peer, url } = startServer((socket) => {
      socket.send("hello");
      socket.send("world");
    });

    const exit = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* (yield* WebSocketClient).connect(url);
          yield* connection.send("ping-from-client");
          return yield* connection.messages.pipe(Stream.take(2), Stream.runCollect);
        }),
      ),
    );

    expect(exit).toEqual(Exit.succeed(["hello", "world"]));
    await waitFor(() => peer.received.length > 0);
    expect(peer.received).toEqual(["ping-from-client"]);
  });

  test("reports the server's close code and ends the message stream", async () => {
    const { url } = startServer((socket) => socket.close(1008, "token in use"));

    const exit = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* (yield* WebSocketClient).connect(url);
          const messages = yield* Stream.runCollect(connection.messages);
          const closed = yield* connection.closed;
          return { messages, code: closed.code };
        }),
      ),
    );

    expect(exit).toEqual(Exit.succeed({ messages: [], code: 1008 }));
  });

  test("closes the socket normally when the scope closes", async () => {
    const { peer, url } = startServer();

    await run(Effect.scoped(Effect.flatMap(WebSocketClient, (client) => client.connect(url))));

    await waitFor(() => peer.closedWith !== undefined);
    expect(peer.closedWith).toBe(1000);
  });

  test("fails with WebSocketError when the socket never opens", async () => {
    const { url } = startServer();
    await server?.stop(true);
    server = undefined;

    const exit = await run(
      Effect.scoped(Effect.flatMap(WebSocketClient, (client) => client.connect(url))),
    );

    expect(Exit.findErrorOption(exit).pipe((o) => o._tag === "Some" && o.value)).toBeInstanceOf(
      WebSocketError,
    );
  });

  test("interrupting a dial that has not opened yet closes the connection", async () => {
    // A TCP peer that accepts but never answers the upgrade keeps the
    // WebSocket connecting until the dial is interrupted (Ctrl-C).
    const tcp = { accepted: 0, closed: 0 };
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open: () => void tcp.accepted++,
        data: () => {},
        close: () => void tcp.closed++,
      },
    });
    try {
      const exit = await run(
        Effect.gen(function* () {
          const client = yield* WebSocketClient;
          const fiber = yield* Effect.forkChild(
            Effect.scoped(client.connect(`ws://127.0.0.1:${listener.port}/`)),
          );
          yield* Effect.promise(() => waitFor(() => tcp.accepted > 0));
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }),
      );

      expect(tcp.accepted).toBe(1);
      expect(Exit.isSuccess(exit) && Exit.hasInterrupts(exit.value)).toBe(true);
      await waitFor(() => tcp.closed > 0);
      expect(tcp.closed).toBe(1);
    } finally {
      listener.stop(true);
    }
  });

  test("pings an open socket", async () => {
    const { url } = startServer();

    const exit = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* (yield* WebSocketClient).connect(url);
          yield* connection.ping;
        }),
      ),
    );

    expect(Exit.isSuccess(exit)).toBe(true);
  });
});
