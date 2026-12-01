import { describe, expect, it } from "@effect/vitest";
import { captureLog, captureLogOnly, captureUi } from "../../test/lib/effect.ts";
import { Effect } from "effect";
import { BapiRequestError, LogsError, UsageError } from "../../lib/errors.ts";
import { ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";
import { asCliFailure, failureOf, reportedFailureOf } from "../../test/lib/platform.ts";
import { DEV_INSTANCE, PROD_INSTANCE } from "../../test/lib/users.ts";
import { compareByGroup, logsSchemaProgram, type LogsSchemaOptions } from "./schema.ts";
import {
  type Answer,
  apiError,
  body,
  LOGS_CWD,
  logsPlatform,
  type LogsPlatformOptions,
  framedLines,
  plain,
  runLogs,
  messageOf,
} from "./test-helpers.ts";

const CONCRETE_SCHEMA = {
  object: "log_schema",
  event_type: "sign_in.completed",
  description: "A user completed a sign-in.",
  severity: "success",
  docs_group: "sign_in",
  fields: [
    { path: "sign_in_id", type: "string", optional: false },
    { path: "strategy", type: "string", optional: true, enum: ["password", "email_code"] },
    { path: "attempts", type: "integer", optional: true },
  ],
};

const WILDCARD_SCHEMA = {
  object: "log_schema",
  event_type: "sign_in.*",
  matched_event_types: ["sign_in.completed", "sign_in.failed"],
  fields: [{ path: "sign_in_id", type: "string", optional: false }],
};

function setup(
  fallback: unknown,
  answers: Answer[] = [],
  platformOptions: LogsPlatformOptions = {},
) {
  const platform = logsPlatform({ fallback: () => body(fallback), ...platformOptions, answers });
  const run = (
    eventType: string | undefined,
    options: LogsSchemaOptions = {},
    mode: "human" | "agent" = "human",
  ) => runLogs(logsSchemaProgram(eventType, { cwd: LOGS_CWD, ...options }), platform, mode);
  return { platform, run, requestedUrl: platform.requestedUrl, requests: platform.logsRequests };
}

const UNEXPECTED = "The Logs API returned an unexpected response.";

describe("logs schema", () => {
  const setupSchema = (answers: Answer[] = [], platformOptions: LogsPlatformOptions = {}) =>
    setup(CONCRETE_SCHEMA, answers, platformOptions);

  it.effect("resolves the secret key from the targeting options", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { run, requests } = setupSchema([], {
        env: { CLERK_SECRET_KEY: "" },
        apps: { app_123: [DEV_INSTANCE, PROD_INSTANCE] },
      });

      yield* run("sign_in.completed", { json: true, app: "app_123", instance: "prod" });

      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_live_prod");
    }),
  );

  it.effect("prefers --secret-key over the other targeting options", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { run, requests } = setupSchema();

      yield* run("sign_in.completed", {
        json: true,
        secretKey: "sk_test_override",
        app: "app_123",
        instance: "prod",
      });

      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_test_override");
    }),
  );

  it.effect("requests the schema with the pinned API version", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { run, requests, requestedUrl } = setupSchema();

      yield* run("sign_in.completed", { json: true });

      expect(requests()).toHaveLength(1);
      expect(requests()[0]!.method).toBe("GET");
      expect(requestedUrl().pathname).toBe("/v1/logs/schemas");
      expect(requestedUrl().search).toBe("?type=sign_in.completed");
      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_test_123");
      expect(requests()[0]!.headers["clerk-api-version"]).toBe("2026-08-20");
    }),
  );

  it.effect.each([
    ["a concrete type", "sign_in.completed", "type=sign_in.completed"],
    ["a wildcard", "sign_in.*", "type=sign_in.*"],
    ["a family name", "sign_in", "type=sign_in"],
  ])("passes %s through as-is", ([_label, eventType, query]) =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { run, requestedUrl } = setupSchema();

      yield* run(eventType, { json: true });

      const url = requestedUrl();
      expect(url.pathname).toBe("/v1/logs/schemas");
      expect(url.search).toBe(`?${query}`);
      expect(url.searchParams.get("type")).toBe(eventType);
    }),
  );

  it.effect("wraps the network read in a spinner", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      yield* captureLog;
      const { run } = setupSchema();

      yield* run("sign_in.completed");

      expect(ui.out).toContain("Fetching schema");
    }),
  );

  it.effect.each([
    ["an empty event type", "", "The event type is empty"],
    ["a blank event type", "  ", "The event type is empty"],
    ["a bare *", "*", "A wildcard needs an event type prefix"],
  ])(
    "rejects %s with a usage error before resolving a key or calling the API",
    ([_label, eventType, message]) =>
      Effect.gen(function* () {
        yield* captureLogOnly;
        const { run, platform } = setupSchema();

        const exit = yield* run(eventType, { json: true });

        expect(failureOf(exit)).toBeInstanceOf(UsageError);
        const failure = asCliFailure(reportedFailureOf(exit));
        expect(failure.message).toContain(message);
        expect(failure.exitCode).toBe(EXIT_CODE.USAGE);
        expect(platform.requests).toHaveLength(0);
      }),
  );

  it.effect("propagates the API's 422 for an unknown type with the schema context", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupSchema([apiError(422, {}, "unknown event type nope.created")]);

      const exit = yield* run("nope.created", { json: true });

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(BapiRequestError);
      expect((error as BapiRequestError).status).toBe(422);
      expect((error as BapiRequestError).context).toBe("Failed to read the log schema");
      expect(captured.out).toBe("");
    }),
  );

  it.effect.each([
    { label: "null", body: null },
    { label: "a string", body: "<html>" },
    { label: "an array", body: [] },
  ])("fails when the response body is $label", ({ body: malformed }) =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupSchema([body(malformed)]);

      const exit = yield* run("sign_in.completed", { json: true });

      expect(messageOf(exit)).toBe(UNEXPECTED);
      expect(captured.out).toBe("");
    }),
  );

  it.effect("gives the unexpected-response error a code, so agent mode prints it as JSON", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { run } = setupSchema([body(null)]);

      const exit = yield* run("sign_in.completed", { json: true });

      expect(asCliFailure(reportedFailureOf(exit)).code).toBe(ERROR_CODE.BAPI_UNEXPECTED_RESPONSE);
    }),
  );

  it.effect.each([
    ["fields is not an array", { ...CONCRETE_SCHEMA, fields: "sign_in_id" }],
    ["a field has no path", { ...CONCRETE_SCHEMA, fields: [{ type: "string", optional: false }] }],
    [
      "a field's enum is not an array",
      {
        ...CONCRETE_SCHEMA,
        fields: [{ path: "strategy", type: "string", optional: true, enum: "password" }],
      },
    ],
    [
      "matched_event_types is not an array",
      { ...WILDCARD_SCHEMA, matched_event_types: "sign_in.completed" },
    ],
    ["event_type is missing", { object: "log_schema", fields: [] }],
  ])("fails with the unexpected-response error when %s", ([_label, malformed]) =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupSchema([body(malformed)]);

      const exit = yield* run("sign_in.completed");

      expect(messageOf(exit)).toBe(UNEXPECTED);
      expect(plain(captured.err)).not.toContain("PATH");
    }),
  );

  it.effect("prints a malformed object as-is with --json", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const malformed = { ...CONCRETE_SCHEMA, fields: "sign_in_id" };
      const { run } = setupSchema([body(malformed)]);

      yield* run("sign_in.completed", { json: true });

      expect(JSON.parse(captured.out)).toEqual(malformed);
    }),
  );

  it.effect("treats missing fields as no fields", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { fields: _fields, ...withoutFields } = CONCRETE_SCHEMA;
      const { run } = setupSchema([body(withoutFields)]);

      yield* run("sign_in.completed");

      expect(plain(captured.err)).toContain("This event type has no payload fields.");
    }),
  );

  it.effect.each<[string, typeof CONCRETE_SCHEMA | typeof WILDCARD_SCHEMA]>([
    ["a concrete type", CONCRETE_SCHEMA],
    ["a wildcard", WILDCARD_SCHEMA],
  ])("prints the log_schema object as-is for %s with --json", ([_label, schema]) =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupSchema([body(schema)]);

      yield* run(schema.event_type, { json: true });

      expect(JSON.parse(captured.out)).toEqual(schema);
    }),
  );

  it.effect("prints JSON in agent mode without --json", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupSchema();

      yield* run("sign_in.completed", {}, "agent");

      expect(JSON.parse(captured.out)).toEqual(CONCRETE_SCHEMA);
      expect(captured.err).not.toContain("PATH");
    }),
  );

  it.effect("prints a header with the event type, description and severity", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { run } = setupSchema();

      yield* run("sign_in.completed");

      expect(captured.out).toBe("");
      const err = plain(captured.err);
      expect(err).toContain("sign_in.completed");
      expect(err).toContain("A user completed a sign-in.");
      expect(err).toContain("Severity: success");
      expect(err).not.toContain("Matches:");
      expect(ui.out).toContain("Reading log schema");
    }),
  );

  it.effect("prints a PATH / TYPE / OPTIONAL / ENUM table", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupSchema();

      yield* run("sign_in.completed");

      const err = plain(captured.err);
      expect(err).toMatch(/PATH\s+TYPE\s+OPTIONAL\s+ENUM/);
      expect(err).toMatch(/sign_in_id\s+string\s+no\s+-/);
      expect(err).toMatch(/strategy\s+string\s+yes\s+password, email_code/);
      expect(err).toMatch(/attempts\s+integer\s+yes\s+-/);
    }),
  );

  it.effect("lists the matched event types for a wildcard", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupSchema([body(WILDCARD_SCHEMA)]);

      yield* run("sign_in.*");

      const err = plain(captured.err);
      expect(err).toContain("Matches: sign_in.completed, sign_in.failed");
      expect(err).not.toContain("Severity:");
    }),
  );

  it.effect("ends with a hint to filter on the first field", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupSchema();

      yield* run("sign_in.completed");

      expect(plain(captured.err)).toContain(
        "→ Filter on a field: clerk logs list --type sign_in.completed --payload-filter 'sign_in_id=<value>'",
      );
    }),
  );

  it.effect("quotes a wildcard event type in the hint", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupSchema([body(WILDCARD_SCHEMA)]);

      yield* run("sign_in.*");

      expect(plain(captured.err)).toContain("clerk logs list --type 'sign_in.*' --payload-filter");
    }),
  );

  it.effect.each<[string, { event_type: string; fields: unknown[] }, string]>([
    [
      "a concrete type",
      { ...CONCRETE_SCHEMA, fields: [] },
      "This event type has no payload fields.",
    ],
    [
      "a wildcard",
      { ...WILDCARD_SCHEMA, fields: [] },
      "The matched event types share no payload fields.",
    ],
  ])("says so when %s has no fields", ([_label, schema, message]) =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupSchema([body(schema)]);

      yield* run(schema.event_type);

      const err = plain(captured.err);
      expect(err).toContain(message);
      expect(err).not.toContain("PATH");
      expect(err).not.toContain("--payload-filter");
    }),
  );
});

