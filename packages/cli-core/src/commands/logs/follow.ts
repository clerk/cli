/**
 * `clerk logs --follow` — print the normal backfill, then keep polling
 * `GET /v1/logs` for new logs, oldest first, until Ctrl-C.
 *
 * Logs reach the API through a pipeline, so one can show up after a newer one
 * was already printed. Each poll therefore looks back {@link LOOKBACK_MS}
 * before the newest `event_time` printed, and skips the logs it already
 * printed by ID. Only the IDs inside that window are kept, so memory is bounded
 * by how many logs the window holds, however long the command runs.
 *
 * The lookback never reaches more than {@link MAX_DELAY_MS} behind the API's
 * clock, so a quiet stretch doesn't make every poll rescan everything since
 * the last log. A log that takes longer than that to reach the API is missed.
 *
 * `--follow` is for live debugging. Exporting or syncing logs through the
 * Backend API isn't allowed; log drains do that.
 */

import { Cause, Clock, Effect, Exit, Result } from "effect";
import { HttpClientError, HttpClientRequest } from "effect/http";
import { resolveBapiSecretKey } from "../../lib/bapi-command.ts";
import { Bapi } from "../../lib/bapi.ts";
import { Environment } from "../../lib/environment.ts";
import { BapiRequestError, failureMessage, UsageError, withBapiContext } from "../../lib/errors.ts";
import { normalizeApiPath, type PassthroughResponse } from "../../lib/fetch.ts";
import { Log } from "../../lib/log.ts";
import { Mode } from "../../lib/mode.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { bold, cyan, dim } from "../../startup/color.ts";
import { parseApiBody } from "../../startup/errors.ts";
import { isInsideGutter } from "../../startup/log.ts";
import { resolveFilters, resolveTimeRange } from "./filters.ts";
import { resolveListView } from "./grouped.ts";
import {
  buildListPath,
  DEFAULT_LIMIT,
  fetchLogs,
  MAX_PAGE_SIZE,
  MAX_REQUESTS,
  readLogsPage,
  repeatedCursor,
  type ListQuery,
  type LogsListOptions,
} from "./list.ts";
import {
  formatLogLocation,
  formatLogTime,
  formatPayload,
  LOGS_API_VERSION,
  logColumnHeaders,
  type Log as LogEntry,
} from "./shared.ts";

export type LogsFollowOptions = LogsListOptions & { follow?: boolean };

export const DEFAULT_FOLLOW_INTERVAL_MS = 2_000;
export const MIN_FOLLOW_INTERVAL_MS = 1_000;
/** First backoff after a transient failure; it doubles per attempt up to {@link MAX_RETRY_DELAY_MS}. */
export const BASE_RETRY_DELAY_MS = 1_000;
export const MAX_RETRY_DELAY_MS = 30_000;
/** How long transient failures may go on, with no successful request between them, before the follow gives up. */
export const RETRY_GIVE_UP_MS = 5 * 60_000;
/**
 * How long one request may take before it is abandoned and retried like a
 * network error. Without it, a connection that stops answering would hang the
 * follow forever, with no error and no new logs.
 */
export const REQUEST_TIMEOUT_MS = 30_000;
/**
 * How far before the newest log printed each poll looks, so a log the pipeline
 * delivers late still gets printed (out of order, after newer ones).
 */
export const LOOKBACK_MS = 10_000;
/**
 * The longest a log is assumed to take to reach the API after its
 * `event_time`. No poll looks further back than this before the API's clock,
 * so a follow that has printed nothing for a while scans at most this window
 * instead of everything since its last log. A log that takes longer is missed.
 * A guess for now: tune it once the pipeline's arrival delay is measured.
 */
export const MAX_DELAY_MS = 5 * 60_000;

/**
 * The poll interval, or a usage error for a flag `--follow` can't honor.
 * Raised before a key is resolved or a request is made.
 */
