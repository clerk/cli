import { Clock, Effect } from "effect";
import { HttpBody, HttpClientRequest } from "effect/http";
import { failureMessage, UsageError } from "../../lib/errors.ts";
import { ClerkHttpClient } from "../../lib/fetch.ts";

export interface ForwardOutcome {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
  bodyB64: string;
  latencyMs: number;
  /** True when the local handler was unreachable (status is a synthetic 502). */
  failed: boolean;
}

/**
 * Hop-by-hop headers that must not be forwarded to the target. These are
 * meaningful only for the single transport hop and would confuse the target
 * server or cause protocol violations (e.g. chunked encoding mismatch).
 */
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

// The body is decoded and re-framed before echoing, so content-length and
// content-encoding no longer match. Echoing a chunked local response (e.g.
// Next.js dev) made the relay return 502 to the sender despite a successful
// delivery.
const RESPONSE_HEADER_DENYLIST = new Set([
  ...HOP_BY_HOP_HEADERS,
  "content-length",
  "content-encoding",
]);

const FORWARD_TIMEOUT = "30 seconds";

/**
 * Parse one `--header` value (`key:value`, split on the FIRST colon, whitespace
 * trimmed) into a [key, value] pair. Fails with a usage error on malformed input.
 */
export const parseHeaderFlag = (value: string): Effect.Effect<[string, string], UsageError> => {
  const colonIndex = value.indexOf(":");
  const key = colonIndex === -1 ? "" : value.slice(0, colonIndex).trim();
  if (!key) {
    return Effect.fail(
      new UsageError({
        message: `Invalid --header "${value}". Expected key:value (e.g. --header x-env:dev).`,
      }),
    );
  }
  return Effect.succeed([key, value.slice(colonIndex + 1).trim()]);
};

/**
 * Delivery headers plus `--header` extras, with hop-by-hop headers stripped.
 * Extras may override non-svix delivery headers, but the delivery's `svix-*`
 * headers always win — they are what `verify` (and the user's handler)
 * authenticate against.
 */
export function buildForwardHeaders(
  eventHeaders: Record<string, string>,
  extraHeaders: Headers,
): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(eventHeaders)) {
    if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
    headers.set(key, value);
  }
  const seenExtra = new Set<string>();
  for (const [key, value] of extraHeaders) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower.startsWith("svix-")) continue;
    if (seenExtra.has(lower)) {
      headers.append(key, value);
    } else {
      headers.set(key, value);
      seenExtra.add(lower);
    }
  }
  return headers;
}

/**
 * The message a failed forward reports: the transport's own error, as `fetch`
 * surfaces it, or the timeout.
 */
const forwardFailureMessage = (error: unknown): string =>
  error instanceof Error && error.name === "TimeoutError"
    ? "The operation timed out."
    : failureMessage(error);

/**
 * Forward one delivery to the local handler. Never fails: an unreachable or
 * timed-out handler becomes a synthetic 502 so Svix-side delivery telemetry
 * records the failure instead of a hung attempt.
 */
export const forwardDelivery = Effect.fn("webhooks.forward")(function* (args: {
  forwardTo: string;
  method: string;
  headers: Headers;
  body: string;
}) {
  const client = (yield* ClerkHttpClient).client("relay");
  const startedAt = yield* Clock.currentTimeMillis;
  const latency = Effect.map(Clock.currentTimeMillis, (now) => Math.round(now - startedAt));

  const request = HttpClientRequest.make(
    args.method as HttpClientRequest.HttpClientRequest["method"],
  )(args.forwardTo).pipe(
    HttpClientRequest.setHeaders(args.headers),
    // A raw body keeps the delivery's own content type and invents none
    // when it has none.
    HttpClientRequest.setBody(
      HttpBody.raw(args.body, { contentType: args.headers.get("content-type") ?? undefined }),
    ),
  );

  return yield* client.execute(request).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.text, (bodyText) => {
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(response.headers)) {
          if (RESPONSE_HEADER_DENYLIST.has(key.toLowerCase())) continue;
          headers[key] = value;
        }
        return { status: response.status, headers, bodyText, failed: false };
      }),
    ),
    Effect.timeout(FORWARD_TIMEOUT),
    Effect.catch((error) => {
      const bodyText = forwardFailureMessage(error);
      return Effect.succeed({ status: 502, headers: {}, bodyText, failed: true });
    }),
    Effect.flatMap((outcome) =>
      Effect.map(latency, (latencyMs): ForwardOutcome => ({
        ...outcome,
        bodyB64: Buffer.from(outcome.bodyText, "utf8").toString("base64"),
        latencyMs,
      })),
    ),
  );
});
