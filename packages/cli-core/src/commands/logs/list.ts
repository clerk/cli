/**
 * `clerk logs list` (also `clerk logs`) — the instance's Application Logs,
 * newest first, from `GET /v1/logs`.
 *
 * The API scans one time window per request, sized from the instance's event
 * rate, so a page can come back short or empty with `next_page_status:
 * "unknown"` while older events remain. The command keeps paging until it has
 * `--limit` logs or the API says there are no more, so an empty window never
 * reads as "no logs".
 */

import { Effect, Result } from "effect";
import type { HttpClientError } from "effect/http";
import { resolveBapiSecretKey } from "../../lib/bapi-command.ts";
import type { Bapi } from "../../lib/bapi.ts";
import {
  type BapiRequestError,
  BapiResponseError,
  UsageError,
  withBapiContext,
} from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { bold, dim } from "../../startup/color.ts";
import {
  formatLogRange,
  isObject,
  logColumnHeaders,
  logRowCells,
  logsRequest,
  pad,
  unexpectedResponse,
  type Log as LogEntry,
  type LogListCursor,
  type LogListItem,
  type LogListPage,
  type LogsTargetingOptions,
} from "./shared.ts";
import {
  resolveFilters,
  resolveTimeRange,
  type LogFilterOptions,
  type LogFilters,
  type TimeRange,
} from "./filters.ts";
import {
  formatGroupedTable,
  GROUPED_MAX_LIMIT,
  groupedCount,
  resolveListView,
  type GroupedOptions,
} from "./grouped.ts";
import type { TimeRangeOptions } from "./time.ts";

export type LogsListOptions = LogsTargetingOptions &
  TimeRangeOptions &
  LogFilterOptions &
  GroupedOptions & {
    limit?: number;
    cursor?: string;
    /** Only valid with `--follow`, which `follow.ts` handles; rejected here. */
    interval?: number;
  };

/**
 * What `--json` prints: the logs (with `--grouped`, groups and the logs
 * outside any group) and where to continue from.
 */
export type LogsListResult<T extends LogListItem = LogEntry> = {
  data: T[];
  cursor: {
    /** Pass to `--cursor` for the next page. Null when there are no older logs. */
    next: string | null;
    retention_limit_reached: boolean;
    retention_days: number | null;
    searched_from: number | null;
    searched_to: number | null;
  };
};

export const DEFAULT_LIMIT = 50;
/** The API's per-request maximum. */
export const MAX_PAGE_SIZE = 500;
/**
 * Requests one run makes before returning what it has. Each request scans up
 * to two days, so this covers the longest retention without letting a sparse
 * instance turn one command into an unbounded walk; `next` picks up from there.
 */
export const MAX_REQUESTS = 50;

/**
 * What every request of a run filters on: the time range, the event filters
 * and, with `--grouped`, the view (`flat` when left out) and its group filters.
 */
export type ListQuery = {
  range: TimeRange;
  filters: LogFilters;
  view?: "flat" | "grouped";
  groupFilters?: LogFilters;
};

export function buildListPath(
  limit: number,
  startingAfter: string | undefined,
  { range, filters, view = "flat", groupFilters = [] }: ListQuery,
): string {
  const params = new URLSearchParams({ view, limit: String(limit) });
  if (range.after !== undefined) params.set("event_time_after", String(range.after));
  if (range.before !== undefined) params.set("event_time_before", String(range.before));
  for (const [name, value] of filters) params.append(name, value);
  for (const [name, value] of groupFilters) params.append(name, value);
  if (startingAfter) params.set("starting_after", startingAfter);
  return `/logs?${params}`;
}

/**
 * What {@link fetchLogs} hands back. `error` is set when a request failed after
 * some logs were already in hand: `result` keeps them, with `cursor.next`
 * pointing at the page that failed so `--cursor` retries it.
 */
export type FetchLogsOutcome<T extends LogListItem = LogEntry, E = never> = {
  result: LogsListResult<T>;
  error?: E;
};