export const resolveFollowOptions = Effect.fn("logs.follow.resolveOptions")(function* (
  options: LogsFollowOptions,
) {
  // A follow has no end, so an upper bound would stop it from ever printing
  // anything new.
  if (options.to !== undefined) {
    return yield* new UsageError({
      message: "--follow can't be combined with --to, since new logs are always later.",
    });
  }
  // The backfill always starts at the newest logs, which is where following
  // picks up; a cursor points somewhere older.
  if (options.cursor !== undefined) {
    return yield* new UsageError({ message: "--follow can't be combined with --cursor." });
  }
  // A group summarizes a flow that may still be going, and the grouped view
  // only pages forward from the newest, so it has no meaning for a stream.
  if (options.grouped) {
    return yield* new UsageError({ message: "--follow can't be combined with --grouped." });
  }
  // Rejects --group-type and --status, which need --grouped.
  yield* resolveListView(options);

  const interval = options.interval ?? DEFAULT_FOLLOW_INTERVAL_MS;
  if (interval < MIN_FOLLOW_INTERVAL_MS) {
    return yield* new UsageError({ message: "--interval must be at least 1s." });
  }
  return interval;
});

/**
 * Which logs have been printed, as far as the next poll can return them: the
 * newest `event_time` printed, and the ID and `event_time` of every log printed
 * since the window's start.
 */
export class FollowWindow {
  private readonly seen = new Map<string, number>();
  private newest: number | undefined;
  private apiNow: number;

  /**
   * @param anchor Where the window ends until a log is printed: the API's
   *   clock when the backfill ran.
   * @param floor The oldest `event_time` the follow may print. Older logs
   *   belong to the backfill, even when it left them out.
   */
  constructor(
    private readonly anchor: number,
    private readonly floor?: number,
  ) {
    this.apiNow = anchor;
  }

  /** Record the API's clock as of the latest response. */
  observe(apiNow: number): void {
    this.apiNow = apiNow;
  }

  /**
   * The `event_time_after` for the next poll: {@link LOOKBACK_MS} before the
   * newest log printed, but no more than {@link MAX_DELAY_MS} before the API's
   * clock, and never before the floor.
   */
  get after(): number {
    const after = Math.max((this.newest ?? this.anchor) - LOOKBACK_MS, this.apiNow - MAX_DELAY_MS);
    return this.floor === undefined ? after : Math.max(after, this.floor);
  }

  /** Whether `entry`, returned by a poll from `from`, hasn't been printed yet. */
  isNew(entry: LogEntry, from: number = this.after): boolean {
    // An older log can only be one printed before its ID was let go.
    return entry.event_time >= from && !this.seen.has(entry.id);
  }

  /** Record `entry` as printed. */
  mark(entry: LogEntry): void {
    this.seen.set(entry.id, entry.event_time);
    if (this.newest === undefined || entry.event_time > this.newest) this.newest = entry.event_time;
  }

  /**
   * Forget the IDs no poll can return again: those older than the window, or
   * than `keepFrom` while a poll from there is still being finished.
   */
  evict(keepFrom?: number): void {
    const cutoff = keepFrom === undefined ? this.after : Math.min(this.after, keepFrom);
    for (const [id, time] of this.seen) {
      if (time < cutoff) this.seen.delete(id);
    }
  }

  /** IDs remembered. For tests: it never holds more than the window's logs. */
  get size(): number {
    return this.seen.size;
  }
}

/** When the API sent a response, from its `Date` header (whole seconds, rounded down). */
function responseTime(response: PassthroughResponse): number | undefined {
  const date = Date.parse(response.headers.date ?? "");
  return Number.isNaN(date) ? undefined : date;
}

/** API pages come newest first; a stream reads oldest first. */
function chronological(logs: LogEntry[]): LogEntry[] {
  return logs.toReversed().sort((a, b) => a.event_time - b.event_time);
}

/** Whether a failed request is worth retrying: network trouble, a 5xx or a 429. */
export function isTransientError(error: unknown): boolean {
  if (error instanceof BapiRequestError) return error.status === 429 || error.status >= 500;
  // The request never getting an answer: a refused or reset connection, DNS,
  // a dropped network, or a request that hit {@link REQUEST_TIMEOUT_MS}. The
  // CLI's own checks (an unexpected body, a repeated cursor) won't change on
  // a retry.
  return HttpClientError.isHttpClientError(error);
}

