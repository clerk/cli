/**
 * `clerk logs get <id>` — the logs of one log group (a sign-in or a sign-up
 * flow), oldest first, from `GET /v1/logs/groups/{group_id}/events`.
 *
 * The request sends no `started_at`: the Backend API looks the group's start up
 * from its ID, and answers 404 for a group it can't find or one entirely past
 * the plan's log retention. Unlike `GET /v1/logs`, the endpoint doesn't scan
 * time windows, so a page is always full and one request covers `--limit`.
 *
 * A single log's ID (a UUID) is recognized but refused for now, because
 * `GET /v1/logs/{id}` doesn't take a bare log ID yet (CORE-4354).
 */

import { Effect, Option } from "effect";
import { resolveAppContext } from "../../lib/app-context.ts";
import { resolveBapiSecretKey } from "../../lib/bapi-command.ts";
import { optionalEnv } from "../../lib/environment.ts";
import { BapiRequestError, LogsError, UsageError, withBapiContext } from "../../lib/errors.ts";
import { resolveKeylessTarget } from "../../lib/keyless-target.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { bold, dim } from "../../startup/color.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { resolveFilters, type LogFilterOptions, type LogFilters } from "./filters.ts";
import { formatTable, readLogsPage } from "./list.ts";
import { GET_MAX_LIMIT } from "./options.ts";
import {
  formatLogTime,
  logsRequest,
  type Log as LogEntry,
  type LogsTargetingOptions,
} from "./shared.ts";

export type LogsGetOptions = LogsTargetingOptions &
  LogFilterOptions & {
    limit?: number;
    cursor?: string;
  };

/** What `--json` prints: the group's logs and where to continue from. */
export type LogsGetResult = {
  data: LogEntry[];
  cursor: {
    /** Pass to `--cursor` for the group's next logs. Null when there are no more. */
    next: string | null;
  };
};

export const DEFAULT_LIMIT = 50;
/** The endpoint's per-request maximum (`pagination.MaxLimit` in clerk_go). */
export const MAX_LIMIT = GET_MAX_LIMIT;

/** Log group types, keyed by the prefix of the group's ID (the flow's own ID). */
const GROUP_ID_PREFIXES = {
  sia_: "sign_in",
  sua_: "sign_up",
} as const;

export type LogGroupType = (typeof GROUP_ID_PREFIXES)[keyof typeof GROUP_ID_PREFIXES];

/**
 * What an ID passed to `clerk logs get` names. Only `group` is served today;
 * `log` is recognized so the usage error can say why it isn't, and so the
 * single-log lookup can be added here once the API accepts a bare log ID.
 */
export type LogLookup =
  | { kind: "group"; id: string; groupType: LogGroupType }
  | { kind: "log"; id: string };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A KSUID-style Clerk ID body: base62, at least one character. */
const ID_BODY_PATTERN = /^[0-9A-Za-z]+$/;

const GET_EXAMPLES = [
  { command: "clerk logs get sia_123", description: "The logs of a sign-in" },
  { command: "clerk logs get sua_123", description: "The logs of a sign-up" },
];

const ACCEPTED_FORMS = "a sign-in ID (sia_…) or a sign-up ID (sua_…)";

/** Classifies an ID, or fails with a usage error when it is neither form. */
export function parseLogLookup(raw: string | undefined): Effect.Effect<LogLookup, UsageError> {
  const id = raw?.trim();
  if (!id) {
    return Effect.fail(
      new UsageError({
        message: `Pass the ID of a log group: ${ACCEPTED_FORMS}.`,
        examples: GET_EXAMPLES,
      }),
    );
  }
  for (const [prefix, groupType] of Object.entries(GROUP_ID_PREFIXES)) {
    if (id.startsWith(prefix) && ID_BODY_PATTERN.test(id.slice(prefix.length))) {
      return Effect.succeed({ kind: "group", id, groupType });
    }
  }
  if (UUID_PATTERN.test(id)) return Effect.succeed({ kind: "log", id: id.toLowerCase() });
  return Effect.fail(
    new UsageError({
      message: `Invalid ID "${id}". Pass the ID of a log group: ${ACCEPTED_FORMS}.`,
      examples: GET_EXAMPLES,
    }),
  );
}

export function buildGroupEventsPath(
  groupId: string,
  limit: number,
  startingAfter: string | undefined,
  filters: LogFilters,
): string {
  const params = new URLSearchParams({ limit: String(limit) });
  for (const [name, value] of filters) params.append(name, value);
  if (startingAfter) params.set("starting_after", startingAfter);
  return `/logs/groups/${encodeURIComponent(groupId)}/events?${params}`;
}

/**
 * Where the request went, for the not-found message. A secret key from
 * `--secret-key` or `CLERK_SECRET_KEY` (without `--app`) wins in
 * {@link resolveBapiSecretKey}, so there is no app or instance to name then.
 * An unclaimed keyless project has no app or instance either, only the key's
 * own source.
 */
const describeTarget = Effect.fn("logs.get.describeTarget")(
  function* (options: LogsGetOptions, cwd: string) {
    const keyOnly = "the instance of this secret key";
    const envKey = Option.filter(yield* optionalEnv("CLERK_SECRET_KEY"), Boolean);
    if (options.secretKey || (!options.app && Option.isSome(envKey))) return keyOnly;
    const target = { app: options.app, instance: options.instance, cwd };
    const keyless = yield* resolveKeylessTarget(target);
    if (Option.isSome(keyless)) {
      return `this accountless application (secret key from ${keyless.value.source})`;
    }
    const ctx = yield* resolveAppContext(target);
    return `${ctx.appLabel} (${ctx.instanceLabel})`;
  },
  (effect) => Effect.orElseSucceed(effect, () => "the instance of this secret key"),
);

