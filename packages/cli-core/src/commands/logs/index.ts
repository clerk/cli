import { Argument, Command, Flag } from "effect/cli";
import {
  action,
  actionWith,
  integerFlag,
  optional,
  optionalArgument,
  repeatedFlag,
  stringFlag,
  switchFlag,
  idFlag,
} from "../../lib/command.ts";
import type { LogsFollowOptions } from "./follow.ts";
import {
  FILTER_MATCH_CHOICES,
  GET_MAX_LIMIT,
  GROUP_STATUS_CHOICES,
  GROUP_TYPE_CHOICES,
} from "./options.ts";
import { parseDuration, parseTimestamp } from "./time.ts";

const LOGS_SUMMARY = "Read your instance's Application Logs";

// `summary` is what the root `clerk --help` table shows; the description is
// the `clerk logs --help` body, which an agent reads to learn the output
// shapes before it runs anything. Wrapped by hand at 80 columns, like
// `clerk deploy`.
const LOGS_DESCRIPTION = `${LOGS_SUMMARY}.

\`list\` is the default subcommand, so \`clerk logs\` alone lists the newest logs
and takes every \`list\` flag. Start with \`clerk logs schema\` to find the event
types and the payload fields \`--type\`, \`--payload-filter\` and \`--fields\` take.

With --json (implied in agent mode), list and get print \`{ data, cursor }\`:
\`data\` holds the logs as the Backend API returns them, and \`cursor.next\` is what
to pass to --cursor for the next page (null when there are none). With
--grouped, \`data\` holds \`log_group\` items next to the logs outside a group, and
a group with \`has_more_events\` continues with
\`clerk logs get <group_id> --cursor <events_cursor>\`. With --follow the output
is NDJSON instead, one log per line. schema prints the API's schema objects
as-is. Logs go back as far as your plan's log retention;
\`cursor.retention_limit_reached\` says a list reached it.`;

/** A flag whose value `parse` checks and converts; `undefined` when absent. */
const parsedFlag = (
  name: string,
  metavar: string,
  description: string,
  parse: (value: string, flag: string) => number,
): Flag.Flag<number | undefined> =>
  optional(
    Flag.String(name).pipe(
      Flag.withMetavar(metavar),
      Flag.withDescription(description),
      Flag.mapTryCatch(
        (value) => parse(value, `--${name}`),
        (error) => (error instanceof Error ? error.message : String(error)),
      ),
    ),
  );

/** A flag that may repeat, each value one of `choices`; `[]` when absent. */
const repeatedChoiceFlag = <const C extends readonly string[]>(
  name: string,
  choices: C,
  description: string,
): Flag.Flag<string[]> =>
  Flag.Literals(name, choices).pipe(
    Flag.withDescription(description),
    Flag.atLeast(0),
    Flag.map((values): string[] => [...values]),
  );

// The event filters `list` and `get` share.
const filterFlags = {
  type: stringFlag("type", "Only logs of a type; a trailing * matches a prefix (sign_in.*)"),
  user: stringFlag("user", "Only logs where the user is the actor or subject"),
  identifier: stringFlag(
    "identifier",
    "Only logs for an email, phone number, username or web3 wallet (exact)",
  ),
  actor: stringFlag("actor", "Only logs with this actor"),
  subject: stringFlag("subject", "Only logs with this subject"),
  session: stringFlag("session", "Only logs from requests made with this session"),
  client: stringFlag("client", "Only logs of a client"),
  ip: stringFlag("ip", "Only logs from an IP address"),
  trace: stringFlag("trace", "Only logs of a trace"),
  impersonator: stringFlag("impersonator", "Only logs made while this user impersonated someone"),
  payloadFilter: repeatedFlag(
    "payload-filter",
    "Only logs whose payload field equals a value (repeatable; needs --type)",
  ),
  fields: stringFlag("fields", "Payload fields to include, comma-separated (needs --type)"),
  match: optional(
    Flag.Literals("match", FILTER_MATCH_CHOICES).pipe(
      Flag.withDescription("Match all filters (default) or any of them"),
    ),
  ),
  endUserOnly: switchFlag("end-user-only", "Deprecated: has no effect"),
};

/** Which app and instance every `logs` command reads; shared with each subcommand. */
const targeting = {
  secretKey: stringFlag("secret-key", "Backend API secret key to use"),
  app: idFlag("app", "Application ID to target (works from any directory)"),
  instance: idFlag("instance", "Instance to target (dev, prod, or a full instance ID)"),
};