/** Seconds from a 429's `Retry-After` header, if it has a usable one. */
function retryAfterMs(error: unknown): number | undefined {
  if (!(error instanceof BapiRequestError) || error.status !== 429) return undefined;
  const seconds = Number(error.headers?.["retry-after"]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : undefined;
}

/** Backoff before retry `attempt` (1-based): doubling from 1s, capped at 30s, or the 429's `Retry-After`. */
export function retryDelayMs(error: unknown, attempt: number): number {
  const backoff = Math.min(BASE_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
  const requested = retryAfterMs(error);
  return requested === undefined ? backoff : Math.min(requested, MAX_RETRY_DELAY_MS);
}

function describeFailure(error: FollowRequestError): string {
  if (error instanceof BapiRequestError) {
    return `${error.status}: ${parseApiBody(error.status, error.body).message}`;
  }
  return failureMessage(error);
}

/** What one follow request can fail with, after its retries. */
type FollowRequestError = BapiRequestError | HttpClientError.HttpClientError;

/**
 * A request abandoned after {@link REQUEST_TIMEOUT_MS}, as a failed connection
 * whose cause is the `TimeoutError` an aborted `fetch` rejects with. A follow
 * that gives up on it reports "The operation timed out.", not the
 * `BapiTimeoutError` other commands report for a slow request.
 */
export const requestTimeoutError = (url: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request: HttpClientRequest.get(url),
      cause: new DOMException("The operation timed out.", "TimeoutError"),
    }),
  });

/**
 * One `GET` at the pinned API version, keeping the response headers for
 * their `Date`, abandoned after {@link REQUEST_TIMEOUT_MS} like a request that
 * never got an answer.
 */
const sendRequest = Effect.fn("logs.follow.sendRequest")(function* (
  path: string,
  secretKey: string,
) {
  const { bapiBaseUrl } = yield* Environment;
  const bapi = yield* Bapi;
  return yield* bapi
    .passthrough("GET", path, secretKey, undefined, { apiVersion: LOGS_API_VERSION })
    .pipe(
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT_MS,
        orElse: () => Effect.fail(requestTimeoutError(`${bapiBaseUrl}${normalizeApiPath(path)}`)),
      }),
    );
});

/**
 * A request that retries transient failures, warning before each wait, until
 * it succeeds or fails for good. Each attempt is abandoned after
 * {@link REQUEST_TIMEOUT_MS} and retried. A follow is meant to outlast a short
 * outage, so it gives up only after {@link RETRY_GIVE_UP_MS} of failures with
 * no successful request in between, with the last error.
 */
function retryingRequest(secretKey: string) {
  // When the current run of failures started. Shared by every request, so a
  // failure that alternates between pages still counts as one outage.
  let failingSince: number | undefined;
  return Effect.fn("logs.follow.retryingRequest")(function* (path: string) {
    const log = yield* Log;
    for (let attempt = 1; ; attempt++) {
      const outcome = yield* Effect.result(sendRequest(path, secretKey));
      if (Result.isSuccess(outcome)) {
        failingSince = undefined;
        return outcome.success;
      }
      const error = outcome.failure;
      if (!isTransientError(error)) return yield* Effect.fail(error);
      const now = yield* Clock.currentTimeMillis;
      failingSince ??= now;
      if (now - failingSince >= RETRY_GIVE_UP_MS) {
        yield* log.warn(
          `Fetching logs has failed for ${RETRY_GIVE_UP_MS / 60_000} minutes. Giving up.`,
        );
        return yield* Effect.fail(error);
      }
      const wait = retryDelayMs(error, attempt);
      yield* log.warn(
        `Fetching logs failed (${describeFailure(error)}). Retrying in ${Math.ceil(wait / 1_000)}s (attempt ${attempt}).`,
      );
      yield* Effect.sleep(wait);
    }
  });
}

/** Where a poll that hit {@link MAX_REQUESTS} stopped, so the next one picks up there. */
export type PollResume = { after: number; startingAfter: string };

/**
 * Every log at or after `after`, newest first, paging while the API says
 * there may be more. Each poll's window is only as old as the lookback, so this
 * is normally one request. A poll that hits {@link MAX_REQUESTS} hands back
 * where it stopped instead of dropping the rest. A failure mid-poll keeps the
 * pages already fetched, so they still get printed, and so does a stop: each
 * page's logs are appended to `logs` as they arrive.
 */
