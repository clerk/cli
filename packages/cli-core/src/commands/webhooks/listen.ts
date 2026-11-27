import { getRelayEntry, setRelayEntry } from "../../lib/config.ts";
import { EXIT_CODE, errorMessage, throwUsageError } from "../../lib/errors.ts";
import {
  beginInterrupt,
  CLI_SIGINT_HANDLER,
  exitInterrupted,
  reportAndExitInterrupted,
} from "../../lib/signals.ts";
import { withSpinner } from "../../lib/spinner.ts";
import { dim } from "../../startup/color.ts";
import type { Example } from "../../startup/help.ts";
import { log } from "../../lib/log.ts";
import { isAgent } from "../../startup/mode.ts";
import { buildForwardHeaders, forwardDelivery, parseHeaderFlag } from "./forward.ts";
import { RelayClient } from "./relay-client.ts";
import {
  decodeEventBody,
  encodeEventResponseFrame,
  generateRelayToken,
  relayReceiveUrl,
  type RelayEventFrame,
} from "./relay-protocol.ts";
import {
  buildEventLine,
  buildReadyLine,
  renderArrival,
  renderForwardDiagnostics,
  renderForwardResult,
  renderReadyBanner,
  renderUnpinnedTokenHint,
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

// The canonical "right way" to run `listen`, used in the command's help
// (index.ts) where a concrete, runnable URL is the most useful.
export const LISTEN_FORWARD_EXAMPLE: Example = {
  command: "clerk webhooks listen --forward-to http://localhost:3000/api/webhooks",
  description: "Forward webhook events to a local handler",
};

// Shown beneath the missing-`--forward-to` usage error. Mirrors the error's own
// `<url>` placeholder rather than a concrete URL, so the shape — not a specific
// value — is what stands out.
const MISSING_FORWARD_EXAMPLE: Example = {
  command: "clerk webhooks listen --forward-to <url>",
  description: "Forward webhook events to a local handler",
};

/** Relay tokens are `c_` + 10 base62 chars; the relay rejects other shapes. */
function assertRelayToken(token: string): void {
  if (!/^c_[0-9A-Za-z]{10}$/.test(token)) {
    throwUsageError(
      `Invalid --token "${token}". A relay token is \`c_\` followed by 10 base62 chars (e.g. c_AbCd123456).`,
    );
  }
}

// Validated manually (not Commander's .requiredOption) so a missing/invalid
// value is OUR usage error — JSON in agent mode, not Commander's plain text.
function assertForwardTo(forwardTo: string | undefined): string {
  if (!forwardTo)
    throwUsageError("--forward-to <url> is required.", undefined, undefined, [
      MISSING_FORWARD_EXAMPLE,
    ]);
  let url: URL;
  try {
    url = new URL(forwardTo);
  } catch {
    return throwUsageError(
      `Invalid --forward-to URL "${forwardTo}". Expected http:// or https:// (e.g. http://localhost:3000).`,
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throwUsageError(
      `--forward-to must use http:// or https://; got "${url.protocol.replace(":", "")}://".`,
    );
  }
  return forwardTo;
}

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

export async function webhooksListen(options: WebhooksListenOptions = {}): Promise<void> {
  const ndjson = Boolean(options.json) || isAgent();
  const forwardTo = assertForwardTo(options.forwardTo);

  if (options.token) assertRelayToken(options.token);

  const extraHeaders = new Headers();
  for (const raw of options.header ?? []) {
    const [key, value] = parseHeaderFlag(raw);
    if (key.toLowerCase().startsWith("svix-")) {
      log.warn(`--header: "${key}" can't be overridden — delivery svix-* headers always win.`);
      continue;
    }
    extraHeaders.append(key, value);
  }

  // Persist the token so the inbox URL stays stable across runs; --token pins
  // an explicit one. No Clerk backend is involved.
  const existing = await getRelayEntry(RELAY_KEY);
  const token = options.token ?? existing?.token ?? generateRelayToken();
  if (token !== existing?.token) await setRelayEntry(RELAY_KEY, { token });

  const inFlight = new Set<Promise<void>>();
  let tokenRotationTask: Promise<void> | undefined;
  let client: RelayClient | undefined;
  let shuttingDown = false;

  // Deliveries can arrive the moment the relay handshake completes, but the
  // ready banner/line must print first. Gate processing until setup is done;
  // the SIGINT path also resolves it so the drain can never hang.
  const { promise: setupGate, resolve: resolveSetupGate } = Promise.withResolvers<void>();

  // Own SIGINT handling, registered BEFORE the socket opens. The global handler
  // would fire first and exit without draining, so remove it: close the socket,
  // drain in-flight forwards, then exit 130. A running relay is an operation,
  // not a wait, so the code is always 130 — `exitInterrupted` re-raises it so a
  // wrapping shell script sees a real signal death.
  process.removeListener("SIGINT", CLI_SIGINT_HANDLER);
  process.on("SIGINT", () => {
    if (shuttingDown) {
      // Double Ctrl+C: force-quit immediately, skipping the telemetry flush the
      // drain would otherwise do. `return` because a stubbed `process.exit`
      // under test would otherwise fall through and start a second drain.
      return exitInterrupted(EXIT_CODE.SIGINT);
    }
    void (async () => {
      beginInterrupt(); // latch the interrupt so the drain can still exit by signal
      shuttingDown = true; // MUST precede resolveSetupGate so processDelivery short-circuits
      resolveSetupGate(); // gated deliveries must settle or the drain hangs
      client?.stop();
      const pending = [...inFlight, ...(tokenRotationTask ? [tokenRotationTask] : [])];
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
      ]);
      // Reports the interrupt before dying, exactly as the global handler does.
      // Draining makes the shutdown clean, not the run successful, so this stays
      // an abort — `listen` ends no other way.
      await reportAndExitInterrupted(EXIT_CODE.SIGINT);
      // The drain is fire-and-forget, so an unobserved rejection anywhere above
      // — `client.stop()`, the lazy telemetry import — would leave the process
      // alive and never reach the signal death this command promises. Exit by
      // signal anyway; a failed drain is still an interrupt.
    })().catch(() => exitInterrupted(EXIT_CODE.SIGINT));
  });

  async function processDelivery(
    event: RelayEventFrame,
    reply: (frame: string) => void,
  ): Promise<void> {
    await setupGate;
    if (shuttingDown) return;

    const body = decodeEventBody(event);
    const svixId = event.headers["svix-id"] ?? event.id;
    const eventType = extractEventType(body);

    if (!ndjson) renderArrival(eventType, svixId);

    const outcome = await forwardDelivery({
      forwardTo,
      method: event.method,
      headers: buildForwardHeaders(event.headers, extraHeaders),
      body,
    });
    reply(
      encodeEventResponseFrame({
        id: event.id,
        status: outcome.status,
        headers: outcome.headers,
        bodyB64: outcome.bodyB64,
      }),
    );

    if (ndjson) {
      log.data(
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

    renderForwardResult(outcome, event.method, forwardPath(forwardTo));
    renderForwardDiagnostics(outcome, svixId);
  }

  client = new RelayClient({
    token,
    onEvent: (event, reply) => {
      const task = processDelivery(event, reply).catch((error) => {
        log.warn(`relay: delivery dropped: ${errorMessage(error)}`);
      });
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
    },
    onTokenRotated: async (newToken) => {
      // Persist the new token so the next run reuses it. There's no registered
      // endpoint to re-point (a dashboard endpoint needs a manual URL update
      // after a collision, which is rare).
      tokenRotationTask = setRelayEntry(RELAY_KEY, { token: newToken });
      return tokenRotationTask;
    },
    onReconnect: () => {
      if (ndjson) {
        log.data(JSON.stringify({ type: "reconnecting" }));
      } else {
        log.ui(dim("relay connection lost — reconnecting…\n"));
      }
    },
  });

  // Spinner is a no-op in agent/--json mode (isHuman() guard in lib/spinner.ts),
  // so NDJSON stdout stays clean; on a failed handshake it stops with "Failed".
  await withSpinner("Connecting to the webhook relay…", async () => client.start());

  const readyInfo = { relayUrl: relayReceiveUrl(client.token), forwardTo };
  if (ndjson) {
    log.data(buildReadyLine(readyInfo));
  } else {
    renderReadyBanner(readyInfo);
    if (!options.token) renderUnpinnedTokenHint(client.token);
  }
  resolveSetupGate();

  // listen never exits 0: it ends via SIGINT (130) or an unrecoverable error (1).
  await new Promise<never>(() => {});
}