const listFlags = {
  json: switchFlag("json", "Output as JSON (one log per line with --follow)"),
  follow: switchFlag(
    "follow",
    "Keep running and print new logs as they arrive, oldest first, for live debugging " +
      "(a log more than 10s older than the newest one printed may be missed). " +
      "To export or sync logs, use log drains: " +
      "https://clerk.com/docs/guides/dashboard/logs/application-logs#export-logs",
  ),
  interval: parsedFlag(
    "interval",
    "duration",
    "How often --follow polls for new logs (at least 1s, default 2s)",
    parseDuration,
  ),
  limit: integerFlag(
    "limit",
    "Maximum logs to return (1-500, default 50; with --follow, the backfill). With --grouped it counts items, each a flow with its events or a log outside one, up to 100",
    { min: 1, max: 500 },
  ),
  cursor: stringFlag("cursor", "Continue from the cursor a previous run printed"),
  grouped: switchFlag(
    "grouped",
    "One row per sign-in or sign-up flow, with its events below. Filters keep flows with a matching event; the time range picks flows by when they started",
  ),
  groupType: repeatedChoiceFlag(
    "group-type",
    GROUP_TYPE_CHOICES,
    "With --grouped, only flows of this type; repeatable",
  ),
  status: repeatedChoiceFlag(
    "status",
    GROUP_STATUS_CHOICES,
    "With --grouped, only flows that ended this way; repeatable",
  ),
  since: parsedFlag(
    "since",
    "duration",
    "Only logs from the last duration (30m, 2h, 7d, 1h30m)",
    parseDuration,
  ),
  from: parsedFlag(
    "from",
    "timestamp",
    "Only logs at or after a time (ISO 8601, YYYY-MM-DD or Unix ms)",
    parseTimestamp,
  ),
  to: parsedFlag(
    "to",
    "timestamp",
    "Only logs at or before a time (ISO 8601, YYYY-MM-DD or Unix ms)",
    parseTimestamp,
  ),
  ...filterFlags,
};

/** `clerk logs list`, and `clerk logs` alone: `--follow` streams instead of listing. */
const runList = async (options: LogsFollowOptions) =>
  options.follow
    ? (await import("./follow.ts")).follow(options)
    : (await import("./list.ts")).list(options);

// `list` is the default subcommand: the group takes its flags and runs its
// handler (telemetry still records "logs list"). The group's own flags are
// local to it, so they don't clash with the subcommands'.
const logsBase = Command.make(
  "logs",
  listFlags,
  // `withSharedFlags` below adds the targeting flags to the input at runtime.
  action("logs list", async (input) => runList(input as LogsFollowOptions)),
).pipe(Command.withSharedFlags(targeting));

const list = Command.make("list", listFlags, actionWith("logs list", logsBase, runList)).pipe(
  Command.withDescription("List logs, newest first, or follow new ones with --follow"),
  Command.withExamples([
    { command: "clerk logs list", description: "List the 50 newest logs" },
    { command: "clerk logs list --since 1h", description: "Logs from the last hour" },
    {
      command: "clerk logs list --from 2026-11-01 --to 2026-11-02",
      description: "Logs from November 1, UTC",
    },
    { command: "clerk logs list --type 'sign_in.*'", description: "Sign-in logs" },
    { command: "clerk logs list --user user_123", description: "Logs about one user" },
    {
      command:
        "clerk logs list --type user.created --payload-filter user_id=user_123 --since 1h --json",
      description: "The last hour's logs of a type with a matching payload field, as JSON",
    },
    {
      command: "clerk logs list --type sms.failed --payload-filter phone_number=+15555550100",
      description: "Failed SMS to one phone number",
    },
    {
      command: "clerk logs list --type user.created --fields email_address,username",
      description: "New users with their email address and username",
    },
    {
      command: "clerk logs list --grouped",
      description: "Sign-in and sign-up flows, one row each, with their events",
    },
    {
      command: "clerk logs list --grouped --group-type sign_in --status failed --json",
      description: "Failed sign-ins with their events, as JSON",
    },
    { command: "clerk logs list --follow", description: "Print new logs as they arrive" },
    {
      command: "clerk logs list --follow --type 'sign_in.*' --json",
      description: "Stream sign-in logs as NDJSON, one per line",
    },
    {
      command: "clerk logs list --cursor <cursor> --json",
      description: "The next page, from a previous cursor.next",
    },
    {
      command: "clerk logs list --app app_123 --instance prod --json",
      description: "Production logs of another application as JSON",
    },
  ]),
);