const poll = Effect.fn("logs.follow.poll")(function* <E, R>(
  request: (path: string) => Effect.Effect<unknown, E, R>,
  after: number,
  base: ListQuery,
  startingAfter: string | undefined,
  logs: LogEntry[],
) {
  const query: ListQuery = { range: { after }, filters: base.filters };
  let cursor = startingAfter;

  for (let requests = 0; requests < MAX_REQUESTS; requests++) {
    const attempt = yield* Effect.result(
      request(buildListPath(MAX_PAGE_SIZE, cursor, query)).pipe(
        Effect.flatMap((body) => readLogsPage(body)),
      ),
    );
    if (Result.isFailure(attempt)) {
      if (logs.length > 0) return { logs, error: attempt.failure };
      return yield* Effect.fail(attempt.failure);
    }
    const page = attempt.success;
    logs.push(...page.data);

    const next = page.cursor?.starting_after ?? undefined;
    if (page.cursor?.next_page_status === "false" || !next) return { logs };
    if (next === cursor) {
      const error = repeatedCursor();
      if (logs.length > 0) return { logs, error };
      return yield* Effect.fail(error);
    }
    cursor = next;
  }
  yield* Log.use((log) =>
    log.warn(
      `A poll reached ${MAX_REQUESTS} requests. Catching up on the older logs next, so they print after newer ones.`,
    ),
  );
  return { logs, resume: { after, startingAfter: cursor! } satisfies PollResume };
});

/** Minimum column widths of a streamed line; a longer value pushes the rest of its line right. */
const LINE_WIDTHS = {
  time: 8,
  type: 28,
  /** A Clerk ID: a 4-5 character prefix and 27 characters. */
  id: 32,
  location: 20,
} as const;

function cell(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - Bun.stringWidth(text)));
}

/**
 * The table's columns as fixed-width cells, since a stream can't size its
 * columns from rows it hasn't seen. `PAYLOAD` goes last (after `LOG ID`, unlike
 * the table) because it is the one column with no natural width.
 */
function streamLine(cells: {
  time: string;
  type: string;
  actor: string;
  subject: string;
  location: string;
  id: string;
  payload?: string;
}): string {
  const fixed = [
    cell(cells.time, LINE_WIDTHS.time),
    cell(cells.type, LINE_WIDTHS.type),
    cell(cells.actor, LINE_WIDTHS.id),
    cell(cells.subject, LINE_WIDTHS.id),
    cell(cells.location, LINE_WIDTHS.location),
  ];
  const tail =
    cells.payload === undefined ? [cells.id] : [cell(cells.id, LINE_WIDTHS.id), cells.payload];
  return [...fixed, ...tail].join("  ").trimEnd();
}

export function formatFollowHeader(showPayload: boolean): string {
  const [time, type, actor, subject, location] = logColumnHeaders(false).map((header) =>
    bold(header),
  );
  return streamLine({
    time: time!,
    type: type!,
    actor: actor!,
    subject: subject!,
    location: location!,
    id: bold("LOG ID"),
    payload: showPayload ? bold("PAYLOAD") : undefined,
  });
}

export function formatFollowLine(entry: LogEntry, showPayload: boolean, now: Date): string {
  return streamLine({
    time: formatLogTime(entry.event_time, now),
    type: cyan(entry.type),
    actor: entry.actor || dim("-"),
    subject: entry.subject || dim("-"),
    location: formatLogLocation(entry) || dim("-"),
    id: dim(entry.id),
    payload: showPayload ? formatPayload(entry.payload) || dim("-") : undefined,
  });
}

/**
 * `clerk logs --follow` as an Effect program. It runs until interrupted:
 * Ctrl-C interrupts it through `runCliEffect`, which cancels the sleep or the
 * request in flight and exits 130. Logs already fetched when it lands are
 * printed first.
 */
