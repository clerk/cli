import { describe, expect, it } from "@effect/vitest";
import { captureLog, captureUi } from "../../test/lib/effect.ts";
import { Effect, Exit } from "effect";
import { HttpClientError } from "effect/http";
import { BapiResponseError, UsageError } from "../../lib/errors.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { failureOf, reportedFailureOf } from "../../test/lib/platform.ts";
import { DEV_INSTANCE, PROD_INSTANCE } from "../../test/lib/users.ts";
import { logsListProgram, MAX_REQUESTS, readLogsPage, type LogsListOptions } from "./list.ts";
import {
  type Answer,
  body,
  LOGS_CWD,
  logsPlatform,
  type LogsPlatformOptions,
  page,
  framedLines,
  plain,
  runLogs,
} from "./test-helpers.ts";

/** The log output of a test, with ui output kept off the terminal. */
const logOutput = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

const NOW = Date.UTC(2026, 10, 9, 18, 0, 0);

function makeLog(id: string, overrides: Record<string, unknown> = {}) {
  return {
    object: "log",
    id,
    event_time: Date.UTC(2026, 10, 9, 15, 30, 0),
    type: "user.created",
    actor: "user_123",
    subject: "user_123",
    event_context: {
      device: { ip_address: "203.0.113.7", location: { city: "Lima", country_code: "PE" } },
    },
    ...overrides,
  };
}

function setup(answers: Answer[] = [], platformOptions: LogsPlatformOptions = {}) {
  const platform = logsPlatform({
    fallback: () => page([makeLog("log_1")], { next_page_status: "false" }),
    ...platformOptions,
    answers,
  });
  const run = (options: LogsListOptions = {}, mode: "human" | "agent" = "human") =>
    runLogs(logsListProgram({ cwd: LOGS_CWD, ...options }), platform, mode, { now: NOW });
  return { platform, run, requestedUrl: platform.requestedUrl, requests: platform.logsRequests };
}

/** A failure to connect, as the fake HTTP client reports a thrown error. */
const connectionFailure = () => new TypeError("fetch failed");

const messageOf = (exit: Exit.Exit<unknown, unknown>) => reportedFailureOf(exit).message;

const isConnectionFailure = (exit: Exit.Exit<unknown, unknown>) =>
  HttpClientError.isHttpClientError(failureOf(exit));