// The event filters of `list`; get has no time range, `--follow` or group
// filters, since the group is already chosen.
const get = Command.make(
  "get",
  {
    id: optionalArgument(
      Argument.String("id").pipe(
        Argument.withDescription(
          "A log group ID: a sign-in ID (sia_...) or a sign-up ID (sua_...)",
        ),
      ),
    ),
    json: switchFlag("json", "Output as JSON"),
    limit: integerFlag("limit", `Maximum logs to return (1-${GET_MAX_LIMIT}, default 50)`, {
      min: 1,
      max: GET_MAX_LIMIT,
    }),
    cursor: stringFlag(
      "cursor",
      "Continue from a previous run's cursor.next, or a group's events_cursor",
    ),
    ...filterFlags,
  },
  actionWith("logs get", logsBase, async ({ id, ...options }) =>
    (await import("./get.ts")).get(id, options),
  ),
).pipe(
  Command.withDescription("Show the logs of a log group (a sign-in or sign-up), oldest first"),
  Command.withExamples([
    { command: "clerk logs get sia_123", description: "The logs of a sign-in" },
    { command: "clerk logs get sua_123 --json", description: "The logs of a sign-up as JSON" },
    {
      command: "clerk logs list --grouped --json",
      description: "Find recent sign-in and sign-up IDs (each group_id)",
    },
    {
      command: "clerk logs get sia_123 --type 'sign_in.*'",
      description: "Only the sign_in logs of a sign-in",
    },
    {
      command: "clerk logs get sia_123 --cursor <cursor> --json",
      description: "The next page, from cursor.next or the group's events_cursor",
    },
    {
      command: "clerk logs get sia_123 --app app_123 --instance prod",
      description: "A sign-in of another application's production instance",
    },
  ]),
);

const schema = Command.make(
  "schema",
  {
    eventType: optionalArgument(
      Argument.String("event-type").pipe(
        Argument.withDescription(
          "An event type (sign_in.completed), a wildcard (sign_in.*) or a family (sign_in); omit to list every type",
        ),
      ),
    ),
    json: switchFlag("json", "Output as JSON"),
  },
  actionWith("logs schema", logsBase, async ({ eventType, ...options }) =>
    (await import("./schema.ts")).schema(eventType, options),
  ),
).pipe(
  Command.withDescription("List every log event type, or show the payload fields of one"),
  Command.withExamples([
    { command: "clerk logs schema", description: "Every event type, by group" },
    {
      command: "clerk logs schema --json",
      description: "Every event type with its payload fields, as JSON",
    },
    {
      command: "clerk logs schema sign_in.completed",
      description: "Fields of one event type",
    },
    {
      command: "clerk logs schema 'sign_in.*'",
      description: "Fields every sign_in event type shares",
    },
    { command: "clerk logs schema user.created --json", description: "The schema as JSON" },
    {
      command: "clerk logs list --type user.created --payload-filter user_id=user_123",
      description: "Then filter logs of that type on one of its fields",
    },
  ]),
);

export const logsCommand = logsBase.pipe(
  Command.withShortDescription(LOGS_SUMMARY),
  Command.withDescription(LOGS_DESCRIPTION),
  // The discovery flow, in the order an agent follows it.
  Command.withExamples([
    {
      command: "clerk logs schema --json",
      description: "Every event type and its payload fields",
    },
    {
      command: "clerk logs schema user.created --json",
      description: "The payload fields of one event type",
    },
    {
      command: "clerk logs --type user.created --payload-filter user_id=user_123 --since 1h --json",
      description: "The last hour's logs of that type with a matching field",
    },
    {
      command: "clerk logs --grouped --status failed --since 1h --json",
      description: "Failed sign-in and sign-up flows, one item each",
    },
    {
      command: "clerk logs get sia_123 --json",
      description: "The logs of one sign-in (sua_... for a sign-up)",
    },
    {
      command: "clerk logs --follow --json",
      description: "Stream new logs as NDJSON, one per line",
    },
    {
      command: "clerk logs --cursor <cursor> --json",
      description: "The next page, from a previous cursor.next",
    },
  ]),
  Command.withSubcommands([list, get, schema]),
);
