/**
 * `clerk logs schema [event-type]` — the log event types an instance can read,
 * or the payload fields of one.
 *
 * Without an argument it lists every event type, from `GET /v1/logs/types`,
 * each with its payload schema: the one call an agent needs to learn what it
 * can query. With one it reads `GET /v1/logs/schemas?type=...`. The type can
 * be concrete (`sign_in.completed`), a trailing-`*` wildcard (`sign_in.*`) or
 * a bare family name (`sign_in`); it is passed through as-is. For a wildcard
 * or family the API returns only the fields every matched type shares, plus
 * `matched_event_types`.
 */

import * as Clerk from "@distilled.cloud/clerk";
import { Effect } from "effect";
import { resolveBapiSecretKey } from "../../lib/bapi-command.ts";
import { BapiRequestError, LogsError, UsageError, withBapiContext } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { bold, cyan, dim } from "../../startup/color.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import {
  isObject,
  logsOperation,
  pad,
  unexpectedResponse,
  type LogsTargetingOptions,
} from "./shared.ts";

export type LogsSchemaOptions = LogsTargetingOptions;

export type LogSchemaField = {
  path: string;
  type: "string" | "boolean" | "integer" | "number";
  optional: boolean;
  enum?: string[];
};

/** A `log_schema` object, as `GET /v1/logs/schemas` returns it. */
export type LogSchema = {
  object: "log_schema";
  event_type: string;
  description?: string;
  severity?: string;
  docs_group?: string;
  matched_event_types?: string[];
  fields: LogSchemaField[];
};

/** `GET /v1/logs/types`: every event type the instance can read, sorted by `event_type`. */
export type LogSchemaList = {
  object: "list";
  data: LogSchema[];
  total_count: number;
};

const EVENT_TYPE_EXAMPLES = [
  { command: "clerk logs schema", description: "Every event type" },
  { command: "clerk logs schema sign_in.completed", description: "Fields of one event type" },
  { command: "clerk logs schema 'sign_in.*'", description: "Fields every sign_in event shares" },
];