describe("logs list", () => {
  it.effect("resolves the secret key from the targeting options", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requests } = setup([], {
        env: { CLERK_SECRET_KEY: "" },
        apps: { app_123: [DEV_INSTANCE, PROD_INSTANCE] },
      });

      const exit = yield* run({ json: true, app: "app_123", instance: "prod" });

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_live_prod");
    }),
  );

  it.effect("prefers --secret-key over the other targeting options", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requests } = setup();

      yield* run({ json: true, secretKey: "sk_test_override", app: "app_123", instance: "prod" });

      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_test_override");
    }),
  );

  it.effect("requests the flat view with the pinned API version and the default limit", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requests, requestedUrl } = setup();

      yield* run({ json: true });

      expect(requests()).toHaveLength(1);
      expect(requests()[0]!.method).toBe("GET");
      expect(requestedUrl().pathname).toBe("/v1/logs");
      expect(requestedUrl().search).toBe("?view=flat&limit=50");
      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_test_123");
      expect(requests()[0]!.headers["clerk-api-version"]).toBe("2026-08-20");
    }),
  );

  it.effect("wraps the network read in a spinner", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      yield* captureLog;
      const { run } = setup();

      yield* run();

      expect(ui.out).toContain("Fetching logs");
    }),
  );

  it.effect("keeps the spinner for a human with --json, and stdout is only the JSON", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { run } = setup();

      yield* run({ json: true });

      expect(ui.out).toContain("Fetching logs");
      expect(ui.out).not.toContain("Listing logs");
      expect(JSON.parse(captured.out).data).toHaveLength(1);
    }),
  );

  it.effect("draws no spinner in agent mode", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { run } = setup();

      yield* run({}, "agent");

      expect(ui.out).toBe("");
      expect(JSON.parse(captured.out).data).toHaveLength(1);
    }),
  );

  it.effect("passes --limit and --cursor through", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requestedUrl } = setup();

      yield* run({ json: true, limit: 10, cursor: "cur_prev" });

      const url = requestedUrl(0);
      expect(url.pathname).toBe("/v1/logs");
      expect(url.searchParams.get("limit")).toBe("10");
      expect(url.searchParams.get("starting_after")).toBe("cur_prev");
    }),
  );

  it.effect("sends the time range as event_time_after / event_time_before on every page", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requestedUrl } = setup([
        page([], { next_page_status: "unknown", starting_after: "cur_1" }),
        page([makeLog("log_1")], { next_page_status: "false" }),
      ]);

      yield* run({ json: true, from: 1_000, to: 2_000 });

      expect(requestedUrl(0).searchParams.get("event_time_after")).toBe("1000");
      expect(requestedUrl(0).searchParams.get("event_time_before")).toBe("2000");
      expect(requestedUrl(1).searchParams.get("event_time_after")).toBe("1000");
      expect(requestedUrl(1).searchParams.get("event_time_before")).toBe("2000");
    }),
  );

  it.effect("turns --since into event_time_after relative to now", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requestedUrl } = setup();

      yield* run({ json: true, since: 3_600_000 });

      expect(requestedUrl(0).searchParams.get("event_time_after")).toBe(String(NOW - 3_600_000));
      expect(requestedUrl(0).searchParams.get("event_time_before")).toBeNull();
    }),
  );

  it.effect("sends no time bounds without time flags", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requestedUrl } = setup();

      yield* run({ json: true });

      expect(requestedUrl(0).searchParams.has("event_time_after")).toBe(false);
      expect(requestedUrl(0).searchParams.has("event_time_before")).toBe(false);
    }),
  );

  it.effect("rejects an invalid time range before resolving a key or calling the API", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, platform } = setup();

      const exit = yield* run({ json: true, since: 3_600_000, from: 1_000 });

      expect(failureOf(exit)).toBeInstanceOf(UsageError);
      expect(messageOf(exit)).toBe("Pass either --since or --from, not both.");
      expect(platform.requests).toHaveLength(0);
    }),
  );

  it.effect("encodes repeated payload filters as bracketed params", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requests, requestedUrl } = setup();

      yield* run({
        json: true,
        type: "user.created",
        payloadFilter: ["user_id=user_1", "email_address=a+b@example.com"],
      });

      expect(requests()[0]!.url).toContain("payload_filter%5Buser_id%5D=user_1");
      expect(requests()[0]!.url).toContain("payload_filter%5Bemail_address%5D=a%2Bb%40example.com");
      expect(requestedUrl(0).searchParams.get("payload_filter[email_address]")).toBe(
        "a+b@example.com",
      );
    }),
  );

  it.effect("sends the event filters on every page", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requests, requestedUrl } = setup([
        page([], { next_page_status: "unknown", starting_after: "cur_1" }),
        page([makeLog("log_1")], { next_page_status: "false" }),
      ]);

      yield* run({
        json: true,
        type: "user.created",
        user: "user_123",
        payloadFilter: ["user_id=user_123"],
        fields: "user_id",
        endUserOnly: true,
      });

      expect(requests()).toHaveLength(2);
      const later = requestedUrl(1).searchParams;
      expect(later.get("starting_after")).toBe("cur_1");
      expect(later.get("type")).toBe("user.created");
      expect(later.get("user_id")).toBe("user_123");
      expect(later.get("payload_filter[user_id]")).toBe("user_123");
      expect(later.get("payload_fields")).toBe("user_id");
      expect(later.get("end_user_facing_only")).toBe("true");
    }),
  );

  it.effect("rejects invalid filters before resolving a key or calling the API", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, platform } = setup();

      const exit = yield* run({ json: true, user: "user_1", actor: "user_2" });

      expect(messageOf(exit)).toBe("--user can't be combined with --actor.");
      expect(platform.requests).toHaveLength(0);
    }),
  );

  it.effect("adds a PAYLOAD column with the requested fields when --fields is set", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup([
        page(
          [
            makeLog("log_1", { payload: { user_id: "user_123", has_password: true } }),
            makeLog("log_2", { payload: { "device.os": "iOS", nested: { a: 1 } } }),
            makeLog("log_3", { payload: {} }),
          ],
          { next_page_status: "false" },
        ),
      ]);

      yield* run({ type: "user.*", fields: "user_id,has_password" });

      const err = plain(captured.err);
      expect(err).toMatch(/LOCATION\s+PAYLOAD\s+LOG ID/);
      expect(err).toContain("user_id=user_123 has_password=true");
      expect(err).toContain("device.os=iOS nested.a=1");
      expect(err).toMatch(/Lima, PE\s+-\s+log_3/);
    }),
  );

  it.effect("escapes control characters in payload strings in the PAYLOAD column", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup([
        page([makeLog("log_1", { payload: { username: "a\x1b[2Jb\x9bc\nd" } })], {
          next_page_status: "false",
        }),
      ]);

      yield* run({ type: "user.created", fields: "username" });

      expect(captured.err).toContain("username=a\\u001b[2Jb\\u009bc\\u000ad");
      expect(captured.err).not.toContain("\x1b[2J");
      expect(captured.err).not.toContain("\x9b");
    }),
  );

  it.effect("leaves the PAYLOAD column out without --fields", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup();

      yield* run();

      expect(plain(captured.err)).not.toContain("PAYLOAD");
    }),
  );

  it.effect("passes payloads through unchanged in JSON output", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const entry = makeLog("log_1", { payload: { user_id: "user_123" } });
      const { run } = setup([page([entry], { next_page_status: "false" })]);

      yield* run({ json: true, type: "user.created", fields: "user_id" });

      expect(JSON.parse(captured.out).data).toEqual([entry]);
    }),
  );

  it.effect("keeps paging while next_page_status is unknown, asking only for what is left", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run, requests, requestedUrl } = setup([
        page([], { next_page_status: "unknown", starting_after: "cur_1" }),
        page([makeLog("log_1")], { next_page_status: "unknown", starting_after: "cur_2" }),
        page([makeLog("log_2"), makeLog("log_3")], {
          next_page_status: "true",
          starting_after: "cur_3",
        }),
      ]);

      yield* run({ json: true, limit: 3 });

      expect(requests()).toHaveLength(3);
      expect(requestedUrl(0).searchParams.get("starting_after")).toBeNull();
      expect(requestedUrl(1).searchParams.get("starting_after")).toBe("cur_1");
      expect(requestedUrl(2).searchParams.get("starting_after")).toBe("cur_2");
      expect(requestedUrl(2).searchParams.get("limit")).toBe("2");

      const output = JSON.parse(captured.out);
      expect(output.data.map((entry: { id: string }) => entry.id)).toEqual([
        "log_1",
        "log_2",
        "log_3",
      ]);
      expect(output.cursor.next).toBe("cur_3");
    }),
  );

  it.effect("stops when the API reports no more pages", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run, requests } = setup([
        page([makeLog("log_1")], { next_page_status: "false", starting_after: "cur_1" }),
      ]);

      yield* run({ json: true });

      expect(requests()).toHaveLength(1);
      expect(JSON.parse(captured.out).cursor.next).toBeNull();
    }),
  );

  it.effect("stops with an error when the API repeats the cursor it was given", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requests } = setup([], {
        fallback: () => page([], { next_page_status: "unknown", starting_after: "cur_stuck" }),
      });

      const exit = yield* run({ json: true, cursor: "cur_stuck" });

      expect(messageOf(exit)).toContain("same cursor twice");
      expect(requests()).toHaveLength(1);
    }),
  );

  it.effect("returns the cursor to continue from after the request budget runs out", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      let request = 0;
      const { run, requests } = setup([], {
        fallback: () => {
          request += 1;
          return page([], { next_page_status: "unknown", starting_after: `cur_${request}` });
        },
      });

      yield* run({ json: true });

      expect(requests()).toHaveLength(MAX_REQUESTS);
      const output = JSON.parse(captured.out);
      expect(output.data).toEqual([]);
      expect(output.cursor.next).toBe(`cur_${MAX_REQUESTS}`);
    }),
  );

  it.effect("prints a { data, cursor } envelope with the searched range and retention", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup([
        page([], {
          next_page_status: "unknown",
          starting_after: "cur_1",
          searched_from: 3_000,
          searched_to: 4_000,
        }),
        page([makeLog("log_1")], {
          next_page_status: "false",
          retention_limit_reached: true,
          retention_days: 7,
          searched_from: 1_000,
          searched_to: 3_000,
        }),
      ]);

      yield* run({ json: true });

      expect(JSON.parse(captured.out)).toEqual({
        data: [makeLog("log_1")],
        cursor: {
          next: null,
          retention_limit_reached: true,
          retention_days: 7,
          searched_from: 1_000,
          searched_to: 4_000,
        },
      });
    }),
  );

  it.effect("prints JSON in agent mode without --json", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup();

      yield* run({}, "agent");

      expect(JSON.parse(captured.out).data).toHaveLength(1);
      expect(captured.err).not.toContain("TIME");
    }),
  );

  it.effect("prints a table and a summary pointing at the next cursor", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { run } = setup([
        page([makeLog("log_1"), makeLog("log_2", { actor: "", type: "session.created" })], {
          next_page_status: "true",
          starting_after: "cur_next",
        }),
      ]);

      yield* run({ limit: 2 });

      expect(captured.out).toBe("");
      const err = plain(captured.err);
      expect(err).toMatch(/TIME\s+TYPE\s+ACTOR\s+SUBJECT\s+LOCATION\s+LOG ID/);
      expect(captured.err).toContain("user.created");
      expect(captured.err).toContain("session.created");
      expect(captured.err).toContain("Lima, PE");
      expect(captured.err).toContain("log_2");
      expect(captured.err).toContain("2 logs");
      expect(captured.err).toContain("--cursor cur_next");
      expect(ui.out).toContain("Listing logs");
    }),
  );

  it.effect("warns when no logs are found", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup([page([], { next_page_status: "false" })]);

      yield* run();

      expect(captured.err).toContain("No logs found.");
      expect(captured.err).not.toContain("--cursor");
    }),
  );

  it.effect.each([
    [7, "Results only go back 7 days, your plan's log retention."],
    [1, "Results only go back 1 day, your plan's log retention."],
  ])("warns when a %i-day retention cut the results", ([days, warning]) =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup([
        page([makeLog("log_1")], {
          next_page_status: "false",
          retention_limit_reached: true,
          retention_days: days,
        }),
      ]);

      yield* run();

      expect(captured.err).toContain(warning);
    }),
  );

  it.effect("propagates API errors from the first request without printing data", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup([connectionFailure()]);

      const exit = yield* run({ json: true });

      expect(isConnectionFailure(exit)).toBe(true);
      expect(captured.out).toBe("");
    }),
  );

  it.effect("propagates API errors when no logs were collected before the failure", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup([
        page([], { next_page_status: "unknown", starting_after: "cur_1" }),
        connectionFailure(),
      ]);

      const exit = yield* run({ json: true });

      expect(isConnectionFailure(exit)).toBe(true);
      expect(captured.out).toBe("");
    }),
  );

  it.effect("prints the logs already fetched as JSON when a later page fails", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run, requestedUrl } = setup([
        page([makeLog("log_1")], { next_page_status: "unknown", starting_after: "cur_1" }),
        connectionFailure(),
      ]);

      const exit = yield* run({ json: true, limit: 5 });

      expect(isConnectionFailure(exit)).toBe(true);
      const output = JSON.parse(captured.out);
      expect(output.data.map((entry: { id: string }) => entry.id)).toEqual(["log_1"]);
      expect(output.cursor.next).toBe("cur_1");
      expect(requestedUrl(1).searchParams.get("starting_after")).toBe("cur_1");
    }),
  );

  const malformedBodies = [
    { label: "null", body: null },
    { label: "a string", body: "<html>" },
    { label: "an array", body: [makeLog("log_x")] },
    { label: "an object without data", body: { cursor: { next_page_status: "false" } } },
    { label: "an object whose data isn't an array", body: { data: {} } },
    { label: "an object whose data holds null", body: { data: [null] } },
    { label: "an object whose data holds a string", body: { data: [makeLog("log_y"), "log_z"] } },
    { label: "an object whose data holds an array", body: { data: [[]] } },
  ];

  it.effect.each(malformedBodies)(
    "keeps the logs already fetched when a later page's body is $label",
    ({ body: malformed }) =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { run } = setup([
          page([makeLog("log_1")], { next_page_status: "unknown", starting_after: "cur_1" }),
          body(malformed),
        ]);

        const exit = yield* run({ json: true, limit: 5 });

        expect(messageOf(exit)).toBe("The Logs API returned an unexpected response.");
        const output = JSON.parse(captured.out);
        expect(output.data.map((entry: { id: string }) => entry.id)).toEqual(["log_1"]);
        expect(output.cursor.next).toBe("cur_1");
      }),
  );

  it.effect.each(malformedBodies)(
    "fails without printing data when the first page's body is $label",
    ({ body: malformed }) =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { run } = setup([body(malformed)]);

        const exit = yield* run({ json: true });

        expect(messageOf(exit)).toBe("The Logs API returned an unexpected response.");
        expect(captured.out).toBe("");
      }),
  );

  it.effect("prints the table and a warning when a later page fails", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setup([
        page([makeLog("log_1")], { next_page_status: "unknown", starting_after: "cur_1" }),
        connectionFailure(),
      ]);

      const exit = yield* run({ limit: 5 });

      expect(isConnectionFailure(exit)).toBe(true);
      expect(captured.out).toBe("");
      expect(captured.err).toContain("log_1");
      expect(captured.err).toContain("1 log");
      expect(captured.err).toContain("Listing stopped early because a request failed");
      expect(captured.err).toContain("--cursor cur_1");
    }),
  );
});