const CATALOG = {
  object: "list",
  data: [
    {
      object: "log_schema",
      event_type: "session.created",
      description: "A session was created.",
      severity: "info",
      docs_group: "Session events",
      fields: [{ path: "session_id", type: "string", optional: false }],
    },
    {
      object: "log_schema",
      event_type: "sign_in.failed",
      description: "A sign-in attempt failed.",
      severity: "warning",
      docs_group: "Sign-in events",
      fields: [{ path: "reason", type: "string", optional: true, enum: ["bad_password"] }],
    },
    {
      object: "log_schema",
      event_type: "user.created",
      description: "A user was created.",
      severity: "success",
      docs_group: "Authentication events",
      fields: [{ path: "user_id", type: "string", optional: false }],
    },
    {
      object: "log_schema",
      event_type: "sign_in.completed",
      description: "A user completed a sign-in.",
      severity: "success",
      docs_group: "Sign-in events",
      fields: [],
    },
    {
      object: "log_schema",
      event_type: "aaa.ungrouped",
      fields: [],
    },
  ],
  total_count: 5,
};

describe("logs schema (no event type)", () => {
  const setupCatalog = (answers: Answer[] = [], platformOptions: LogsPlatformOptions = {}) =>
    setup(CATALOG, answers, platformOptions);

  it.effect("requests GET /logs/types with the pinned API version", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { run, requests, requestedUrl } = setupCatalog();

      yield* run(undefined, { json: true });

      expect(requests()).toHaveLength(1);
      expect(requests()[0]!.method).toBe("GET");
      expect(requestedUrl().pathname).toBe("/v1/logs/types");
      expect(requestedUrl().search).toBe("");
      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_test_123");
      expect(requests()[0]!.headers["clerk-api-version"]).toBe("2026-08-20");
    }),
  );

  it.effect("resolves the secret key from the targeting options", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { run, requests } = setupCatalog([], {
        env: { CLERK_SECRET_KEY: "" },
        apps: { app_1: [DEV_INSTANCE, PROD_INSTANCE] },
      });

      yield* run(undefined, { json: true, app: "app_1", instance: "prod" });

      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_live_prod");
    }),
  );

  it.effect("prefers --secret-key over the other targeting options", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { run, requests } = setupCatalog();

      yield* run(undefined, { json: true, secretKey: "sk_live_1", app: "app_1", instance: "prod" });

      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_live_1");
    }),
  );

  it.effect("wraps the network read in a spinner", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      yield* captureLog;
      const { run } = setupCatalog();

      yield* run(undefined);

      expect(ui.out).toContain("Fetching event types");
    }),
  );

  it.effect("prints the catalog as-is with --json, fields included", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupCatalog();

      yield* run(undefined, { json: true });

      expect(JSON.parse(captured.out)).toEqual(CATALOG);
      expect(captured.err).not.toContain("TYPE");
    }),
  );

  it.effect("prints JSON in agent mode without --json", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupCatalog();

      yield* run(undefined, {}, "agent");

      expect(JSON.parse(captured.out)).toEqual(CATALOG);
    }),
  );

  it.effect("prints one section per group on stderr, without fields", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { run } = setupCatalog();

      yield* run(undefined);

      expect(captured.out).toBe("");
      const err = framedLines(captured.err).join("\n");
      expect(err).toContain(
        [
          "Authentication events",
          "  user.created  A user was created.",
          "",
          "Session events",
          "  session.created  A session was created.",
          "",
          "Sign-in events",
          "  sign_in.completed  A user completed a sign-in.",
          "  sign_in.failed     A sign-in attempt failed.",
          "",
          "Other events",
          "  aaa.ungrouped",
        ].join("\n"),
      );
      expect(err).toContain("5 event types");
      expect(err).not.toContain("GROUP");
      expect(err).not.toContain("PATH");
      expect(err).not.toContain("session_id");
      expect(ui.out).toContain("Listing log event types");
    }),
  );

  it.each([
    [
      "the same group, by type",
      { docs_group: "a", event_type: "a.b" },
      { docs_group: "a", event_type: "a.c" },
      -1,
    ],
    [
      "different groups, by group",
      { docs_group: "b", event_type: "a.a" },
      { docs_group: "a", event_type: "z.z" },
      1,
    ],
    [
      "an ungrouped type after a grouped one",
      { event_type: "a.a" },
      { docs_group: "z", event_type: "z.z" },
      1,
    ],
    [
      "two identical entries",
      { docs_group: "a", event_type: "a.a" },
      { docs_group: "a", event_type: "a.a" },
      0,
    ],
  ])("compareByGroup orders %s", (_label, a, b, expected) => {
    const entry = (fields: object) => ({ object: "log_schema" as const, fields: [], ...fields });
    expect(Math.sign(compareByGroup(entry(a) as never, entry(b) as never))).toBe(expected);
  });

  it.effect("ends with the count and a hint to see a type's fields", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupCatalog();

      yield* run(undefined);

      const err = plain(captured.err);
      expect(err).toContain("5 event types");
      expect(err).toContain("→ See a type's fields: clerk logs schema <event-type>");
    }),
  );

  it.effect("says event type, singular, for one", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupCatalog([body({ ...CATALOG, data: [CATALOG.data[0]], total_count: 1 })]);

      yield* run(undefined);

      expect(plain(captured.err)).toContain("1 event type\n");
    }),
  );

  it.effect("says so when the catalog is empty", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupCatalog([body({ object: "list", data: [], total_count: 0 })]);

      yield* run(undefined);

      const err = plain(captured.err);
      expect(err).toContain("The instance has no event types to list.");
      expect(err).not.toContain("TYPE");
    }),
  );

  it.effect.each([
    { label: "null", body: null },
    { label: "a string", body: "<html>" },
    { label: "an array", body: [] },
    { label: "an object without data", body: { object: "list" } },
    { label: "data that is not an array", body: { object: "list", data: {} } },
    { label: "data with a non-object item", body: { object: "list", data: ["user.created"] } },
    { label: "data with a null item", body: { object: "list", data: [null] } },
  ])("fails in both modes when the response is $label", ({ body: malformed }) =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setup(malformed);

      expect(messageOf(yield* run(undefined, { json: true }))).toBe(UNEXPECTED);
      expect(messageOf(yield* run(undefined))).toBe(UNEXPECTED);
      expect(captured.out).toBe("");
    }),
  );

  it.effect("fails the table, but not --json, when an entry has no event_type", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const catalog = {
        object: "list",
        data: [{ object: "log_schema", fields: [] }],
        total_count: 1,
      };
      const { run } = setup(catalog);

      expect(messageOf(yield* run(undefined))).toBe(UNEXPECTED);
      expect(plain(captured.err)).not.toContain("TYPE");

      yield* run(undefined, { json: true });
      expect(JSON.parse(captured.out)).toEqual(catalog);
    }),
  );

  it.effect("turns a 404 into an error saying the API can't list event types yet", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupCatalog([
        new Response(
          JSON.stringify({ errors: [{ code: "resource_not_found", message: "not found" }] }),
          { status: 404 },
        ),
      ]);

      const exit = yield* run(undefined, { json: true });

      expect(failureOf(exit)).toBeInstanceOf(LogsError);
      const failure = asCliFailure(reportedFailureOf(exit));
      expect(failure.message).toContain("can't list event types yet");
      expect(failure.message).toContain("clerk logs schema sign_in.completed");
      // A code is what makes agent mode print the error as JSON.
      expect(failure.code).toBe(ERROR_CODE.LOG_TYPES_UNAVAILABLE);
      expect(captured.out).toBe("");
    }),
  );

  it.effect.each([401, 403, 429, 500])("propagates a %d with the list context", (status) =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { run } = setupCatalog([apiError(status, {}, `failed with ${status}`)]);

      const exit = yield* run(undefined, { json: true });

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(BapiRequestError);
      expect((error as BapiRequestError).status).toBe(status);
      expect((error as BapiRequestError).context).toBe("Failed to list the log event types");
      expect(captured.out).toBe("");
    }),
  );
});