export const logsFollowProgram = Effect.fn("logs.follow")(function* (
  options: LogsFollowOptions = {},
) {
  const output = yield* Output;
  const log = yield* Log;
  const mode = yield* Mode;
  const json = Boolean(options.json) || mode.isAgent;
  const showPayload = options.fields !== undefined;
  const interval = yield* resolveFollowOptions(options);
  const range = yield* resolveTimeRange(options, yield* Clock.currentTimeMillis);
  const filters = yield* resolveFilters(options);
  const secretKey = yield* resolveBapiSecretKey({
    secretKey: options.secretKey,
    app: options.app,
    instance: options.instance,
    cwd: options.cwd ?? process.cwd(),
  });

  const print = (entry: LogEntry) =>
    json
      ? log.data(JSON.stringify(entry))
      : Effect.flatMap(Clock.currentTimeMillis, (now) =>
          log.info(formatFollowLine(entry, showPayload, new Date(now))),
        );

  const follow = Effect.gen(function* () {
    if (!json) {
      yield* log.info(dim("Printing new logs as they arrive. Press Ctrl-C to stop."));
      yield* log.info(formatFollowHeader(showPayload));
    }

    const retrying = retryingRequest(secretKey);
    const query: ListQuery = { range, filters };

    // The API's clock as of the latest response, from its `Date` header, or
    // the local clock read before the request without one.
    let latestApiNow: number | undefined;
    const request = Effect.fn("logs.follow.request")(function* (path: string) {
      const sentAt = yield* Clock.currentTimeMillis;
      const response = yield* retrying(path);
      latestApiNow = responseTime(response) ?? sentAt;
      return response;
    });

    // The API's clock when the backfill started, from its first response's
    // `Date` header (or the local clock, read before the request, without one).
    let serverNow: number | undefined;
    const startedAt = yield* Clock.currentTimeMillis;
    const backfillRequest = (path: string) =>
      request(path).pipe(
        Effect.map((response) => {
          serverNow ??= responseTime(response);
          return response.body;
        }),
        withBapiContext("Failed to list logs"),
      );

    // Interrupted mid-backfill, the pages already fetched still get printed.
    const fetched: LogEntry[] = [];
    const outcome = yield* fetchLogs<LogEntry, FollowRequestError, Bapi | Environment | Log>(
      backfillRequest,
      options.limit ?? DEFAULT_LIMIT,
      undefined,
      query,
      fetched,
    ).pipe(Effect.onInterrupt(() => Effect.forEach(chronological(fetched), print)));
    const backfill = chronological(outcome.result.data);
    for (const entry of backfill) yield* print(entry);
    if (outcome.error) return yield* Effect.fail(outcome.error);

    // With nothing printed yet, the window ends at the API's clock when the
    // backfill ran, so local clock skew can't open a gap or replay old logs.
    // Not at `searched_to`: a first page searches up to 5 minutes past the
    // API's clock, and anchoring there would skip the logs of those minutes.
    // When `--limit` cut the backfill short, the logs older than the oldest one
    // it printed were left out on purpose, so the follow doesn't print them
    // either.
    const truncated = outcome.result.cursor.next !== null;
    const printed = new FollowWindow(
      Math.min(outcome.result.cursor.searched_to ?? Infinity, serverNow ?? startedAt),
      truncated && backfill.length > 0 ? backfill[0]!.event_time + 1 : range.after,
    );
    for (const entry of backfill) printed.mark(entry);

    const pollRequest = (path: string) =>
      request(path).pipe(
        Effect.map((response) => response.body),
        withBapiContext("Failed to follow logs"),
      );

    let resume: PollResume | undefined;
    while (true) {
      // A poll cut short at the request cap carries on at once.
      if (!resume) yield* Effect.sleep(interval);

      if (latestApiNow !== undefined) printed.observe(latestApiNow);
      const from = resume?.after ?? printed.after;
      const printNew = (logs: LogEntry[]) =>
        Effect.forEach(chronological(logs), (entry) =>
          printed.isNew(entry, from)
            ? Effect.andThen(
                print(entry),
                Effect.sync(() => printed.mark(entry)),
              )
            : Effect.void,
        );

      const fetchedLogs: LogEntry[] = [];
      const result = yield* poll(pollRequest, from, query, resume?.startingAfter, fetchedLogs).pipe(
        Effect.onInterrupt(() => printNew(fetchedLogs)),
      );
      yield* printNew(result.logs);
      if (result.error !== undefined) return yield* Effect.fail(result.error);
      resume = result.resume;
      if (latestApiNow !== undefined) printed.observe(latestApiNow);
      printed.evict(resume?.after);
    }
  });

  // The frame closes as "Stopped following" on Ctrl-C, which is how a follow
  // normally ends, and as "Failed" when an error stopped it.
  if (json || !mode.isHuman || isInsideGutter()) return yield* follow;
  return yield* Effect.acquireUseRelease(
    output.intro("Following logs"),
    () => follow,
    (_, exit) =>
      output.outro(
        Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause) ? "Failed" : "Stopped following",
      ),
  );
});

/**
 * Commander action for `clerk logs --follow`.
 */
export async function follow(options: LogsFollowOptions = {}): Promise<void> {
  await runCliEffect(logsFollowProgram(options), MainLayer);
}