function assertEventType(eventType: string): Effect.Effect<string, UsageError> {
  const value = eventType.trim();
  // An empty argument is most likely an unset shell variable, not a request
  // for the whole catalog, so it isn't read as "no argument".
  if (!value) {
    return Effect.fail(
      new UsageError({
        message:
          "The event type is empty. Pass one, like `clerk logs schema sign_in.completed`, or run `clerk logs schema` alone to list every event type.",
        examples: EVENT_TYPE_EXAMPLES,
      }),
    );
  }
  // The API rejects a bare `*`: it would match every event type.
  if (value === "*") {
    return Effect.fail(
      new UsageError({
        message:
          "A wildcard needs an event type prefix, like `sign_in.*`. Run `clerk logs schema` alone to list every event type.",
        examples: EVENT_TYPE_EXAMPLES,
      }),
    );
  }
  return Effect.succeed(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isRenderableField(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const field = value as Record<string, unknown>;
  return (
    typeof field.path === "string" &&
    typeof field.type === "string" &&
    typeof field.optional === "boolean" &&
    (field.enum == null || isStringArray(field.enum))
  );
}

/**
 * Whether a response has the shape the human output reads. The JSON output
 * passes the body through untouched, so only the table needs this.
 */
function isRenderableSchema(body: Record<string, unknown>): boolean {
  const { event_type, description, severity, matched_event_types, fields } = body;
  return (
    typeof event_type === "string" &&
    (description == null || typeof description === "string") &&
    (severity == null || typeof severity === "string") &&
    (matched_event_types == null || isStringArray(matched_event_types)) &&
    (fields == null || (Array.isArray(fields) && fields.every(isRenderableField)))
  );
}

/** Quotes a value for the shell when it holds characters a shell would expand. */
function shellArg(value: string): string {
  return /^[\w.\-=]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

const printHuman = Effect.fn("logs.schema.printHuman")(function* (schema: LogSchema) {
  const log = yield* Log;
  yield* log.blank;
  yield* log.info(bold(schema.event_type));
  if (schema.description) yield* log.info(schema.description);
  if (schema.severity) yield* log.info(dim(`Severity: ${schema.severity}`));
  if (schema.matched_event_types?.length) {
    yield* log.info(dim(`Matches: ${schema.matched_event_types.join(", ")}`));
  }
  yield* log.blank;

  if (schema.fields.length === 0) {
    yield* log.warn(
      schema.matched_event_types?.length
        ? "The matched event types share no payload fields."
        : "This event type has no payload fields.",
    );
    return;
  }

  const rows = [
    ["PATH", "TYPE", "OPTIONAL", "ENUM"].map((header) => bold(header)),
    ...schema.fields.map((field) => [
      cyan(field.path),
      field.type,
      field.optional ? "yes" : "no",
      field.enum?.length ? field.enum.join(", ") : dim("-"),
    ]),
  ];
  for (const line of pad(rows)) yield* log.info(line);

  const first = schema.fields[0]!.path;
  yield* log.info(
    dim(
      `\n→ Filter on a field: clerk logs list --type ${shellArg(schema.event_type)} --payload-filter ${shellArg(`${first}=<value>`)}`,
    ),
  );
});

/** Whether a catalog entry has the fields the table reads. */
function isRenderableListEntry(entry: Record<string, unknown>): boolean {
  const { event_type, description, docs_group } = entry;
  return (
    typeof event_type === "string" &&
    (description == null || typeof description === "string") &&
    (docs_group == null || typeof docs_group === "string")
  );
}

/**
 * By docs group, then event type, so a family's types sit together. The API
 * sorts by event type alone. A type without a group goes last.
 */
export function compareByGroup(a: LogSchema, b: LogSchema): number {
  const groupA = a.docs_group ?? "";
  const groupB = b.docs_group ?? "";
  if (groupA !== groupB) {
    if (!groupA) return 1;
    if (!groupB) return -1;
    return groupA < groupB ? -1 : 1;
  }
  if (a.event_type === b.event_type) return 0;
  return a.event_type < b.event_type ? -1 : 1;
}

/** The heading for event types the API returns without a docs group. */
export const UNGROUPED_HEADING = "Other events";

/**
 * One section per docs group, headed by the group's title (a phrase such as
 * "Billing events", too long for a column), with each type and its
 * description under it. Each section aligns on its own, so one long type name
 * only widens its own group.
 */
export function formatList(types: LogSchema[]): string[] {
  const lines: string[] = [];
  let rows: string[][] = [];
  let group: string | undefined;
  const flush = () => {
    for (const line of pad(rows)) lines.push(`  ${line}`);
    rows = [];
  };
  for (const type of types.toSorted(compareByGroup)) {
    const heading = type.docs_group || UNGROUPED_HEADING;
    if (heading !== group) {
      if (group !== undefined) {
        flush();
        lines.push("");
      }
      lines.push(bold(heading));
      group = heading;
    }
    rows.push([cyan(type.event_type), type.description || ""]);
  }
  flush();
  return lines;
}

const printList = Effect.fn("logs.schema.printList")(function* (types: LogSchema[]) {
  const log = yield* Log;
  yield* log.blank;
  if (types.length === 0) {
    return yield* log.warn("The instance has no event types to list.");
  }

  for (const line of formatList(types)) yield* log.info(line);

  yield* log.info(dim(`\n${types.length} ${types.length === 1 ? "event type" : "event types"}`));
  yield* log.info(dim("→ See a type's fields: clerk logs schema <event-type>"));
});

/**
 * Before `GET /v1/logs/types` is deployed, or against a Backend API that
 * predates it, the route answers 404. It has no other 404 (no path
 * parameter, nothing to look up), so a 404 always means the route is missing.
 */
const typesRouteMissing = () =>
  new LogsError({
    message:
      "This Backend API can't list event types yet (GET /v1/logs/types returned 404). " +
      "Pass an event type to see its fields, like `clerk logs schema sign_in.completed`.",
    code: ERROR_CODE.LOG_TYPES_UNAVAILABLE,
    examples: EVENT_TYPE_EXAMPLES.slice(1),
  });

const fetchTypes = Effect.fn("logs.schema.fetchTypes")(function* (secretKey: string) {
  const body = yield* Output.use((output) =>
    output.withSpinner(
      "Fetching event types...",
      logsOperation(Clerk.listLogTypes({}), secretKey).pipe(
        withBapiContext("Failed to list the log event types"),
      ),
    ),
  ).pipe(
    Effect.catchIf(
      (error) => error instanceof BapiRequestError && error.status === 404,
      () => Effect.fail(typesRouteMissing()),
    ),
  );
  if (!isObject(body) || !Array.isArray(body.data) || !body.data.every(isObject)) {
    return yield* unexpectedResponse();
  }
  return body as LogSchemaList;
});

const fetchSchema = Effect.fn("logs.schema.fetchSchema")(function* (
  secretKey: string,
  type: string,
) {
  const body = yield* Output.use((output) =>
    output.withSpinner(
      "Fetching schema...",
      logsOperation(Clerk.getLogSchema({ type }), secretKey).pipe(
        withBapiContext("Failed to read the log schema"),
      ),
    ),
  );
  if (!isObject(body)) return yield* unexpectedResponse();
  return body as LogSchema;
});

/**
 * `clerk logs schema [event-type]` as an Effect program.
 */
export const logsSchemaProgram = Effect.fn("logs.schema")(
  function* (eventType: string | undefined, options: LogsSchemaOptions = {}) {
    const output = yield* Output;
    const type = eventType === undefined ? undefined : yield* assertEventType(eventType);
    const secretKey = yield* resolveBapiSecretKey({
      secretKey: options.secretKey,
      app: options.app,
      instance: options.instance,
      cwd: options.cwd ?? process.cwd(),
    });

    if (type === undefined) {
      const result = yield* fetchTypes(secretKey);
      if (yield* output.printJson(result, options)) return;
      if (!result.data.every((entry) => isRenderableListEntry(entry))) {
        return yield* unexpectedResponse();
      }
      return yield* printList(result.data);
    }
    const result = yield* fetchSchema(secretKey, type);
    if (yield* output.printJson(result, options)) return;
    if (!isRenderableSchema(result)) return yield* unexpectedResponse();
    yield* printHuman({ ...result, fields: result.fields ?? [] });
  },
  (program, eventType, options = {}) =>
    Output.use((output) =>
      output.withGutter(
        eventType === undefined ? "Listing log event types" : "Reading log schema",
        program,
        options,
      ),
    ),
);

/**
 * The action for `clerk logs schema [event-type]`.
 */
export async function schema(
  eventType: string | undefined,
  options: LogsSchemaOptions = {},
): Promise<void> {
  await runCliEffect(logsSchemaProgram(eventType, options), MainLayer);
}
