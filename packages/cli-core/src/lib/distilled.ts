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
 * response keeps the status, URL, raw body, and headers the CLI's request
 * errors carry.
 *
 * The request on the wire is the one the CLI's hand-built clients sent, so
 * what the SDK adds on its own is undone: it sets a trace header on the
 * request itself (past `ClerkHttpClient`'s propagation switch), and follows
 * redirects itself, dropping headers on the way, unless the caller picks a
 * redirect mode.
 */

import * as ClerkRetry from "@distilled.cloud/clerk/Retry";
import { Effect, Layer, Option, Ref } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import { UsageError } from "./errors.ts";
import { isOkStatus } from "./fetch.ts";

/**
 * A response as the API sent it.
 */
export interface RecordedResponse {
  readonly status: number;
  readonly url: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The response itself, for a caller that decodes it. */
  readonly response: HttpClientResponse.HttpClientResponse;
}

// The CLI sends no trace headers.
const TRACE_HEADERS = ["traceparent"];

const asOldClients = (request: HttpClientRequest.HttpClientRequest) =>
  TRACE_HEADERS.reduce(
    (next, name) => HttpClientRequest.removeHeader(next, name),
    HttpClientRequest.acceptJson(request),
  );

// The SDK refuses a path parameter it cannot put in the URL before sending.
const isInvalidInput = (
  error: unknown,
): error is { readonly member: string; readonly message: string } =>
  typeof error === "object" && error !== null && "_tag" in error && error._tag === "InvalidInput";

// What the user calls each path parameter. IDs typed as flags or arguments are
// refused where they're parsed (`idFlag` and `idArgument` in `lib/command.ts`),
// so these come from the project's link or from an earlier response.
const PATH_PARAMETERS: Record<string, string> = {
  applicationID: "application ID",
  envOrInsID: "instance ID",
  resourceID: "OAuth resource ID",
  domainIDOrName: "domain ID",
  user_id: "user ID",
  session_id: "session ID",
};
const LINKED_PARAMETERS = new Set(["applicationID", "envOrInsID"]);

const invalidInputMessage = (error: { readonly member: string; readonly message: string }) => {
  const name = PATH_PARAMETERS[error.member];
  const value = /cannot be ("(?:[^"\\]|\\.)*")/.exec(error.message)?.[1];
  if (!name || !value) return error.message;
  const hint = LINKED_PARAMETERS.has(error.member)
    ? " Run `clerk link` if it came from this project's link."
    : "";
  return `Invalid ${name} value ${value}.${hint}`;
};

// Callers that retry (the migrate commands' 429 handling) do it themselves.
const noRetries = Layer.succeed(ClerkRetry.Retry, { while: () => false });

/**
 * Run `operation` on `client` with `credentials`, answering the response
 * it read, whether or not the SDK could decode it. A non-ok response fails
 * with `onFailure`'s error, a transport failure with its
 * `HttpClientError`, and an ID that cannot go in a path (`""`, `.`, `..`)
 * with a `UsageError`; anything else that sent no request dies.
 */
export const runOperation = <A, E, C, F>(
  operation: Effect.Effect<A, E, C | HttpClient.HttpClient>,
  options: {
    readonly client: HttpClient.HttpClient;
    readonly credentials: Layer.Layer<C>;
    readonly onFailure: (response: RecordedResponse) => F;
  },
): Effect.Effect<RecordedResponse, F | HttpClientError.HttpClientError | UsageError> =>
  Effect.gen(function* () {
    const recorded = yield* Ref.make(Option.none<RecordedResponse>());
    const client = options.client.pipe(
      HttpClient.mapRequest(asOldClients),
      HttpClient.tap((response) =>
        Effect.flatMap(response.text, (body) =>
          Ref.set(
            recorded,
            Option.some({
              status: response.status,
              url: response.request.url,
              body,
              headers: { ...response.headers },
              response,
            }),
          ),
        ),
      ),
    );
    const init = Option.getOrUndefined(yield* Effect.serviceOption(FetchHttpClient.RequestInit));
    const outcome = yield* operation.pipe(
      // `fetch` follows redirects, as for every other CLI request.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "follow", ...init }),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, client),
          options.credentials,
          noRetries,
        ),
      ),
      Effect.result,
    );
    const response = yield* Ref.get(recorded);
    if (Option.isSome(response)) {
      if (isOkStatus(response.value)) return response.value;
      return yield* Effect.fail(options.onFailure(response.value));
    }
    if (outcome._tag === "Failure" && HttpClientError.isHttpClientError(outcome.failure)) {
      return yield* Effect.fail(outcome.failure);
    }
    if (outcome._tag === "Failure" && isInvalidInput(outcome.failure)) {
      return yield* new UsageError({ message: invalidInputMessage(outcome.failure) });
    }
    return yield* Effect.die(
      outcome._tag === "Failure" ? outcome.failure : new Error("The operation sent no request"),
    );
  });
