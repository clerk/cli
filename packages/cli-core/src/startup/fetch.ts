/**
 * fetch() wrapper that emits consistent debug logs for the request and,
 * on a non-ok response, the response body. The caller still owns error
 * construction and body parsing.
 *
 * Only the code that must run without loading Effect uses it: the telemetry
 * send and the post-command update check. Everything else makes its requests
 * through `ClerkHttpClient` in `lib/fetch.ts`, which logs the same lines.
 * See `.claude/rules/debug-logging.md`.
 */

import { log } from "./log.ts";
import { interruptSignal } from "./signals.ts";
import { withNetworkAccess } from "./host-execution.ts";
import { buildUserAgent } from "./user-agent.ts";
import { optOutEnvVar } from "./env-signals.ts";
import { getTelemetryDisabled, getTelemetryNoticeShown } from "./config.ts";
import { IS_DEV_BUILD } from "./version.ts";

let omitAnalyticsPromise: Promise<boolean> | undefined;
let migrateRequests = false;

/** Test-only: recompute the User-Agent on the next request. */
export function _resetUserAgentCache(): void {
  omitAnalyticsPromise = undefined;
  migrateRequests = false;
}

/**
 * Mark the rest of this process's Backend API requests as `clerk migrate`'s:
 * their User-Agent gains a `migrate` segment, under the same opt-outs as
 * `AIAgent`. The `UserAgent` service in `lib/user-agent.ts` reads the same
 * mark, so the `clerk migrate` registrant can set it before its handler loads.
 */
export function markMigrateRequests(): void {
  migrateRequests = true;
}

/** Whether {@link markMigrateRequests} has marked this process's requests. */
export function migrateRequestsMarked(): boolean {
  return migrateRequests;
}

async function resolveUserAgent(tag: string): Promise<string> {
  // The AIAgent and migrate segments exist purely for analytics, so they
  // honor the telemetry opt-outs (env vars and `clerk telemetry disable`)
  // and, like the events, stay absent from dev builds (unless
  // CLERK_TELEMETRY_URL lifts that, as in telemetryEnabled, which this module
  // can't import) and until the disclosure notice has been shown — CI exempt,
  // matching showTelemetryNoticeOnce.
  omitAnalyticsPromise ??= (async () => {
    const beforeDisclosure =
      !process.env.CI && !(await getTelemetryNoticeShown().catch(() => false));
    return (
      optOutEnvVar(process.env) !== null ||
      (IS_DEV_BUILD && !process.env.CLERK_TELEMETRY_URL) ||
      beforeDisclosure ||
      (await getTelemetryDisabled().catch(() => true))
    );
  })();
  const omitAnalyticsSegments = await omitAnalyticsPromise;
  return buildUserAgent(process.env, {
    agentToken: !omitAnalyticsSegments,
    // Only Clerk's Backend API logs count migrations, so no other host
    // learns of one.
    migrate: migrateRequests && tag === "bapi" && !omitAnalyticsSegments,
  });
}

export type LoggedFetchInit = RequestInit & {
  tag: string;
  bestEffort?: boolean;
  /**
   * Survives Ctrl-C. Only for the shutdown telemetry flush, which runs *after*
   * the interrupt has aborted everything and exists to report that very
   * interrupt — without this it would cancel itself before it could send.
   */
  ignoreInterrupt?: boolean;
};

/** Ctrl-C aborts the request, without discarding a caller's own timeout signal. */
function interruptSignalFor(
  own: RequestInit["signal"],
  ignoreInterrupt: boolean | undefined,
): RequestInit["signal"] {
  if (ignoreInterrupt) return own;
  return own ? AbortSignal.any([own, interruptSignal()]) : interruptSignal();
}

export async function loggedFetch(url: URL | string, options: LoggedFetchInit): Promise<Response> {
  const { tag, bestEffort, ignoreInterrupt, ...init } = options;
  const method = init.method ?? "GET";
  const urlStr = url.toString();
  const headers = new Headers(init.headers);
  if (!headers.has("user-agent")) headers.set("User-Agent", await resolveUserAgent(tag));
  log.debug(`${tag}: ${method} ${urlStr}`);
  const signal = interruptSignalFor(init.signal, ignoreInterrupt);
  const response = await withNetworkAccess(
    { operation: "connect", target: urlStr, label: tag, bestEffort },
    async () => fetch(url, { ...init, headers, signal }),
  );
  if (!response.ok) {
    // Clone so the caller can still consume the body for error construction.
    const body = await response.clone().text();
    log.debug(`${tag}: ${response.status} ${method} ${urlStr} — ${body}`);
  }
  return response;
}
