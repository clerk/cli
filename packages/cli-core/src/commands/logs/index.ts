import { createOption } from "@commander-js/extra-typings";
import type { Program } from "../../cli-program.ts";
import {
  argument,
  command,
  option,
  parsedOption,
  repeatableOption,
} from "../../startup/command-spec.ts";
import { collectOptionValues, parseIntegerOption } from "../../startup/option-parsers.ts";
import type { follow } from "./follow.ts";
import type { get } from "./get.ts";
import type { list } from "./list.ts";
import {
  collectChoice,
  FILTER_MATCH_CHOICES,
  GET_MAX_LIMIT,
  GROUP_STATUS_CHOICES,
  GROUP_TYPE_CHOICES,
} from "./options.ts";
import type { schema } from "./schema.ts";
import { parseDuration, parseTimestamp } from "./time.ts";

// Every handler runs on Effect, so each is loaded on demand and other
// commands don't pay Effect's startup cost.
const logs = {
  list: async (...args: Parameters<typeof list>) => (await import("./list.ts")).list(...args),
  follow: async (...args: Parameters<typeof follow>) =>
    (await import("./follow.ts")).follow(...args),
  get: async (...args: Parameters<typeof get>) => (await import("./get.ts")).get(...args),
  schema: async (...args: Parameters<typeof schema>) =>
    (await import("./schema.ts")).schema(...args),
};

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

// The event filters `list` and `get` share.
const FILTER_OPTIONS = {
  type: option("--type <type>", "Only logs of a type; a trailing * matches a prefix (sign_in.*)"),
  user: option("--user <user-id>", "Only logs where the user is the actor or subject"),
  identifier: option(
    "--identifier <value>",
    "Only logs for an email, phone number, username or web3 wallet (exact)",
  ),
  actor: option("--actor <id>", "Only logs with this actor"),
  subject: option("--subject <id>", "Only logs with this subject"),
  session: option("--session <id>", "Only logs from requests made with this session"),
  client: option("--client <id>", "Only logs of a client"),
  ip: option("--ip <address>", "Only logs from an IP address"),
  trace: option("--trace <id>", "Only logs of a trace"),
  impersonator: option(
    "--impersonator <user-id>",
    "Only logs made while this user impersonated someone",
  ),
  payloadFilter: repeatableOption(
    "--payload-filter <path=value>",
    "Only logs whose payload field equals a value (repeatable; needs --type)",
  ),
  fields: option("--fields <paths>", "Payload fields to include, comma-separated (needs --type)"),
  match: option("--match <mode>", "Match all filters (default) or any of them", {
    choices: FILTER_MATCH_CHOICES,
  }),
  endUserOnly: option("--end-user-only", "Deprecated: has no effect"),
};

// The target flags of the group, which each subcommand also lists.
const TARGET_OPTIONS = {
  secretKey: option("--secret-key <key>", "Backend API secret key to use"),
  app: option("--app <id>", "Application ID to target (works from any directory)"),
  instance: option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)"),
};