function makeGroup(groupId: string, overrides: Record<string, unknown> = {}) {
  const events = [
    makeLog("log_g1", { type: "sign_in.created", event_time: Date.UTC(2026, 10, 9, 15, 0, 0) }),
    makeLog("log_g2", { type: "sign_in.completed", event_time: Date.UTC(2026, 10, 9, 15, 0, 5) }),
  ];
  return {
    object: "log_group",
    group_id: groupId,
    group_type: "sign_in",
    started_at: Date.UTC(2026, 10, 9, 15, 0, 0),
    event_count: 2,
    status: "completed",
    status_label: "Completed",
    subject: "user_123",
    first_event: events[0],
    events,
    has_more_events: false,
    events_cursor: null,
    ...overrides,
  };
}

describe("logs list --grouped", () => {
  const setupGrouped = (answers: Answer[] = []) =>
    setup(answers, {
      fallback: () => page([makeGroup("sia_1")], { next_page_status: "false" }),
    });

  it.effect("requests view=grouped with the default limit", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requests, requestedUrl } = setupGrouped();

      yield* run({ json: true, grouped: true });

      expect(requestedUrl().search).toBe("?view=grouped&limit=50");
      expect(requests()[0]!.headers["clerk-api-version"]).toBe("2026-08-20");
      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_test_123");
    }),
  );

  it.effect(
    "sends repeated --group-type and --status, deduplicated, with the event filters and time range",
    () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { run, requestedUrl } = setupGrouped();

        yield* run({
          json: true,
          grouped: true,
          groupType: ["sign_in", "sign_up", "sign_in"],
          status: ["failed"],
          type: "sign_in.*",
          from: 1_000,
          limit: 100,
          cursor: "cur_prev",
        });

        const params = requestedUrl(0).searchParams;
        expect(params.get("view")).toBe("grouped");
        expect(params.get("limit")).toBe("100");
        expect(params.getAll("group_type")).toEqual(["sign_in", "sign_up"]);
        expect(params.getAll("status")).toEqual(["failed"]);
        expect(params.get("type")).toBe("sign_in.*");
        expect(params.get("event_time_after")).toBe("1000");
        expect(params.get("starting_after")).toBe("cur_prev");
      }),
  );

  it.effect(
    "keeps paging while next_page_status is unknown, with the group filters on every page",
    () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { run, requests, requestedUrl } = setupGrouped([
          page([], { next_page_status: "unknown", starting_after: "gcur_1" }),
          page([makeGroup("sia_1")], { next_page_status: "true", starting_after: "gcur_2" }),
        ]);

        yield* run({ json: true, grouped: true, groupType: ["sign_in"], limit: 1 });

        expect(requests()).toHaveLength(2);
        const later = requestedUrl(1).searchParams;
        expect(later.get("view")).toBe("grouped");
        expect(later.get("starting_after")).toBe("gcur_1");
        expect(later.get("group_type")).toBe("sign_in");
        expect(JSON.parse(captured.out).cursor.next).toBe("gcur_2");
      }),
  );

  it.effect.each([
    { label: "null", data: [null] },
    { label: "a string", data: [makeGroup("sia_1"), "sia_2"] },
    { label: "an array", data: [[]] },
  ])("fails cleanly when a grouped page's data holds $label", ({ data }) =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setupGrouped([page(data, { next_page_status: "false" })]);

      const exit = yield* run({ json: true, grouped: true });

      expect(messageOf(exit)).toBe("The Logs API returned an unexpected response.");
      expect(captured.out).toBe("");
    }),
  );

  it.effect("never sends group parameters without --grouped", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const { run, requestedUrl } = setupGrouped();

      yield* run({ json: true });

      const params = requestedUrl(0).searchParams;
      expect(params.get("view")).toBe("flat");
      expect(params.has("group_type")).toBe(false);
      expect(params.has("status")).toBe(false);
    }),
  );

  const invalidGrouped: Array<{ label: string; options: LogsListOptions; message: string }> = [
    {
      label: "--group-type without --grouped",
      options: { groupType: ["sign_in"] },
      message: "--group-type requires --grouped.",
    },
    {
      label: "--status without --grouped",
      options: { status: ["failed"] },
      message: "--status requires --grouped.",
    },
    {
      label: "--limit over 100 with --grouped",
      options: { grouped: true, limit: 101 },
      message: "--limit can be at most 100 with --grouped",
    },
  ];

  it.effect.each(invalidGrouped)(
    "rejects $label before resolving a key or calling the API",
    ({ options, message }) =>
      Effect.gen(function* () {
        yield* logOutput;
        const { run, platform } = setupGrouped();

        const exit = yield* run({ json: true, ...options });

        expect(messageOf(exit)).toContain(message);
        expect(platform.requests).toHaveLength(0);
      }),
  );

  it.effect.each(invalidGrouped)(
    "rejects $label before opening the Listing logs frame",
    ({ options, message }) =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        yield* captureLog;
        const { run } = setupGrouped();

        const exit = yield* run(options);

        expect(messageOf(exit)).toContain(message);
        expect(ui.out).not.toContain("Listing logs");
      }),
  );

  it.effect("passes groups and ungrouped logs through unchanged in JSON output", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const items = [
        makeGroup("sia_1"),
        makeLog("log_free", { type: "user.updated" }),
        makeGroup("sua_1", { group_type: "sign_up", status: null, status_label: null }),
      ];
      const { run } = setupGrouped([
        page(items, { next_page_status: "false", searched_from: 1_000, searched_to: 2_000 }),
      ]);

      yield* run({ json: true, grouped: true });

      expect(JSON.parse(captured.out)).toEqual({
        data: items,
        cursor: {
          next: null,
          retention_limit_reached: false,
          retention_days: null,
          searched_from: 1_000,
          searched_to: 2_000,
        },
      });
    }),
  );

  it.effect(
    "prints one row per group with its events indented, and ungrouped logs as rows of their own",
    () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { run } = setupGrouped([
          page(
            [
              makeGroup("sia_1"),
              makeLog("log_free", { type: "user.updated" }),
              makeGroup("sua_1", {
                group_type: "sign_up",
                status: "failed",
                events: [makeLog("log_s1", { type: "sign_up.created" })],
                event_count: 1,
              }),
              makeGroup("sia_2", {
                status: null,
                status_label: null,
                events: [makeLog("log_p1", { type: "sign_in.created" })],
                event_count: 1,
              }),
            ],
            { next_page_status: "true", starting_after: "gcur_next" },
          ),
        ]);

        yield* run({ grouped: true, limit: 4 });

        expect(captured.out).toBe("");
        const lines = framedLines(captured.err);
        const header = lines.findIndex((line) =>
          /STARTED\s+TYPE\s+GROUP\s+STATUS\s+SUBJECT\s+EVENTS/.test(line),
        );
        expect(header).toBeGreaterThanOrEqual(0);
        const table = lines.slice(header + 1, header + 15);
        // The event rows' own header, indented like them.
        expect(table[0]).toMatch(/^ {2}TIME\s+TYPE\s+ACTOR\s+SUBJECT\s+LOCATION\s+LOG ID$/);
        // A blank line before each block.
        expect(table[1]).toBe("");
        expect(table[2]).toMatch(/^\S.*sign_in\s+sia_1\s+completed\s+user_123\s+2$/);
        expect(table[3]).toMatch(/^ {2}\S.*sign_in\.created .*log_g1$/);
        expect(table[4]).toMatch(/^ {2}\S.*sign_in\.completed .*log_g2$/);
        expect(table[5]).toBe("");
        expect(table[6]).toMatch(/^\S.*\s-\s+-\s+user_123\s+1$/);
        expect(table[7]).toMatch(/^ {2}\S.*user\.updated .*log_free$/);
        expect(table[8]).toBe("");
        expect(table[9]).toMatch(/sign_up\s+sua_1\s+failed\s+user_123\s+1$/);
        expect(table[10]).toMatch(/^ {2}\S.*sign_up\.created .*log_s1$/);
        expect(table[11]).toBe("");
        // A flow that hasn't concluded leaves STATUS empty.
        expect(table[12]).toMatch(/sign_in\s+sia_2\s+user_123\s+1$/);
        expect(table[13]).toMatch(/^ {2}\S.*sign_in\.created .*log_p1$/);
        expect(captured.err).toContain("3 groups, 1 log outside a group");
        expect(captured.err).toContain("--cursor gcur_next");
      }),
  );

  it.effect("colors the status green when completed and red when failed", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setupGrouped([
        page([makeGroup("sia_1"), makeGroup("sia_2", { status: "failed" })], {
          next_page_status: "false",
        }),
      ]);

      yield* run({ grouped: true });

      expect(captured.err).toContain("\x1b[32mcompleted\x1b[0m");
      expect(captured.err).toContain("\x1b[31mfailed\x1b[0m");
    }),
  );

  it.effect.each([
    {
      label: "the matching count when event filters were applied",
      overrides: {
        has_more_events: true,
        event_count: 80,
        matched_event_count: 53,
        events_cursor: "ecur_1",
      },
      note: "  51 more matching events not shown; read them with `clerk logs get sia_1 --cursor ecur_1` and the same filters",
      events: "53 of 80",
    },
    {
      label: "no count without event filters",
      overrides: { has_more_events: true, event_count: 80, events_cursor: "ecur_1" },
      note: "  more events not shown; read them with `clerk logs get sia_1 --cursor ecur_1`",
      events: "80",
    },
  ])("notes the events a group left out, with $label", ({ overrides, note, events }) =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setupGrouped([
        page([makeGroup("sia_1", overrides)], { next_page_status: "false" }),
      ]);

      yield* run({ grouped: true });

      const lines = framedLines(captured.err);
      expect(lines.find((line) => line.includes("sia_1"))).toMatch(new RegExp(`\\s${events}$`));
      expect(lines[lines.findIndex((line) => line.includes("log_g2")) + 1]).toBe(note);
    }),
  );

  it.effect("adds the PAYLOAD column to event rows with --fields", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setupGrouped([
        page(
          [
            makeGroup("sua_1", {
              events: [makeLog("log_s1", { type: "sign_up.created", payload: { status: "x" } })],
            }),
          ],
          { next_page_status: "false" },
        ),
      ]);

      yield* run({ grouped: true, type: "sign_up.created", fields: "status" });

      expect(plain(captured.err)).toMatch(/sign_up\.created .*status=x\s+log_s1/);
    }),
  );

  it.effect("warns when no groups are found", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setupGrouped([page([], { next_page_status: "false" })]);

      yield* run({ grouped: true });

      expect(captured.err).toContain("No logs found.");
      expect(captured.err).toContain("0 groups");
    }),
  );

  it.effect("keeps the groups already fetched when a later page fails", () =>
    Effect.gen(function* () {
      const captured = yield* logOutput;
      const { run } = setupGrouped([
        page([makeGroup("sia_1")], { next_page_status: "unknown", starting_after: "gcur_1" }),
        connectionFailure(),
      ]);

      const exit = yield* run({ json: true, grouped: true, limit: 5 });

      expect(isConnectionFailure(exit)).toBe(true);
      const output = JSON.parse(captured.out);
      expect(output.data.map((item: { group_id: string }) => item.group_id)).toEqual(["sia_1"]);
      expect(output.cursor.next).toBe("gcur_1");
    }),
  );
});

describe("readLogsPage", () => {
  it("gives the unexpected-response error a code, so agent mode prints it as JSON", () => {
    const exit = Effect.runSyncExit(readLogsPage({ nope: 1 }));

    expect(failureOf(exit)).toBeInstanceOf(BapiResponseError);
    expect(reportedFailureOf(exit)).toMatchObject({ code: ERROR_CODE.BAPI_UNEXPECTED_RESPONSE });
  });
});
