/**
 * Runs `@distilled.cloud/clerk` operations on the CLI's own HTTP client.
 *
 * `Plapi` and `Bapi` call the SDK's generated operations through
 * {@link runOperation}: the caller resolves the credentials first (from the
 * CLI's environment, keyring, or flags, never the SDK's env readers), the
 * SDK's automatic retries are off, and the client records the response.
 *
 * The caller reads the recorded body rather than the SDK's decoded value: the
 * SDK rebuilds objects in its schema's key order and wraps secrets in
 * `Redacted`, while the CLI prints responses as the API sent them. A non-ok
 * response keeps the status, URL, and raw body the CLI's request errors carry.
 */

import * as ClerkRetry from "@distilled.cloud/clerk/Retry";
import { Effect, Layer, Option, Ref } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";

/**
 * A response as the API sent it.
 */
export interface RecordedResponse {
  readonly status: number;
  readonly url: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

const isOk = (status: number) => status >= 200 && status < 300;

// Callers that retry (the migrate commands' 429 handling) do it themselves.
const noRetries = Layer.succeed(ClerkRetry.Retry, { while: () => false });

/**
 * Run `operation` on `client` with `credentials`, answering the response
 * it read. A non-ok response fails with `onFailure`'s error and a transport
 * failure with its `HttpClientError`; any other SDK failure fails with
 * `onUnexpected`'s, given the request URL.
 */
export const runOperation = <A, E, C, F, U>(
  operation: Effect.Effect<A, E, C | HttpClient.HttpClient>,
  options: {
    readonly client: HttpClient.HttpClient;
    readonly credentials: Layer.Layer<C>;
    readonly onFailure: (response: RecordedResponse) => F;
    readonly onUnexpected: (url: string) => U;
  },
): Effect.Effect<RecordedResponse, F | U | HttpClientError.HttpClientError> =>
  Effect.gen(function* () {
    const recorded = yield* Ref.make(Option.none<RecordedResponse>());
    const lastUrl = yield* Ref.make("");
    const client = options.client.pipe(
      HttpClient.mapRequest(HttpClientRequest.acceptJson),
      HttpClient.tapRequest((request) => Ref.set(lastUrl, request.url)),
      HttpClient.tap((response) =>
        Effect.flatMap(response.text, (body) =>
          Ref.set(
            recorded,
            Option.some({
              status: response.status,
              url: response.request.url,
              body,
              headers: { ...response.headers },
            }),
          ),
        ),
      ),
    );
    const unexpected = Effect.flatMap(Ref.get(lastUrl), (url) =>
      Effect.fail(options.onUnexpected(url)),
    );
    yield* operation.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, client),
          options.credentials,
          noRetries,
        ),
      ),
      Effect.catch((error) =>
        Effect.flatMap(
          Ref.get(recorded),
          (response): Effect.Effect<never, F | U | HttpClientError.HttpClientError> => {
            if (Option.isSome(response) && !isOk(response.value.status)) {
              return Effect.fail(options.onFailure(response.value));
            }
            if (HttpClientError.isHttpClientError(error)) return Effect.fail(error);
            return unexpected;
          },
        ),
      ),
    );
    const response = yield* Ref.get(recorded);
    return Option.isSome(response) ? response.value : yield* unexpected;
  });