export const logsCommand = command("logs", {
  summary: LOGS_SUMMARY,
  description: LOGS_DESCRIPTION,
  options: TARGET_OPTIONS,
  // The discovery flow, in the order an agent follows it.
  examples: [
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
  ],
  defaultSubcommand: "list",
  subcommands: [
    command("list", {
      description: "List logs, newest first, or follow new ones with --follow",
      options: {
        json: option("--json", "Output as JSON (one log per line with --follow)"),
        follow: option(
          "--follow",
          "Keep running and print new logs as they arrive, oldest first, for live debugging " +
            "(a log more than 10s older than the newest one printed may be missed). " +
            "To export or sync logs, use log drains: " +
            "https://clerk.com/docs/guides/dashboard/logs/application-logs#export-logs",
        ),
        interval: parsedOption(
          "--interval <duration>",
          "How often --follow polls for new logs (at least 1s, default 2s)",
          (value) => parseDuration(value, "--interval"),
        ),
        limit: parsedOption(
          "--limit <number>",
          "Maximum logs to return (1-500, default 50; with --follow, the backfill). With --grouped it counts items, each a flow with its events or a log outside one, up to 100",
          (value) => parseIntegerOption(value, "--limit", { min: 1, max: 500 }),
        ),
        cursor: option("--cursor <cursor>", "Continue from the cursor a previous run printed"),
        grouped: option(
          "--grouped",
          "One row per sign-in or sign-up flow, with its events below. Filters keep flows with a matching event; the time range picks flows by when they started",
        ),
        groupType: repeatableOption(
          "--group-type <type>",
          "With --grouped, only flows of this type; repeatable",
          { choices: GROUP_TYPE_CHOICES },
        ),
        status: repeatableOption(
          "--status <status>",
          "With --grouped, only flows that ended this way; repeatable",
          { choices: GROUP_STATUS_CHOICES },
        ),
        since: parsedOption(
          "--since <duration>",
          "Only logs from the last duration (30m, 2h, 7d, 1h30m)",
          (value) => parseDuration(value, "--since"),
        ),
        from: parsedOption(
          "--from <timestamp>",
          "Only logs at or after a time (ISO 8601, YYYY-MM-DD or Unix ms)",
          (value) => parseTimestamp(value, "--from"),
        ),
        to: parsedOption(
          "--to <timestamp>",
          "Only logs at or before a time (ISO 8601, YYYY-MM-DD or Unix ms)",
          (value) => parseTimestamp(value, "--to"),
        ),
        ...FILTER_OPTIONS,
        ...TARGET_OPTIONS,
      },
      examples: [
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
      ],
      action: async (_args, _options, context) => {
        const options = context.options as NonNullable<Parameters<typeof logs.follow>[0]>;
        return options.follow ? logs.follow(options) : logs.list(options);
      },
    }),
    // The event filters of `list`; get has no time range, `--follow` or group
    // filters, since the group is already chosen.
    command("get", {
      description: "Show the logs of a log group (a sign-in or sign-up), oldest first",
      arguments: {
        id: argument("[id]", "A log group ID: a sign-in ID (sia_...) or a sign-up ID (sua_...)"),
      },
      options: {
        json: option("--json", "Output as JSON"),
        limit: parsedOption(
          "--limit <number>",
          `Maximum logs to return (1-${GET_MAX_LIMIT}, default 50)`,
          (value) => parseIntegerOption(value, "--limit", { min: 1, max: GET_MAX_LIMIT }),
        ),
        cursor: option(
          "--cursor <cursor>",
          "Continue from a previous run's cursor.next, or a group's events_cursor",
        ),
        ...FILTER_OPTIONS,
        ...TARGET_OPTIONS,
      },
      examples: [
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
      ],
      action: async ({ id }, _options, context) =>
        logs.get(id, context.options as Parameters<typeof logs.get>[1]),
    }),
    command("schema", {
      description: "List every log event type, or show the payload fields of one",
      arguments: {
        eventType: argument(
          "[event-type]",
          "An event type (sign_in.completed), a wildcard (sign_in.*) or a family (sign_in); omit to list every type",
        ),
      },
      options: {
        json: option("--json", "Output as JSON"),
        ...TARGET_OPTIONS,
      },
      examples: [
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
      ],
      action: async ({ eventType }, _options, context) =>
        logs.schema(eventType, context.options as Parameters<typeof logs.schema>[1]),
    }),
  ],
});