const groupNotFound = Effect.fn("logs.get.groupNotFound")(function* (
  groupId: string,
  options: LogsGetOptions,
  cwd: string,
) {
  const target = yield* describeTarget(options, cwd);
  return yield* new LogsError({
    message:
      `Log group not found: no log group ${groupId} in ${target}. ` +
      "Check the ID and the targeted instance (--app, --instance). A group that just started can take a few seconds to show up, and a group older than your plan's log retention isn't found.",
    code: ERROR_CODE.LOG_GROUP_NOT_FOUND,
  });
});

const fetchGroupLogs = Effect.fn("logs.get.fetchGroupLogs")(function* (
  secretKey: string,
  groupId: string,
  limit: number,
  cursor: string | undefined,
  filters: LogFilters,
) {
  const body = yield* logsRequest(
    buildGroupEventsPath(groupId, limit, cursor, filters),
    secretKey,
  ).pipe(withBapiContext("Failed to read the log group"));
  const page = yield* readLogsPage(body);
  const next =
    page.cursor?.next_page_status === "false" ? null : (page.cursor?.starting_after ?? null);
  return { data: page.data, cursor: { next } } satisfies LogsGetResult;
});

type GroupFields = { group_type?: string | null; group_started_at?: number | null };

/**
 * Who the flow is about: the latest user any of its logs is about, or the
 * first log's subject (usually the instance) when it never identified one.
 * The same rule the grouped list's `subject` follows, so it only matches the
 * group's when the logs passed are all of the group's logs.
 */
export function groupSubject(logs: LogEntry[]): string | undefined {
  const user = logs.findLast((entry) => entry.subject?.startsWith("user_"))?.subject;
  return user || logs[0]?.subject || undefined;
}

const printHuman = Effect.fn("logs.get.printHuman")(function* (
  lookup: Extract<LogLookup, { kind: "group" }>,
  result: LogsGetResult,
  showPayload: boolean,
  wholeGroup: boolean,
) {
  const log = yield* Log;
  const fields = result.data[0] as (LogEntry & GroupFields) | undefined;
  const groupType = fields?.group_type || lookup.groupType;
  const details: string[] = [];
  if (typeof fields?.group_started_at === "number") {
    details.push(`Started ${formatLogTime(fields.group_started_at)}`);
  }
  // A page cut by --limit, --cursor or an event filter may miss the log that
  // names the user, so its subject could differ from the group's.
  const subject = wholeGroup ? groupSubject(result.data) : undefined;
  if (subject) details.push(`Subject ${subject}`);

  yield* log.blank;
  yield* log.info(`${bold(groupType)} ${lookup.id}`);
  if (details.length) yield* log.info(dim(details.join(" · ")));
  yield* log.blank;

  if (result.data.length === 0) {
    yield* log.warn("No logs found.");
  } else {
    for (const line of formatTable(result.data, showPayload)) yield* log.info(line);
  }
  const count = `${result.data.length} ${result.data.length === 1 ? "log" : "logs"}`;
  const parts = [count];
  if (result.cursor.next) parts.push(`more: re-run with \`--cursor ${result.cursor.next}\``);
  yield* log.info(dim(`\n${parts.join(" · ")}`));
});

/**
 * `clerk logs get <id>` as an Effect program.
 */
export const logsGetProgram = Effect.fn("logs.get")(
  function* (id: string | undefined, options: LogsGetOptions = {}) {
    const output = yield* Output;
    const cwd = options.cwd ?? process.cwd();
    const lookup = yield* parseLogLookup(id);
    if (lookup.kind === "log") {
      return yield* new UsageError({
        message: `Looking up a single log by its ID isn't supported yet. Pass the ID of a log group instead: ${ACCEPTED_FORMS}.`,
        examples: GET_EXAMPLES,
      });
    }
    const filters = yield* resolveFilters(options);
    const secretKey = yield* resolveBapiSecretKey({
      secretKey: options.secretKey,
      app: options.app,
      instance: options.instance,
      cwd,
    });

    const result = yield* output
      .withSpinner(
        "Fetching logs...",
        fetchGroupLogs(
          secretKey,
          lookup.id,
          options.limit ?? DEFAULT_LIMIT,
          options.cursor,
          filters,
        ),
      )
      .pipe(
        Effect.catchIf(
          (error) => error instanceof BapiRequestError && error.status === 404,
          () => groupNotFound(lookup.id, options, cwd),
        ),
      );

    if (yield* output.printJson(result, options)) return;
    const wholeGroup = !options.cursor && filters.length === 0 && result.cursor.next === null;
    yield* printHuman(lookup, result, options.fields !== undefined, wholeGroup);
  },
  (program, _id, options = {}) =>
    Output.use((output) => output.withGutter("Reading log group", program, options)),
);

/**
 * Commander action for `clerk logs get <id>`.
 */
export async function get(id: string | undefined, options: LogsGetOptions = {}): Promise<void> {
  await runCliEffect(logsGetProgram(id, options), MainLayer);
}
