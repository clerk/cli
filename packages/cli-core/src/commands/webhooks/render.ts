/**
 * Rendering for `webhooks listen`. Human output is returned as pre-formatted
 * text for `Log.ui` — every other stderr channel shares a 5-then-suppress
 * throttle per 1s window that would eat delivery bursts.
 */

import { bold, cyan, dim, green, red, yellow } from "../../startup/color.ts";
import type { ForwardOutcome } from "./forward.ts";

export interface ReadyInfo {
  relayUrl: string;
  forwardTo: string;
}

/** NDJSON ready line (stdout in agent/--json mode). */
export function buildReadyLine(info: ReadyInfo): string {
  return JSON.stringify({
    type: "ready",
    relay_url: info.relayUrl,
    forward_to: info.forwardTo,
  });
}

/** NDJSON per-delivery line; saved to a file it feeds `verify --delivery`. */
export function buildEventLine(args: {
  svixId: string;
  eventType: string;
  headers: Record<string, string>;
  bodyB64: string;
  forwardStatus: number | null;
  latencyMs: number;
}): string {
  return JSON.stringify({
    type: "event",
    svix_id: args.svixId,
    event_type: args.eventType,
    headers: args.headers,
    body_b64: args.bodyB64,
    forward_status: args.forwardStatus,
    latency_ms: args.latencyMs,
  });
}

export function formatReadyBanner(info: ReadyInfo): string {
  return [
    "",
    `${bold("Webhook relay ready")}`,
    `  URL:             ${info.relayUrl}`,
    `  Forwarding to:   ${info.forwardTo}`,
    `  Verification:    ${dim("off (no signing secret; verify with your Dashboard endpoint secret)")}`,
    "",
    `  ${dim("Add this Relay URL as an endpoint in the Clerk Dashboard to receive real events:")}`,
    `    ${cyan(info.relayUrl)}`,
    `  ${dim("Open the Dashboard webhooks page to add it:")}`,
    `    ${cyan("https://dashboard.clerk.com/last-active?path=webhooks")}`,
    `  ${dim("Or POST any JSON to the Relay URL above to inject a test delivery.")}`,
    `  ${dim("Press Ctrl+C to stop.")}`,
    "",
    "",
  ].join("\n");
}

/**
 * Shown after the ready banner when `listen` ran WITHOUT `--token`: the relay
 * token was auto-generated and isn't guaranteed stable (it can differ across
 * machines, a cleared config, or a rare token collision). Nudge toward pinning
 * a fixed, shareable URL — ideally the current one, so it never moves.
 */
export function formatUnpinnedTokenHint(token: string): string {
  return (
    yellow("  ! Using an auto-generated relay token — it can change across machines,\n") +
    yellow("    a cleared config, or a rare token collision.\n") +
    dim("    To lock this exact URL, always pass --token:\n") +
    dim(`      clerk webhooks listen --token ${token} --forward-to <url>\n`) +
    dim("    Generate a fresh token anytime with: clerk webhooks token\n\n")
  );
}

/** Local wall-clock time of `epochMillis` as `HH:MM:SS`. */
function timeOfDay(epochMillis: number): string {
  return new Date(epochMillis).toTimeString().slice(0, 8);
}

export function formatArrival(eventType: string, svixId: string, now: number): string {
  return `${dim(timeOfDay(now))} ${cyan("-->")} ${eventType} ${dim(svixId)}\n`;
}

export function formatForwardResult(
  outcome: ForwardOutcome,
  method: string,
  path: string,
  now: number,
): string {
  const color = outcome.status >= 500 ? red : outcome.status >= 400 ? yellow : green;
  return `${dim(timeOfDay(now))} ${color(`<-- ${outcome.status}`)} ${method} ${path} ${dim(`${outcome.latencyMs}ms`)}\n`;
}

const BODY_PREVIEW_LIMIT = 500;

/** A hint for a failed or suspicious forward; empty when there is nothing to say. */
export function formatForwardDiagnostics(outcome: ForwardOutcome, svixId: string): string {
  if (outcome.failed) {
    return (
      yellow(`  ! could not reach the local handler: ${outcome.bodyText}\n`) +
      dim("    Is your dev server running on the --forward-to URL?\n")
    );
  }

  if (outcome.status === 401) {
    return (
      yellow("  ! 401 from your handler — the webhook route is likely protected.\n") +
      dim(
        "    Make sure neither your middleware nor the route handler calls auth.protect() for /api/webhooks(.*).\n",
      )
    );
  }

  if (outcome.status === 400) {
    return (
      yellow("  ! 400 from your handler — usually a signature check on a parsed body.\n") +
      dim(
        "    Pass the RAW request body to verifyWebhook(); read it before any JSON body parsing.\n",
      )
    );
  }

  if (outcome.status >= 500) {
    const preview =
      outcome.bodyText.length > BODY_PREVIEW_LIMIT
        ? `${outcome.bodyText.slice(0, BODY_PREVIEW_LIMIT)}...`
        : outcome.bodyText;
    return (
      yellow(`  ! ${outcome.status} from your handler. Response body:\n`) +
      (preview ? `    ${preview}\n` : dim("    (empty)\n")) +
      dim(`    Fix the handler, then re-trigger the event (delivery ${svixId}).\n`)
    );
  }

  return "";
}
