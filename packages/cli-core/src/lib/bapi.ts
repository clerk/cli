/**
 * Backend API (BAPI) client.
 */

import { type ClerkOpContext, fromApiKey } from "@distilled.cloud/clerk";
import { Context, Effect, Layer, Redacted } from "effect";
import { HttpBody, HttpClient, type HttpMethod, HttpClientRequest } from "effect/http";
import { runOperation } from "./distilled.ts";
import { Environment } from "./environment.ts";
import { BapiRequestError } from "./errors.ts";
import {
  ClerkHttpClient,
  isOkStatus,
  normalizeApiPath,
  parseJsonOrText,
  type PassthroughResponse,
} from "./fetch.ts";

/**
 * Per-request options for {@link Bapi}'s `request` and `get`.
 */
export interface BapiRequestOptions {
  /** Pins the response shape with a `Clerk-API-Version` header. Omitted, BAPI uses its default. */
  readonly apiVersion?: string;
}

/**
 * Options for {@link Bapi}'s `run` and `runText`.
 */
export interface BapiRunOptions extends BapiRequestOptions {
  /** Send no body where the SDK would send `{}`. */
  readonly noBody?: boolean;
}

/** A `@distilled.cloud/clerk` Backend API operation. */
export type BapiOperation = Effect.Effect<unknown, unknown, ClerkOpContext>;

/**
 * Backend API requests authenticated with an instance secret key.
 */
export class Bapi extends Context.Service<Bapi>()("clerk-cli/lib/Bapi", {
  make: Effect.gen(function* () {
    const client = (yield* ClerkHttpClient).client("bapi");
    const { bapiBaseUrl } = yield* Environment;

    // Debug logging lives in ClerkHttpClient; don't add it here.
    const request = Effect.fn("Bapi.request")(function* (
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
      path: string,
      secretKey: string,
      body?: unknown,
      options: BapiRequestOptions = {},
    ) {
      const url = `${bapiBaseUrl}${normalizeApiPath(path)}`;
      const authed = HttpClientRequest.make(method)(url).pipe(
        HttpClientRequest.bearerToken(secretKey),
        HttpClientRequest.acceptJson,
      );
      const base = options.apiVersion
        ? HttpClientRequest.setHeader(authed, "Clerk-API-Version", options.apiVersion)
        : authed;
      const response = yield* client.execute(
        body === undefined ? base : HttpClientRequest.bodyJsonUnsafe(base, body),
      );
      const text = yield* response.text;
      if (!isOkStatus(response)) {
        return yield* new BapiRequestError({
          status: response.status,
          body: text,
          url,
          headers: response.headers,
        });
      }
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return text;
      }
    });

    const runText = Effect.fn("Bapi.runText")(function* (
      operation: BapiOperation,
      secretKey: string,
      options: BapiRunOptions = {},
    ) {
      // The SDK pins an API version on every request; send one only when the
      // caller asks, so BAPI answers in its default shape as before.
      const versioned = options.apiVersion
        ? client
        : client.pipe(HttpClient.mapRequest(HttpClientRequest.removeHeader("clerk-api-version")));
      const { body } = yield* runOperation(operation, {
        client: options.noBody
          ? versioned.pipe(HttpClient.mapRequest(HttpClientRequest.setBody(HttpBody.empty)))
          : versioned,
        credentials: fromApiKey({
          apiKey: Redacted.make(secretKey),
          apiBaseUrl: `${bapiBaseUrl}/v1`,
          ...(options.apiVersion ? { apiVersion: options.apiVersion } : {}),
        }),
        onFailure: ({ status, body, url, headers }) =>
          new BapiRequestError({ status, body, url, headers }),
      });
      return body;
    });

    const run = (operation: BapiOperation, secretKey: string, options?: BapiRunOptions) =>
      Effect.map(runText(operation, secretKey, options), parseJsonOrText);

    const get = (path: string, secretKey: string, options?: BapiRequestOptions) =>
      request("GET", path, secretKey, undefined, options);

    const passthrough = Effect.fn("Bapi.passthrough")(function* (
      method: HttpMethod.HttpMethod,
      path: string,
      secretKey: string,
      body?: string,
      options: BapiRequestOptions = {},
    ) {
      const url = `${bapiBaseUrl}${normalizeApiPath(path)}`;
      const authed = HttpClientRequest.make(method)(url).pipe(
        HttpClientRequest.bearerToken(secretKey),
        HttpClientRequest.acceptJson,
      );
      const base = options.apiVersion
        ? HttpClientRequest.setHeader(authed, "Clerk-API-Version", options.apiVersion)
        : authed;
      const response = yield* client.execute(
        body ? HttpClientRequest.bodyText(base, body, "application/json") : base,
      );
      const text = yield* response.text;
      const headers = { ...response.headers };
      if (!isOkStatus(response)) {
        return yield* new BapiRequestError({ status: response.status, body: text, url, headers });
      }
      return {
        status: response.status,
        headers,
        body: parseJsonOrText(text),
        rawBody: text,
      } satisfies PassthroughResponse;
    });

    return {
      /**
       * Run a `@distilled.cloud/clerk` Backend API operation authenticated
       * with `secretKey`. The response body is parsed as JSON, or kept as
       * text when it isn't JSON, exactly as the API sent it. A non-ok
       * response fails with `BapiRequestError`. `options.apiVersion` pins
       * the response shape with a `Clerk-API-Version` header.
       */
      run,
      /**
       * {@link run}, answering the response body as the text the API sent.
       */
      runText,
      /**
       * `method` on `path` (normalized under `/v1`), with `body` sent as JSON
       * when given. The response body is parsed as JSON, or kept as text when
       * it isn't JSON (an empty 204 answers `""`). `options.apiVersion`
       * pins the response shape with a `Clerk-API-Version` header.
       */
      request,
      /**
       * GET `path`; see {@link request}.
       */
      get,
      /**
       * `method` on `path` (normalized under `/v1`) with `body`, a JSON
       * string, sent as is, answering the whole response, as `clerk api`
       * prints it. A non-ok response fails with its headers kept.
       * `options.apiVersion` pins the response shape, as for {@link request}.
       */
      passthrough,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<Bapi, never, ClerkHttpClient | Environment> = Layer.effect(
    this,
    this.make,
  );
}
