/**
 * Every outbound request on the Effect code path goes through a client from
 * this service, which sets the CLI's User-Agent, emits the same
 * `<tag>: METHOD url` line before the request and
 * `<tag>: status METHOD url — body` on a non-ok response, and observes a
 * failed connection for agent-mode sandbox hints. Ctrl-C
 * needs no signal plumbing here: the action adapter interrupts the running
 * effect, and the HttpClient aborts the in-flight fetch when interrupted.
 */

import { Context, Effect, Layer } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HostCapability } from "./host-execution.ts";
import { Log } from "./log.ts";
import { UserAgent } from "./user-agent.ts";

/**
 * Whether `response` has a 2xx status, like `Response.ok`.
 */
export const isOkStatus = (
  response: Pick<HttpClientResponse.HttpClientResponse, "status">,
): boolean => response.status >= 200 && response.status < 300;

/**
 * A response a passthrough request (`clerk api`) hands back whole: `body` is
 * the parsed JSON, or the text when it isn't JSON, and `headers` keeps the
 * lower-case names.
 */
export interface PassthroughResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly rawBody: string;
}

/**
 * `text` parsed as JSON, or `text` itself when it isn't JSON.
 */
export const parseJsonOrText = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};

/**
 * A passthrough request path with a leading slash and the `/v1` version
 * prefix, so `users`, `/users`, and `/v1/users` address the same endpoint.
 */
export function normalizeApiPath(path: string): string {
  let normalized = path;
  if (!normalized.startsWith("/")) normalized = `/${normalized}`;
  if (!/^\/v1(?:\/|$)/.test(normalized)) normalized = `/v1${normalized}`;
  return normalized;
}

/**
 * Factory for tagged HTTP clients that log like `loggedFetch`.
 */
export class ClerkHttpClient extends Context.Service<
  ClerkHttpClient,
  {
    /**
     * A client whose debug lines are namespaced with `tag` (e.g. `"plapi"`).
     * A `bestEffort` client's failed connections are not observed for
     * agent-mode sandbox hints, as `loggedFetch`'s are not.
     */
    client(tag: string, options?: { readonly bestEffort?: boolean }): HttpClient.HttpClient;
  }
>()("clerk-cli/lib/ClerkHttpClient") {
  /**
   * The service over whichever `HttpClient` the platform provides: `fetch`
   * in production, a fake client in tests.
   */
  static readonly layer: Layer.Layer<
    ClerkHttpClient,
    never,
    HttpClient.HttpClient | HostCapability | Log | UserAgent
  > = Layer.effect(
    ClerkHttpClient,
    Effect.gen(function* () {
      const base = yield* HttpClient.HttpClient;
      const host = yield* HostCapability;
      const log = yield* Log;
      const userAgent = yield* UserAgent;

      const client = (tag: string, options?: { readonly bestEffort?: boolean }) =>
        base.pipe(
          // Resolved before the request line so any config reads it
          // triggers log first.
          HttpClient.mapRequestEffect((request) =>
            "user-agent" in request.headers
              ? Effect.succeed(request)
              : Effect.map(userAgent.forTag(tag), (value) =>
                  HttpClientRequest.setHeader(request, "User-Agent", value),
                ),
          ),
          HttpClient.tapRequest((request) => log.debug(`${tag}: ${request.method} ${request.url}`)),
          // Wraps only the round trip, not the non-ok body read.
          HttpClient.transform((response, request) =>
            host.network(
              {
                operation: "connect",
                target: request.url,
                label: tag,
                ...(options?.bestEffort ? { bestEffort: true } : {}),
              },
              response,
            ),
          ),
          HttpClient.tap((response) =>
            isOkStatus(response)
              ? Effect.void
              : Effect.flatMap(response.text, (body) =>
                  log.debug(
                    `${tag}: ${response.status} ${response.request.method} ${response.request.url} — ${body}`,
                  ),
                ),
          ),
          // The CLI sends no trace headers.
          HttpClient.transformResponse(
            Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          ),
        );

      return ClerkHttpClient.of({ client });
    }),
  );
}
