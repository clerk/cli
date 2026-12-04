import { expect, layer } from "@effect/vitest";
import { Effect, Exit, Fiber, Stream } from "effect";
import { WebSocketClient, WebSocketError } from "./websocket.ts";

interface Peer {
  readonly received: string[];
  closedWith: number | undefined;
  socket: Bun.ServerWebSocket<unknown> | undefined;
}

/**
 * A loopback WebSocket server that records what the client sent, stopped when
 * the test's scope closes.
 */
const startServer = (onOpen: (socket: Bun.ServerWebSocket<unknown>) => void = () => {}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const peer: Peer = { received: [], closedWith: undefined, socket: undefined };
      const server = Bun.serve({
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
      return { peer, server, url: `ws://127.0.0.1:${server.port}/` };
    }),
    ({ server }) => Effect.promise(() => server.stop(true)),
  );

/** A TCP listener on loopback, stopped when the test's scope closes. */
const startListener = (socket: Bun.SocketHandler<undefined>) =>
  Effect.acquireRelease(
    Effect.sync(() => Bun.listen({ hostname: "127.0.0.1", port: 0, socket })),
    (listener) => Effect.sync(() => listener.stop(true)),
  );

const waitFor = (condition: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200 && !condition(); i++) yield* Effect.sleep("5 millis");
  });

// Real sockets, so the tests run on the live clock: `waitFor` polls in real time.
layer(WebSocketClient.layer, { excludeTestServices: true })("WebSocketClient.layer", (it) => {
  it.effect("streams server frames and sends client frames once open", () =>
    Effect.gen(function* () {
      const { peer, url } = yield* startServer((socket) => {
        socket.send("hello");
        socket.send("world");
      });

      const exit = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* () {
            const connection = yield* (yield* WebSocketClient).connect(url);
            yield* connection.send("ping-from-client");
            return yield* connection.messages.pipe(Stream.take(2), Stream.runCollect);
          }),
        ),
      );

      expect(exit).toEqual(Exit.succeed(["hello", "world"]));
      yield* waitFor(() => peer.received.length > 0);
      expect(peer.received).toEqual(["ping-from-client"]);
    }),
  );

  it.effect("reports the server's close code and ends the message stream", () =>
    Effect.gen(function* () {
      const { url } = yield* startServer((socket) => socket.close(1008, "token in use"));

      const exit = yield* Effect.exit(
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
    }),
  );

  it.effect("closes the socket normally when the scope closes", () =>
    Effect.gen(function* () {
      const { peer, url } = yield* startServer();

      yield* Effect.scoped(Effect.flatMap(WebSocketClient, (client) => client.connect(url)));

      yield* waitFor(() => peer.closedWith !== undefined);
      expect(peer.closedWith).toBe(1000);
    }),
  );

  it.effect("fails with WebSocketError when the socket never opens", () =>
    Effect.gen(function* () {
      const { server, url } = yield* startServer();
      yield* Effect.promise(() => server.stop(true));

      const exit = yield* Effect.exit(
        Effect.scoped(Effect.flatMap(WebSocketClient, (client) => client.connect(url))),
      );

      expect(Exit.findErrorOption(exit).pipe((o) => o._tag === "Some" && o.value)).toBeInstanceOf(
        WebSocketError,
      );
    }),
  );

  it.effect("interrupting a dial that has not opened yet closes the connection", () =>
    Effect.gen(function* () {
      // A TCP peer that accepts but never answers the upgrade keeps the
      // WebSocket connecting until the dial is interrupted (Ctrl-C).
      const tcp = { accepted: 0, closed: 0 };
      const listener = yield* startListener({
        open: () => void tcp.accepted++,
        data: () => {},
        close: () => void tcp.closed++,
      });

      const client = yield* WebSocketClient;
      const fiber = yield* Effect.forkChild(
        Effect.scoped(client.connect(`ws://127.0.0.1:${listener.port}/`)),
      );
      yield* waitFor(() => tcp.accepted > 0);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);

      expect(tcp.accepted).toBe(1);
      expect(Exit.hasInterrupts(exit)).toBe(true);
      yield* waitFor(() => tcp.closed > 0);
      expect(tcp.closed).toBe(1);
    }),
  );

  it.effect("pings an open socket", () =>
    Effect.gen(function* () {
      const { url } = yield* startServer();

      const exit = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* () {
            const connection = yield* (yield* WebSocketClient).connect(url);
            yield* connection.ping;
          }),
        ),
      );

      expect(Exit.isSuccess(exit)).toBe(true);
    }),
  );
});