/**
 * Sends one `GET /v1/logs` request for a path built by {@link buildListPath},
 * answering the parsed body.
 */
export type LogsPageRequest<E, R> = (path: string) => Effect.Effect<unknown, E, R>;

/**
 * The page of a `GET /v1/logs` response body, or a {@link BapiResponseError}
 * when it isn't a JSON object with a `data` array of objects. `Bapi` hands back
 * the raw text when the body isn't JSON, and null for a literal `null`. A body
 * without `data` would otherwise read as an empty page: the end of a list, or a
 * quiet poll that moves `--follow` past logs it never printed. An item that
 * isn't an object would fail later with a `TypeError` instead.
 */
export function readLogsPage<T extends LogListItem = LogEntry>(
  body: unknown,
): Effect.Effect<LogListPage<T>, BapiResponseError> {
  if (!isObject(body) || !Array.isArray(body.data) || !body.data.every(isObject)) {
    return Effect.fail(unexpectedResponse());
  }
  return Effect.succeed(body as LogListPage<T>);
}

/** A cursor that doesn't move would repeat the same request forever. */
export const repeatedCursor = () =>
  new BapiResponseError({
    message: "The Logs API returned the same cursor twice, so paging can't continue.",
  });

/**
 * Pages through `GET /v1/logs` until `limit` logs are in hand or the API runs
 * out. `sendRequest` sends each page; `clerk logs --follow` passes one that
 * retries. The grouped view pages the same way, with groups and ungrouped logs
 * as items. Each page's items are appended to `data` as they arrive, so a
 * caller that is interrupted mid-walk still has the pages already fetched.
 */
export const fetchLogs = Effect.fn("logs.fetchLogs")(function* <
  T extends LogListItem = LogEntry,
  E = never,
  R = never,
>(
  sendRequest: LogsPageRequest<E, R>,
  limit: number,
  cursor: string | undefined,
  query: ListQuery,
  data: T[] = [],
) {
  const maxPageSize = query.view === "grouped" ? GROUPED_MAX_LIMIT : MAX_PAGE_SIZE;
  let startingAfter = cursor;
  let first: LogListCursor | undefined;
  let last: LogListCursor | undefined;

  for (let request = 0; request < MAX_REQUESTS && data.length < limit; request++) {
    const pageSize = Math.min(limit - data.length, maxPageSize);
    // A body that isn't a JSON object counts as a failed request, so the
    // logs already in hand are kept instead of crashing or reading as "no
    // more logs".
    const attempt = yield* Effect.result(
      sendRequest(buildListPath(pageSize, startingAfter, query)).pipe(
        Effect.flatMap((body) => readLogsPage<T>(body)),
      ),
    );
    if (Result.isFailure(attempt)) {
      if (data.length === 0) return yield* Effect.fail(attempt.failure);
      return {
        result: toResult(data, first, last, startingAfter ?? null),
        error: attempt.failure,
      } satisfies FetchLogsOutcome<T, E | BapiResponseError>;
    }
    const page = attempt.success;
    data.push(...page.data);
    last = page.cursor ?? {};
    first ??= last;

    const next = last.starting_after ?? undefined;
    if (last.next_page_status === "false" || !next) break;
    // A cursor that doesn't move would repeat the same request until the
    // budget runs out and hand back a `next` that goes nowhere.
    if (next === startingAfter) return yield* repeatedCursor();
    startingAfter = next;
  }

  const exhausted = !last || last.next_page_status === "false" || !last.starting_after;
  return {
    result: toResult(data, first, last, exhausted ? null : last!.starting_after!),
  } satisfies FetchLogsOutcome<T, E | BapiResponseError>;
});

function toResult<T extends LogListItem>(
  data: T[],
  first: LogListCursor | undefined,
  last: LogListCursor | undefined,
  next: string | null,
): LogsListResult<T> {
  return {
    data,
    cursor: {
      next,
      retention_limit_reached: Boolean(last?.retention_limit_reached),
      retention_days: last?.retention_days ?? null,
      // Newest bound from the first page, oldest from the last.
      searched_from: last?.searched_from ?? null,
      searched_to: first?.searched_to ?? null,
    },
  };
}

