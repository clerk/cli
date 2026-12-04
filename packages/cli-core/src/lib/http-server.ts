/**
 * Starts HTTP servers for the Effect code path, such as the loopback server
 * `clerk auth login` receives its OAuth callback on.
 *
 * A factory rather than a plain `HttpServer` layer because the address is
 * only chosen when a command starts listening, and the server must stop when
 * that command's scope closes.
 */

import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import { Context, type Effect, Layer, type Scope } from "effect";
import type { HttpServer, HttpServerError } from "effect/http";

/**
 * Where a server listens. Port `0` asks the OS for an ephemeral port; the
 * bound one is on the server's `address`.
 */
export interface ListenOptions {
  readonly hostname: string;
  readonly port: number;
}

/**
 * Makes HTTP servers that stop when the scope they were made in closes.
 */
export class HttpServerFactory extends Context.Service<
  HttpServerFactory,
  {
    make(
      options: ListenOptions,
    ): Effect.Effect<HttpServer.HttpServer["Service"], HttpServerError.ServeError, Scope.Scope>;
  }
>()("clerk-cli/lib/HttpServerFactory") {
  static readonly layer: Layer.Layer<HttpServerFactory> = Layer.succeed(
    HttpServerFactory,
    HttpServerFactory.of({ make: (options) => BunHttpServer.make(options) }),
  );
}
