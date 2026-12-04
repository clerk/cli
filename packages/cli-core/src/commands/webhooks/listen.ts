import {
  Cause,
  Clock,
  Deferred,
  Effect,
  FiberSet,
  Latch,
  Option,
  Ref,
  Schedule,
  Stream,
} from "effect";
import { dim } from "../../startup/color.ts";
import { CliConfig } from "../../lib/config.ts";
import { errorMessage } from "../../startup/errors.ts";
import { RelayUnreachableError, UsageError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { SHUTDOWN_DRAIN_MS } from "../../startup/signals.ts";
import { Output } from "../../lib/ui.ts";
import { type WebSocketConnection, WebSocketClient } from "../../lib/websocket.ts";
import { Mode } from "../../lib/mode.ts";
import { buildForwardHeaders, forwardDelivery, parseHeaderFlag } from "./forward.ts";
import {
  RELAY_CLOSE_TOKEN_COLLISION,
  RELAY_RECONNECT_DELAY_MS,
  RELAY_SILENCE_TIMEOUT_MS,
  RELAY_WS_URL,
  decodeEventBody,
  decodeFrame,
  encodeEventResponseFrame,
  encodeStartFrame,
  generateRelayToken,
  relayReceiveUrl,
  type RelayEventFrame,
} from "./relay-protocol.ts";
import {
  buildEventLine,
  buildReadyLine,
  formatArrival,
  formatForwardDiagnostics,
  formatForwardResult,
  formatReadyBanner,
  formatUnpinnedTokenHint,
} from "./render.ts";
import type { WebhooksGlobalOptions } from "./shared.ts";

export interface WebhooksListenOptions extends WebhooksGlobalOptions {
  forwardTo?: string;
  header?: string[];
  token?: string;
}

// Reserved config key for the standalone relay token. V1 ships a single tunnel,
// so there is no per-instance keying — one persisted token keeps the URL stable.
const RELAY_KEY = "__relay_only__";

/** How long the first relay connection may take before `listen` gives up. */
export const FIRST_CONNECT_TIMEOUT_MS = 30_000;

/** Close code for a socket that dropped without a close frame. */
const ABNORMAL_CLOSURE = 1006;

// Shown beneath the missing-`--forward-to` usage error. Mirrors the error's own
// `<url>` placeholder rather than a concrete URL, so the shape — not a specific
// value — is what stands out.
const MISSING_FORWARD_EXAMPLE = {
  command: "clerk webhooks listen --forward-to <url>",
  description: "Forward webhook events to a local handler",
};

const usageError = (message: string) => Effect.fail(new UsageError({ message }));

/** Relay tokens are `c_` + 10 base62 chars; the relay rejects other shapes. */
const assertRelayToken = (token: string) =>
  /^c_[0-9A-Za-z]{10}$/.test(token)
    ? Effect.void
    : usageError(
        `Invalid --token "${token}". A relay token is \`c_\` followed by 10 base62 chars (e.g. c_AbCd123456).`,
      );

// Validated manually (not Commander's .requiredOption) so a missing/invalid
// value is OUR usage error — JSON in agent mode, not Commander's plain text.
const assertForwardTo = (forwardTo: string | undefined): Effect.Effect<string, UsageError> => {
  if (!forwardTo) {
    return Effect.fail(
      new UsageError({
        message: "--forward-to <url> is required.",
        examples: [MISSING_FORWARD_EXAMPLE],
      }),
    );
  }
  let url: URL;
  try {
    url = new URL(forwardTo);
  } catch {
    return usageError(
      `Invalid --forward-to URL "${forwardTo}". Expected http:// or https:// (e.g. http://localhost:3000).`,
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return usageError(
      `--forward-to must use http:// or https://; got "${url.protocol.replace(":", "")}://".`,
    );
  }
  return Effect.succeed(forwardTo);
};

function extractEventType(body: string): string {
  try {
    const parsed = JSON.parse(body) as { type?: unknown };
    if (typeof parsed.type === "string" && parsed.type) return parsed.type;
  } catch {
    // Non-JSON bodies still render; the type is just unknown.
  }
  return "unknown";
}

function forwardPath(forwardTo: string): string {
  try {
    return new URL(forwardTo).pathname;
  } catch {
    return forwardTo;
  }
}

/**
 * `clerk webhooks listen` as an Effect program: hold a Svix relay socket open,
 * print a stable inbox URL, and forward each delivery to a local handler.
 *
 * The relay socket reconnects with the same token (the relay URL — and so any
 * registered endpoint — never changes across reconnects) and rotates the token
 * only on close code 1008. It never completes: Ctrl-C interrupts it, which
 * closes the socket and drains in-flight forwards for up to
 * {@link SHUTDOWN_DRAIN_MS} before the CLI exits 130. It opens no intro/outro
 * frame.
 */
export const webhooksListenProgram = Effect.fn("webhooks.listen")(function* (
  options: WebhooksListenOptions,
) {
  const log = yield* Log;
  const mode = yield* Mode;
  const output = yield* Output;
  const config = yield* CliConfig;
  const webSockets = yield* WebSocketClient;

  const ndjson = Boolean(options.json) || mode.isAgent;
  const forwardTo = yield* assertForwardTo(options.forwardTo);
  if (options.token) yield* assertRelayToken(options.token);

  const extraHeaders = new Headers();
  for (const raw of options.header ?? []) {
    const [key, value] = yield* parseHeaderFlag(raw);
    if (key.toLowerCase().startsWith("svix-")) {
      yield* log.warn(
        `--header: "${key}" can't be overridden — delivery svix-* headers always win.`,
      );
      continue;
    }
    extraHeaders.append(key, value);
  }

  // Persist the token so the inbox URL stays stable across runs; --token pins
  // an explicit one. No Clerk backend is involved.
  const existing = Option.getOrUndefined(yield* config.relayEntry(RELAY_KEY));
  const initialToken = options.token ?? existing?.token ?? generateRelayToken();
  if (initialToken !== existing?.token) {
    yield* config.setRelayEntry(RELAY_KEY, { token: initialToken });
  }
  const token = yield* Ref.make(initialToken);

  // Deliveries can arrive the moment the relay handshake completes, but the
  // ready banner/line must print first, so they wait on this gate. Shutdown
  // opens it too, after `shuttingDown` is set, so gated deliveries settle.
  const setupDone = yield* Latch.make(false);
  const shuttingDown = yield* Ref.make(false);
  const connected = yield* Deferred.make<void>();
  const deliveries = yield* FiberSet.make();

  const processDelivery = Effect.fn("webhooks.listen.delivery")(function* (
    event: RelayEventFrame,
    connection: WebSocketConnection,
  ) {
    yield* setupDone.await;
    if (yield* Ref.get(shuttingDown)) return;

    const body = decodeEventBody(event);
    const svixId = event.headers["svix-id"] ?? event.id;
    const eventType = extractEventType(body);

    if (!ndjson) yield* log.ui(formatArrival(eventType, svixId, yield* Clock.currentTimeMillis));

    const outcome = yield* forwardDelivery({
      forwardTo,
      method: event.method,
      headers: buildForwardHeaders(event.headers, extraHeaders),
      body,
    });
    yield* connection.send(
      encodeEventResponseFrame({
        id: event.id,
        status: outcome.status,
        headers: outcome.headers,
        bodyB64: outcome.bodyB64,
      }),
    );

    if (ndjson) {
      yield* log.data(
        buildEventLine({
          svixId,
          eventType,
          headers: event.headers,
          bodyB64: event.bodyB64,
          forwardStatus: outcome.status,
          latencyMs: outcome.latencyMs,
        }),
      );
      return;
    }

    const now = yield* Clock.currentTimeMillis;
    yield* log.ui(
      formatForwardResult(outcome, event.method, forwardPath(forwardTo), now) +
        formatForwardDiagnostics(outcome, svixId),
    );
  });

  // One relay connection, from dial to close. Resolves with how it closed;
  // a socket that never opens counts as an abnormal close.
  const session = Effect.gen(function* () {
    const connection = yield* webSockets.connect(RELAY_WS_URL);
    const current = yield* Ref.get(token);
    yield* log.debug(`relay: connected, sending start frame (token=${current.slice(0, 2)}***)`);
    yield* connection.send(encodeStartFrame(current));
    yield* Deferred.succeed(connected, undefined);

    const lastActivityAt = yield* Ref.make(yield* Clock.currentTimeMillis);

    // Bun's client WebSocket auto-pongs server pings below the JS API, so
    // silence is unobservable directly. After RELAY_SILENCE_TIMEOUT_MS
    // without any message we send a client ping: writes to a dead link fail
    // and close the socket, which ends this session and redials.
    const probe = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now - (yield* Ref.get(lastActivityAt)) < RELAY_SILENCE_TIMEOUT_MS) return;
      yield* connection.ping.pipe(
        Effect.andThen(Ref.set(lastActivityAt, now)),
        Effect.catch(() => connection.close()),
      );
    });
    yield* Effect.forkScoped(Effect.repeat(probe, Schedule.spaced(RELAY_SILENCE_TIMEOUT_MS / 2)));

    yield* Effect.forkScoped(
      Stream.runForEach(connection.messages, (raw) =>
        Effect.gen(function* () {
          yield* Ref.set(lastActivityAt, yield* Clock.currentTimeMillis);
          const decoded = decodeFrame(raw);
          if (decoded.type !== "event") {
            return yield* log.debug(`relay: ignoring non-event frame: ${raw.slice(0, 200)}`);
          }
          yield* FiberSet.run(
            deliveries,
            processDelivery(decoded.event, connection).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : log.warn(`relay: delivery dropped: ${errorMessage(Cause.squash(cause))}`),
              ),
            ),
          );
        }),
      ),
    );

    return yield* connection.closed;
  }).pipe(
    Effect.scoped,
    Effect.catch(() => Effect.succeed({ code: ABNORMAL_CLOSURE, reason: "" })),
  );

  const afterClose = Effect.fn("webhooks.listen.afterClose")(function* (code: number) {
    if (code === RELAY_CLOSE_TOKEN_COLLISION) {
      // Another listener holds this token: rotate, persist, redial. Reconnect
      // through the same delay as a normal drop so a relay that rejects every
      // fresh token can't spin a zero-delay reconnect storm. There's no
      // registered endpoint to re-point (a dashboard endpoint needs a manual
      // URL update after a collision, which is rare).
      const rotated = generateRelayToken();
      yield* Ref.set(token, rotated);
      yield* log.debug("relay: token collision (1008), rotating token");
      yield* config.setRelayEntry(RELAY_KEY, { token: rotated }).pipe(
        Effect.catchCause(() => log.debug("relay: failed to persist rotated token")),
        Effect.uninterruptible,
      );
      return;
    }

    yield* log.debug(`relay: connection closed (code=${code}), reconnecting`);
    if (ndjson) {
      yield* log.data(JSON.stringify({ type: "reconnecting" }));
    } else {
      yield* log.ui(dim("relay connection lost — reconnecting…\n"));
    }
  });

  // Ctrl-C closes the scope in reverse: the relay loop stops (closing its
  // socket), then in-flight forwards drain, then any left are interrupted.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Ref.set(shuttingDown, true); // MUST precede opening the gate
      yield* setupDone.open;
      yield* Effect.timeoutOption(FiberSet.awaitEmpty(deliveries), SHUTDOWN_DRAIN_MS);
    }),
  );
  yield* Effect.forkScoped(
    session.pipe(
      Effect.flatMap(({ code }) => afterClose(code)),
      Effect.repeat(Schedule.spaced(RELAY_RECONNECT_DELAY_MS)),
    ),
  );

  // The spinner is a no-op in agent mode, so NDJSON stdout stays clean; on a
  // failed handshake it stops with "Failed".
  yield* output.withSpinner(
    "Connecting to the webhook relay…",
    Deferred.await(connected).pipe(
      Effect.timeoutOrElse({
        duration: FIRST_CONNECT_TIMEOUT_MS,
        orElse: () => Effect.fail(new RelayUnreachableError()),
      }),
    ),
  );

  const readyInfo = { relayUrl: relayReceiveUrl(yield* Ref.get(token)), forwardTo };
  if (ndjson) {
    yield* log.data(buildReadyLine(readyInfo));
  } else {
    yield* log.ui(formatReadyBanner(readyInfo));
    if (!options.token) yield* log.ui(formatUnpinnedTokenHint(yield* Ref.get(token)));
  }
  yield* setupDone.open;

  // listen never completes: it ends via Ctrl-C (130) or an unrecoverable error (1).
  return yield* Effect.never;
}, Effect.scoped);

/**
 * How long a Ctrl-C waits for `webhooks listen` to close its socket and drain
 * its forwards: the whole drain budget, as the legacy command's own SIGINT
 * handler did, rather than the shared 250ms cap.
 */
export const LISTEN_EXIT_HOLD_MS = SHUTDOWN_DRAIN_MS;

/**
 * Commander action for `clerk webhooks listen`.
 */
export async function webhooksListen(options: WebhooksListenOptions = {}): Promise<void> {
  await runCliEffect(webhooksListenProgram(options), MainLayer, {
    holdMs: LISTEN_EXIT_HOLD_MS,
  });
}