/** The `list` table: one row per log, columns sized to the widest cell. */
export function formatTable(logs: LogEntry[], showPayload: boolean): string[] {
  const now = new Date();
  const headers = logColumnHeaders(showPayload);
  return pad([
    headers.map((header) => bold(header)),
    ...logs.map((entry) => logRowCells(entry, showPayload, now)),
  ]);
}

function summary(result: LogsListResult<LogListItem>, count: string): string {
  const parts = [count];
  const { searched_from: from, searched_to: to, next } = result.cursor;
  if (from !== null && to !== null) {
    parts.push(`searched ${formatLogRange(from, to)}`);
  }
  if (next) parts.push(`more: re-run with \`--cursor ${next}\``);
  return parts.join(" · ");
}

const printHuman = Effect.fn("logs.list.printHuman")(function* (
  result: LogsListResult<LogListItem>,
  showPayload: boolean,
  grouped: boolean,
) {
  const log = yield* Log;
  yield* log.blank;
  if (result.data.length === 0) {
    yield* log.warn("No logs found.");
  } else {
    const lines = grouped
      ? formatGroupedTable(result.data, showPayload, new Date())
      : formatTable(result.data as LogEntry[], showPayload);
    for (const line of lines) yield* log.info(line);
  }
  const count = grouped
    ? groupedCount(result.data)
    : `${result.data.length} ${result.data.length === 1 ? "log" : "logs"}`;
  yield* log.info(dim(`\n${summary(result, count)}`));
  if (result.cursor.retention_limit_reached) {
    const days = result.cursor.retention_days;
    yield* log.warn(
      days
        ? `Results only go back ${days} ${days === 1 ? "day" : "days"}, your plan's log retention.`
        : "Results only go back as far as your plan's log retention.",
    );
  }
});

/**
 * `clerk logs list` as an Effect program.
 */
export const logsListProgram = Effect.fn("logs.list")(function* (options: LogsListOptions = {}) {
  if (options.interval !== undefined) {
    return yield* new UsageError({ message: "--interval requires --follow." });
  }
  // Usage errors come before the "Listing logs" frame, like --follow's, so a
  // bad flag fails the same way whichever check catches it.
  const { view, groupFilters } = yield* resolveListView(options);
  const range = yield* resolveTimeRange(options);
  const filters = yield* resolveFilters(options);
  const output = yield* Output;

  yield* output.withGutter(
    "Listing logs",
    Effect.gen(function* () {
      const log = yield* Log;
      const secretKey = yield* resolveBapiSecretKey({
        secretKey: options.secretKey,
        app: options.app,
        instance: options.instance,
        cwd: options.cwd ?? process.cwd(),
      });
      const { result, error } = yield* output.withSpinner(
        "Fetching logs...",
        fetchLogs<LogListItem, LogsRequestError, Bapi>(
          (path) => logsRequest(path, secretKey).pipe(withBapiContext("Failed to list logs")),
          options.limit ?? DEFAULT_LIMIT,
          options.cursor,
          { range, filters, view, groupFilters },
        ),
      );

      if (!(yield* output.printJson(result, options))) {
        yield* printHuman(result, options.fields !== undefined, view === "grouped");
      }

      if (error) {
        yield* log.warn(
          `Listing stopped early because a request failed. Re-run with \`--cursor ${result.cursor.next}\` to continue from the page that failed.`,
        );
        return yield* Effect.fail(error);
      }
    }),
    options,
  );
});

/** What one `GET /v1/logs` request can fail with. */
export type LogsRequestError = BapiRequestError | HttpClientError.HttpClientError;

/**
 * Commander action for `clerk logs list`.
 */
export async function list(options: LogsListOptions = {}): Promise<void> {
  await runCliEffect(logsListProgram(options), MainLayer);
}
