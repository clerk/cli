/**
 * Frontend API (FAPI) client, and the publishable key decoding that names an
 * instance's FAPI host.
 */

import type { UserSettingsJSON } from "@clerk/shared/types";
import { Context, Effect, Layer } from "effect";
import { type HttpMethod, HttpClientRequest } from "effect/http";
import { FapiRequestError, FapiResponseError, InvalidKeyFormatError } from "./errors.ts";
import {
  ClerkHttpClient,
  isOkStatus,
  normalizeApiPath,
  parseJsonOrText,
  type PassthroughResponse,
} from "./fetch.ts";

export type { UserSettingsJSON };

const PK_TEST_PREFIX = "pk_test_";
const PK_LIVE_PREFIX = "pk_live_";

/**
 * The clerk-js client version FAPI's `/v1/environment` payload is shaped for.
 * Bump when consuming response fields introduced in a later major version.
 */
const CLERK_JS_API_VERSION = "6";

type InstanceType = "development" | "production";

type DecodedPublishableKey = {
  fapiHost: string;
  instanceType: InstanceType;
};

const invalidKey = (detail: string) =>
  Effect.fail(new InvalidKeyFormatError({ message: `Invalid publishable key format: ${detail}` }));

/**
 * The FAPI host and instance type a publishable key encodes.
 */
export const decodePublishableKey = (
  pk: string,
): Effect.Effect<DecodedPublishableKey, InvalidKeyFormatError> => {
  let instanceType: InstanceType;
  let encoded: string;

  if (pk.startsWith(PK_TEST_PREFIX)) {
    instanceType = "development";
    encoded = pk.slice(PK_TEST_PREFIX.length);
  } else if (pk.startsWith(PK_LIVE_PREFIX)) {
    instanceType = "production";
    encoded = pk.slice(PK_LIVE_PREFIX.length);
  } else {
    return invalidKey("missing pk_test_ or pk_live_ prefix.");
  }

  let decoded: string;
  try {
    decoded = atob(encoded);
  } catch {
    return invalidKey("not valid base64.");
  }

  if (!decoded.endsWith("$")) return invalidKey("decoded host missing $ terminator.");

  const host = decoded.slice(0, -1);
  if (!/^[a-zA-Z0-9.-]+$/.test(host))
    return invalidKey("decoded host contains invalid characters.");

  return Effect.succeed({ fapiHost: host, instanceType });
};

/**
 * Options for {@link Fapi} `request`.
 */
export interface FapiRequestOptions {
  readonly method: HttpMethod.HttpMethod;
  /** The path on the FAPI host, normalized under `/v1`. */
  readonly path: string;
  readonly fapiHost: string;
  /** A JSON request body. */
  readonly body?: string | undefined;
}

/**
 * Requests against an instance's Frontend API host. The endpoints used here
 * are public, so no auth header is sent.
 */
export class Fapi extends Context.Service<Fapi>()("clerk-cli/lib/Fapi", {
  make: Effect.gen(function* () {
    const client = (yield* ClerkHttpClient).client("fapi");

    // Debug logging lives in ClerkHttpClient; don't add it here.
    const send = Effect.fn("Fapi.send")(function* (request: HttpClientRequest.HttpClientRequest) {
      const response = yield* client.execute(request);
      const text = yield* response.text;
      const headers = { ...response.headers };
      if (!isOkStatus(response)) {
        return yield* new FapiRequestError({
          status: response.status,
          body: text,
          url: request.url,
          headers,
        });
      }
      return { status: response.status, headers, text };
    });

    const sendJson = Effect.fn("Fapi.sendJson")(function* (method: "GET" | "POST", url: URL) {
      const { text } = yield* send(HttpClientRequest.make(method)(url.toString()));
      try {
        return JSON.parse(text) as Record<string, unknown>;
      } catch {
        return yield* new FapiResponseError({
          message: `FAPI returned non-JSON response from ${url.pathname}.`,
        });
      }
    });

    const bootstrapDevBrowser = Effect.fn("Fapi.bootstrapDevBrowser")(function* (fapiHost: string) {
      const body = yield* sendJson("POST", new URL(`https://${fapiHost}/v1/dev_browser`));
      if (typeof body.token !== "string" || body.token.length === 0) {
        return yield* new FapiResponseError({
          message: "Dev browser response did not include a token.",
        });
      }
      return body.token;
    });

    const userSettings = Effect.fn("Fapi.userSettings")(function* (
      fapiHost: string,
      opts: { readonly jwt?: string | undefined } = {},
    ) {
      const url = new URL(`https://${fapiHost}/v1/environment`);
      url.searchParams.set("_clerk_js_version", CLERK_JS_API_VERSION);
      if (opts.jwt) url.searchParams.set("__clerk_db_jwt", opts.jwt);
      const body = yield* sendJson("GET", url);
      if (!body.user_settings) {
        return yield* new FapiResponseError({
          message: "FAPI environment response did not include user_settings.",
        });
      }
      return body.user_settings as UserSettingsJSON;
    });

    const request = Effect.fn("Fapi.request")(function* (options: FapiRequestOptions) {
      const url = new URL(`https://${options.fapiHost}${normalizeApiPath(options.path)}`);
      if (!url.searchParams.has("_clerk_js_version")) {
        url.searchParams.set("_clerk_js_version", CLERK_JS_API_VERSION);
      }
      const base = HttpClientRequest.make(options.method)(url.toString()).pipe(
        HttpClientRequest.acceptJson,
      );
      const { status, headers, text } = yield* send(
        options.body ? HttpClientRequest.bodyText(base, options.body, "application/json") : base,
      );
      return {
        status,
        headers,
        body: parseJsonOrText(text),
        rawBody: text,
      } satisfies PassthroughResponse;
    });

    return {
      /**
       * Start a development browser session on a development instance and
       * answer its JWT, which development FAPI calls need.
       */
      bootstrapDevBrowser,
      /**
       * The instance's user settings from `/v1/environment`, read with the
       * dev browser `jwt` on a development instance.
       */
      userSettings,
      /**
       * `method` on `path` against `fapiHost`, pinned to the clerk-js API
       * version unless the path names one, answering the whole response.
       */
      request,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<Fapi, never, ClerkHttpClient> = Layer.effect(this, this.make);
}