export function registerLogs(program: Program): void {
  const logsCommand = program
    .command("logs")
    .summary(LOGS_SUMMARY)
    .description(LOGS_DESCRIPTION)
    .option("--secret-key <key>", "Backend API secret key to use")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    // The discovery flow, in the order an agent follows it.
    .setExamples([
      {
        command: "clerk logs schema --json",
        description: "Every event type and its payload fields",
      },
      {
        command: "clerk logs schema user.created --json",
        description: "The payload fields of one event type",
      },
      {
        command:
          "clerk logs --type user.created --payload-filter user_id=user_123 --since 1h --json",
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
    ]);

  logsCommand
    .command("list", { isDefault: true })
    .description("List logs, newest first, or follow new ones with --follow")
    .option("--json", "Output as JSON (one log per line with --follow)")
    .option(
      "--follow",
      "Keep running and print new logs as they arrive, oldest first, for live debugging " +
        "(a log more than 10s older than the newest one printed may be missed). " +
        "To export or sync logs, use log drains: " +
        "https://clerk.com/docs/guides/dashboard/logs/application-logs#export-logs",
    )
    .option(
      "--interval <duration>",
      "How often --follow polls for new logs (at least 1s, default 2s)",
      (value) => parseDuration(value, "--interval"),
    )
    .option(
      "--limit <number>",
      "Maximum logs to return (1-500, default 50; with --follow, the backfill). With --grouped it counts items, each a flow with its events or a log outside one, up to 100",
      (value) => parseIntegerOption(value, "--limit", { min: 1, max: 500 }),
    )
    .option("--cursor <cursor>", "Continue from the cursor a previous run printed")
    .option(
      "--grouped",
      "One row per sign-in or sign-up flow, with its events below. Filters keep flows with a matching event; the time range picks flows by when they started",
    )
    .addOption(
      createOption("--group-type <type>", "With --grouped, only flows of this type; repeatable")
        .choices(GROUP_TYPE_CHOICES)
        .argParser(collectChoice("--group-type", GROUP_TYPE_CHOICES)),
    )
    .addOption(
      createOption(
        "--status <status>",
        "With --grouped, only flows that ended this way; repeatable",
      )
        .choices(GROUP_STATUS_CHOICES)
        .argParser(collectChoice("--status", GROUP_STATUS_CHOICES)),
    )
    .option(
      "--since <duration>",
      "Only logs from the last duration (30m, 2h, 7d, 1h30m)",
      (value) => parseDuration(value, "--since"),
    )
    .option(
      "--from <timestamp>",
      "Only logs at or after a time (ISO 8601, YYYY-MM-DD or Unix ms)",
      (value) => parseTimestamp(value, "--from"),
    )
    .option(
      "--to <timestamp>",
      "Only logs at or before a time (ISO 8601, YYYY-MM-DD or Unix ms)",
      (value) => parseTimestamp(value, "--to"),
    )
    .option("--type <type>", "Only logs of a type; a trailing * matches a prefix (sign_in.*)")
    .option("--user <user-id>", "Only logs where the user is the actor or subject")
    .option(
      "--identifier <value>",
      "Only logs for an email, phone number, username or web3 wallet (exact)",
    )
    .option("--actor <id>", "Only logs with this actor")
    .option("--subject <id>", "Only logs with this subject")
    .option("--session <id>", "Only logs from requests made with this session")
    .option("--client <id>", "Only logs of a client")
    .option("--ip <address>", "Only logs from an IP address")
    .option("--trace <id>", "Only logs of a trace")
    .option("--impersonator <user-id>", "Only logs made while this user impersonated someone")
    .option(
      "--payload-filter <path=value>",
      "Only logs whose payload field equals a value (repeatable; needs --type)",
      collectOptionValues,
    )
    .option("--fields <paths>", "Payload fields to include, comma-separated (needs --type)")
    .addOption(
      createOption("--match <mode>", "Match all filters (default) or any of them").choices(
        FILTER_MATCH_CHOICES,
      ),
    )
    .option("--end-user-only", "Deprecated: has no effect")
    .option("--secret-key <key>", "Backend API secret key to use")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .setExamples([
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
    ])
    .action(async (_opts, cmd) => {
      const options = cmd.optsWithGlobals() as NonNullable<Parameters<typeof logs.follow>[0]>;
      return options.follow ? logs.follow(options) : logs.list(options);
    });

  // The event filters of `list`; get has no time range, `--follow` or group
  // filters, since the group is already chosen.
  logsCommand
    .command("get")
    .description("Show the logs of a log group (a sign-in or sign-up), oldest first")
    .argument("[id]", "A log group ID: a sign-in ID (sia_...) or a sign-up ID (sua_...)")
    .option("--json", "Output as JSON")
    .option(
      "--limit <number>",
      `Maximum logs to return (1-${GET_MAX_LIMIT}, default 50)`,
      (value) => parseIntegerOption(value, "--limit", { min: 1, max: GET_MAX_LIMIT }),
    )
    .option(
      "--cursor <cursor>",
      "Continue from a previous run's cursor.next, or a group's events_cursor",
    )
    .option("--type <type>", "Only logs of a type; a trailing * matches a prefix (sign_in.*)")
    .option("--user <user-id>", "Only logs where the user is the actor or subject")
    .option(
      "--identifier <value>",
      "Only logs for an email, phone number, username or web3 wallet (exact)",
    )
    .option("--actor <id>", "Only logs with this actor")
    .option("--subject <id>", "Only logs with this subject")
    .option("--session <id>", "Only logs from requests made with this session")
    .option("--client <id>", "Only logs of a client")
    .option("--ip <address>", "Only logs from an IP address")
    .option("--trace <id>", "Only logs of a trace")
    .option("--impersonator <user-id>", "Only logs made while this user impersonated someone")
    .option(
      "--payload-filter <path=value>",
      "Only logs whose payload field equals a value (repeatable; needs --type)",
      collectOptionValues,
    )
    .option("--fields <paths>", "Payload fields to include, comma-separated (needs --type)")
    .addOption(
      createOption("--match <mode>", "Match all filters (default) or any of them").choices(
        FILTER_MATCH_CHOICES,
      ),
    )
    .option("--end-user-only", "Deprecated: has no effect")
    .option("--secret-key <key>", "Backend API secret key to use")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .setExamples([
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
    ])
    .action(async (id: string | undefined, _opts, cmd) =>
      logs.get(id, cmd.optsWithGlobals() as Parameters<typeof logs.get>[1]),
    );

  logsCommand
    .command("schema")
    .description("List every log event type, or show the payload fields of one")
    .argument(
      "[event-type]",
      "An event type (sign_in.completed), a wildcard (sign_in.*) or a family (sign_in); omit to list every type",
    )
    .option("--json", "Output as JSON")
    .option("--secret-key <key>", "Backend API secret key to use")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .setExamples([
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
    ])
    .action(async (eventType: string | undefined, _opts, cmd) =>
      logs.schema(eventType, cmd.optsWithGlobals() as Parameters<typeof logs.schema>[1]),
    );
}
