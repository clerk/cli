/**
 * Client WebSockets for the Effect code path, such as the Svix relay socket
 * `clerk webhooks listen` holds open.
 *
 * A platform service so command tests can script frames, closes, and failures
 * without a network. A connection is a scoped resource: it closes normally
 * when the scope it was opened in closes.
 */

import {
  type Cause,
  Context,
  Deferred,
  Effect,
  Layer,
  Queue,
  Schema,
  type Scope,
  Stream,
} from "effect";

/**
 * The socket could not be opened, or a ping could not be written to it.
 */
export class WebSocketError extends Schema.TaggedError<WebSocketError>()("WebSocketError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * How a socket closed.
 */
export interface WebSocketClose {
  readonly code: number;
  readonly reason: string;
}

/**
 * An open WebSocket.
 */
export interface WebSocketConnection {
  /**
   * Text frames in arrival order. Ends once the socket closes.
   */
  readonly messages: Stream.Stream<string>;
  /**
   * Completes with the close frame once the socket has closed.
   */
  readonly closed: Effect.Effect<WebSocketClose>;
  /**
   * Send a text frame. Dropped once the socket is no longer open.
   */
  send(data: string): Effect.Effect<void>;
  /**
   * Send a client ping. Writing to a dead link fails, or closes the socket.
   */
  readonly ping: Effect.Effect<void, WebSocketError>;
  /**
   * Close the socket, with `code` when given.
   */
  close(code?: number): Effect.Effect<void>;
}

/**
 * The raw socket operations a {@link WebSocketConnection} drives.
 */
export interface WebSocketTransport {
  send(data: string): void;
  ping(): void;
  close(code?: number): void;
}

/**
 * Build a {@link WebSocketConnection} over `transport`. The transport's owner
 * reports inbound frames through `receive` and the close through `closed`.
 * Shared by the live layer and the test fake so both behave alike.
 */
export function makeWebSocketConnection(transport: WebSocketTransport) {
  const inbox = Effect.runSync(Queue.unbounded<string, Cause.Done>());
  const closedWith = Deferred.makeUnsafe<WebSocketClose>();

  const connection: WebSocketConnection = {
    messages: Stream.fromQueue(inbox),
    closed: Deferred.await(closedWith),
    send: (data) => Effect.sync(() => transport.send(data)),
    ping: Effect.try({
      try: () => transport.ping(),
      catch: (cause) => new WebSocketError({ message: "ping failed", cause }),
    }),
    close: (code) => Effect.sync(() => transport.close(code)),
  };

  return {
    connection,
    receive: (data: string) => {
      Queue.offerUnsafe(inbox, data);
    },
    closed: (close: WebSocketClose) => {
      Queue.endUnsafe(inbox);
      Deferred.doneUnsafe(closedWith, Effect.succeed(close));
    },
  };
}

/**
 * Opens client WebSockets.
 */
export class WebSocketClient extends Context.Service<
  WebSocketClient,
  {
    /**
     * Open a socket to `url`, closing it normally when the scope closes.
     */
    connect(url: string): Effect.Effect<WebSocketConnection, WebSocketError, Scope.Scope>;
  }
>()("clerk-cli/lib/WebSocketClient") {
  /**
   * Sockets over Bun's built-in client `WebSocket`.
   */
  static readonly layer: Layer.Layer<WebSocketClient> = Layer.succeed(
    WebSocketClient,
    WebSocketClient.of({
      // An interruptible dial: a Ctrl-C before the socket opens closes it
      // through `open`'s cleanup instead of waiting for the dial to settle.
      connect: (url) =>
        Effect.acquireRelease(open(url), (connection) => connection.close(1000), {
          interruptible: true,
        }),
    }),
  );
}

const open = (url: string) =>
  Effect.callback<WebSocketConnection, WebSocketError>((resume) => {
    const ws = new WebSocket(url);
    const { connection, receive, closed } = makeWebSocketConnection({
      send: (data) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(data);
      },
      // Bun's client auto-pongs server pings below the JS API, so a client
      // ping is the only way to probe a silent link.
      ping: () => (ws as import("bun").WebSocket).ping(),
      close: (code) => ws.close(code),
    });

    ws.onopen = () => resume(Effect.succeed(connection));
    ws.onmessage = (message) =>
      receive(typeof message.data === "string" ? message.data : String(message.data));
    ws.onclose = (event) => {
      closed({ code: event.code, reason: event.reason });
      // Ignored once the socket has opened.
      resume(
        Effect.fail(
          new WebSocketError({ message: `connection closed before opening (code=${event.code})` }),
        ),
      );
    };

    return Effect.sync(() => ws.close());
  });
