import { Effect } from "effect";
import type { BapiRequestError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { Mode } from "../../lib/mode.ts";

export type UsersOutputOptions = {
  json?: boolean;
};

/**
 * Whether a users command prints machine-readable JSON: with `--json`, or
 * in agent mode.
 */
const shouldPrintUsersJson = (options: UsersOutputOptions) =>
  Mode.useSync(({ isAgent }) => Boolean(options.json || isAgent));

const printUsersResponseBody = Effect.fn("users.printResponseBody")(function* (body: unknown) {
  const log = yield* Log;
  if (typeof body === "string") {
    if (body) yield* log.data(body);
    return;
  }
  if (typeof body === "undefined" || body === null) return;
  yield* log.data(JSON.stringify(body, null, 2));
});

/**
 * Report a created or changed user: the response body as JSON for machines,
 * else `action` and the user's ID.
 */
export const printUsersMutationResult = Effect.fn("users.printMutationResult")(function* (
  action: string,
  body: unknown,
  options: UsersOutputOptions = {},
) {
  if (yield* shouldPrintUsersJson(options)) return yield* printUsersResponseBody(body);

  const userId = getUserId(body);
  yield* (yield* Log).success(userId ? `${action} ${userId}` : action);
});

/**
 * Report a BAPI failure the command handles itself: the response body for
 * machines, else `context` and its error messages. The run still exits 1,
 * and telemetry records the body's error code.
 */
export const reportUsersBapiError = Effect.fn("users.reportBapiError")(function* (
  error: BapiRequestError,
  context: string,
  options: UsersOutputOptions = {},
) {
  if (yield* shouldPrintUsersJson(options)) {
    yield* printUsersResponseBody(parseUsersErrorBody(error.body));
  } else {
    yield* (yield* Log).error(`${context}: ${formatUsersErrorBody(error.body)}`);
  }

  yield* (yield* Telemetry).softFail(error, { userSuppliedPath: false });
});

export function getUserId(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }

  const { id } = body as { id?: unknown };
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function parseUsersErrorBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

function formatUsersErrorBody(body: string): string {
  const parsed = parseUsersErrorBody(body);

  if (typeof parsed === "string") {
    return parsed.length > 200 ? `${parsed.slice(0, 200)}...` : parsed;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "Request failed";
  }

  const { errors, error, message } = parsed as {
    errors?: Array<{ message?: unknown }>;
    error?: unknown;
    message?: unknown;
  };

  if (Array.isArray(errors) && errors.length > 0) {
    return errors
      .map((entry) =>
        typeof entry?.message === "string" && entry.message.length > 0
          ? entry.message
          : "Unknown error",
      )
      .join("\n");
  }

  if (typeof error === "string" && error.length > 0) {
    return error;
  }

  if (typeof message === "string" && message.length > 0) {
    return message;
  }

  return "Request failed";
}
