import { describe, expect, it } from "@effect/vitest";
import { captureLog, captureUi } from "../../test/lib/effect.ts";
import { Effect, Exit } from "effect";
import { BapiRequestError, BapiResponseError, LogsError, UsageError } from "../../lib/errors.ts";
import { EXIT_CODE } from "../../startup/errors.ts";
import { asCliFailure, failureOf, reportedFailureOf } from "../../test/lib/platform.ts";
import { DEV_INSTANCE, LINKED_PROFILE, PROD_INSTANCE } from "../../test/lib/users.ts";
import { groupSubject, logsGetProgram, parseLogLookup, type LogsGetOptions } from "./get.ts";
import {
  type Answer,
  apiError,
  body,
  LOGS_CWD,
  logsPlatform,
  type LogsPlatformOptions,
  page,
  plain,
  runLogs,
} from "./test-helpers.ts";

/** The log output of a test, with ui output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

const GROUP_ID = "sua_2xYzAbC123";
const STARTED_AT = Date.UTC(2026, 10, 9, 15, 30, 0);

function makeLog(id: string, overrides: Record<string, unknown> = {}) {
  return {
    object: "log",
    id,
    event_time: STARTED_AT,
    type: "sign_up.created",
    actor: "",
    subject: "ins_123",
    group_id: GROUP_ID,
    group_type: "sign_up",
    group_started_at: STARTED_AT,
    event_context: {
      device: { ip_address: "203.0.113.7", location: { city: "Lima", country_code: "PE" } },
    },
    ...overrides,
  };
}

function notFound() {
  return new Response(
    JSON.stringify({ errors: [{ code: "resource_not_found", message: "not found" }] }),
    { status: 404 },
  );
}

const lookup = (raw: string | undefined) => Effect.runSyncExit(parseLogLookup(raw));

function setup(answers: Answer[] = [], platformOptions: LogsPlatformOptions = {}) {
  const platform = logsPlatform({
    fallback: () => page([makeLog("log_1")], { next_page_status: "false" }),
    ...platformOptions,
    answers,
  });
  const run = (
    id: string | undefined,
    options: LogsGetOptions = {},
    mode: "human" | "agent" = "human",
  ) => runLogs(logsGetProgram(id, { cwd: LOGS_CWD, ...options }), platform, mode);
  return { platform, run, requestedUrl: platform.requestedUrl, requests: platform.logsRequests };
}

const messageOf = (exit: Exit.Exit<unknown, unknown>) => reportedFailureOf(exit).message;

describe("parseLogLookup", () => {
  it.each<[string, "sign_in" | "sign_up"]>([
    ["sia_2xYzAbC123", "sign_in"],
    ["sua_2xYzAbC123", "sign_up"],
    ["  sia_abc  ", "sign_in"],
  ])("reads %p as a %s group", (raw, groupType) => {
    expect(lookup(raw)).toEqual(Exit.succeed({ kind: "group", id: raw.trim(), groupType }));
  });

  it("reads a UUID as a log ID", () => {
    expect(lookup("019D8E31-A1BC-7E07-9347-0FD20B25C475")).toEqual(
      Exit.succeed({ kind: "log", id: "019d8e31-a1bc-7e07-9347-0fd20b25c475" }),
    );
  });

  it.each([["sia_"], ["sua_"], ["sia_abc/def"], ["user_123"], ["sess_123"], ["hello"], ["1"]])(
    "rejects %p as a usage error listing the accepted forms",
    (raw) => {
      expect(messageOf(lookup(raw))).toBe(
        `Invalid ID "${raw}". Pass the ID of a log group: a sign-in ID (sia_…) or a sign-up ID (sua_…).`,
      );
    },
  );

  it.each([[undefined], [""], ["   "]])("asks for an ID when given %p", (raw) => {
    const exit = lookup(raw);
    expect(failureOf(exit)).toBeInstanceOf(UsageError);
    const failure = asCliFailure(reportedFailureOf(exit));
    expect(failure.exitCode).toBe(EXIT_CODE.USAGE);
    expect(failure.message).toContain("Pass the ID of a log group");
  });
});

describe("groupSubject", () => {
  it("is the latest user a log is about", () => {
    expect(
      groupSubject([
        makeLog("a", { subject: "ins_1" }),
        makeLog("b", { subject: "user_1" }),
        makeLog("c", { subject: "user_2" }),
        makeLog("d", { subject: "ins_1" }),
      ] as never),
    ).toBe("user_2");
  });

  it("falls back to the first log's subject without a user", () => {
    expect(groupSubject([makeLog("a", { subject: "ins_1" })] as never)).toBe("ins_1");
  });

  it("is undefined without logs", () => {
    expect(groupSubject([])).toBeUndefined();
  });
});

describe("logs get", () => {
  it.effect(
    "requests the group's events with the pinned API version, the default limit and no started_at",
    () =>
      Effect.gen(function* () {
        yield* output;
        const { run, requests, requestedUrl } = setup();

        yield* run(GROUP_ID, { json: true });

        expect(requests()).toHaveLength(1);
        expect(requests()[0]!.method).toBe("GET");
        expect(requestedUrl().pathname).toBe(`/v1/logs/groups/${GROUP_ID}/events`);
        expect(requestedUrl().search).toBe("?limit=50");
        expect(requests()[0]!.headers.authorization).toBe("Bearer sk_test_123");
        expect(requests()[0]!.headers["clerk-api-version"]).toBe("2026-08-20");
        expect(requestedUrl().searchParams.has("started_at")).toBe(false);
      }),
  );

  it.effect("resolves the secret key from the targeting options", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, requests } = setup([], {
        env: { CLERK_SECRET_KEY: "" },
        apps: { app_1: [DEV_INSTANCE, PROD_INSTANCE] },
      });

      yield* run(GROUP_ID, { json: true, app: "app_1", instance: "prod" });

      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_live_prod");
    }),
  );

  it.effect("prefers --secret-key over the other targeting options", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, requests } = setup();

      yield* run(GROUP_ID, { json: true, secretKey: "sk_test_x", app: "app_1", instance: "prod" });

      expect(requests()[0]!.headers.authorization).toBe("Bearer sk_test_x");
    }),
  );

  it.effect("wraps the request in a spinner", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      yield* captureLog;
      const { run } = setup();

      yield* run(GROUP_ID);

      expect(ui.out).toContain("Fetching logs");
    }),
  );

  it.effect("passes --limit and --cursor (as starting_after) through", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, requestedUrl } = setup();

      yield* run(GROUP_ID, { json: true, limit: 10, cursor: "cur_events" });

      const url = requestedUrl();
      expect(url.pathname).toBe(`/v1/logs/groups/${GROUP_ID}/events`);
      expect(url.searchParams.get("limit")).toBe("10");
      expect(url.searchParams.get("starting_after")).toBe("cur_events");
    }),
  );

  it.effect("sends the event filters", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, requestedUrl } = setup();

      yield* run(GROUP_ID, {
        json: true,
        type: "sign_up.*",
        user: "user_123",
        payloadFilter: ["user_id=user_123"],
        fields: "user_id",
        endUserOnly: true,
      });

      const params = requestedUrl().searchParams;
      expect(params.get("type")).toBe("sign_up.*");
      expect(params.get("user_id")).toBe("user_123");
      expect(params.get("payload_filter[user_id]")).toBe("user_123");
      expect(params.get("payload_fields")).toBe("user_id");
      expect(params.get("end_user_facing_only")).toBe("true");
      expect(params.has("view")).toBe(false);
    }),
  );

  it.effect("rejects invalid filters before resolving a key or calling the API", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup();

      const exit = yield* run(GROUP_ID, { user: "user_1", actor: "user_2" });

      expect(messageOf(exit)).toBe("--user can't be combined with --actor.");
      expect(platform.requests).toHaveLength(0);
    }),
  );

  it.effect("rejects a log ID as not supported yet, before any request", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup();

      const exit = yield* run("019d8e31-a1bc-7e07-9347-0fd20b25c475", { json: true });

      expect(failureOf(exit)).toBeInstanceOf(UsageError);
      const failure = asCliFailure(reportedFailureOf(exit));
      expect(failure.exitCode).toBe(EXIT_CODE.USAGE);
      expect(failure.message).toBe(
        "Looking up a single log by its ID isn't supported yet. Pass the ID of a log group instead: a sign-in ID (sia_…) or a sign-up ID (sua_…).",
      );
      expect(platform.requests).toHaveLength(0);
    }),
  );

  it.effect("rejects an invalid ID before any request", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup();

      const exit = yield* run("user_123", { json: true });

      expect(messageOf(exit)).toContain('Invalid ID "user_123"');
      expect(platform.requests).toHaveLength(0);
    }),
  );

  it.effect("turns a 404 into a log-group-not-found error naming the targeted instance", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup([notFound()], {
        env: { CLERK_SECRET_KEY: "" },
        apps: { app_1: [DEV_INSTANCE] },
      });

      const exit = yield* run(GROUP_ID, { json: true, app: "app_1", instance: "dev" });

      expect(failureOf(exit)).toBeInstanceOf(LogsError);
      const failure = asCliFailure(reportedFailureOf(exit));
      expect(failure.code).toBe("log_group_not_found");
      expect(
        failure.message?.startsWith(
          `Log group not found: no log group ${GROUP_ID} in My App (development).`,
        ),
        failure.message,
      ).toBe(true);
    }),
  );

  it.effect("names the linked application on a 404", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup([notFound()], {
        env: { CLERK_SECRET_KEY: "" },
        profiles: { [LOGS_CWD]: LINKED_PROFILE },
        apps: { app_linked: [DEV_INSTANCE] },
      });

      const exit = yield* run(GROUP_ID, { json: true });

      expect(
        messageOf(exit)?.startsWith(
          `Log group not found: no log group ${GROUP_ID} in Linked App (development).`,
        ),
        messageOf(exit),
      ).toBe(true);
    }),
  );

  it.effect("names the secret key's instance on a 404 when --secret-key picked it", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup([notFound()]);

      const exit = yield* run(GROUP_ID, { json: true, secretKey: "sk_test_x" });

      expect(messageOf(exit)).toContain(
        `Log group not found: no log group ${GROUP_ID} in the instance of this secret key.`,
      );
    }),
  );

  it.effect("names the secret key's instance on a 404 when CLERK_SECRET_KEY picked it", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup([notFound()], {
        env: { CLERK_SECRET_KEY: "sk_test_env" },
        apps: { app_linked: [DEV_INSTANCE] },
        profiles: { [LOGS_CWD]: LINKED_PROFILE },
      });

      const exit = yield* run(GROUP_ID, { json: true });

      expect(messageOf(exit)).toContain("in the instance of this secret key.");
      // The target isn't looked up when the key alone picked it.
      expect(platform.requests.filter((request) => request.url.includes("/platform/"))).toEqual([]);
    }),
  );

  it.effect("passes other API errors through", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup([apiError(422, {}, "bad")]);

      const exit = yield* run(GROUP_ID, { json: true });

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(BapiRequestError);
      expect((error as BapiRequestError).status).toBe(422);
      expect((error as BapiRequestError).context).toBe("Failed to read the log group");
    }),
  );

  it.effect("rejects a body without a data array", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup([body({ cursor: {} })]);

      const exit = yield* run(GROUP_ID, { json: true });

      expect(failureOf(exit)).toBeInstanceOf(BapiResponseError);
      expect(messageOf(exit)).toBe("The Logs API returned an unexpected response.");
    }),
  );

  it.effect("prints a { data, cursor } envelope with a null next on the last page", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup();

      yield* run(GROUP_ID, { json: true });

      expect(JSON.parse(captured.out)).toEqual({
        data: [makeLog("log_1")],
        cursor: { next: null },
      });
    }),
  );

  it.effect("prints the next cursor when the group has more logs", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup([
        page([makeLog("log_1")], { next_page_status: "true", starting_after: "cur_next" }),
      ]);

      yield* run(GROUP_ID, { json: true, limit: 1 });

      expect(JSON.parse(captured.out).cursor).toEqual({ next: "cur_next" });
    }),
  );

  it.effect("makes one request even when the group has more logs", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, requests } = setup([
        page([makeLog("log_1")], { next_page_status: "true", starting_after: "cur_next" }),
      ]);

      yield* run(GROUP_ID, { json: true, limit: 1 });

      expect(requests()).toHaveLength(1);
    }),
  );

  it.effect("outputs JSON in agent mode", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup();

      yield* run(GROUP_ID, {}, "agent");

      expect(JSON.parse(captured.out).data).toHaveLength(1);
    }),
  );

  it.effect("prints a header, the event table and the summary in human mode", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { run } = setup([
        page(
          [
            makeLog("log_1"),
            makeLog("log_2", {
              type: "sign_up.completed",
              subject: "user_123",
              event_time: STARTED_AT + 1_000,
            }),
          ],
          { next_page_status: "true", starting_after: "cur_next" },
        ),
      ]);

      yield* run(GROUP_ID);

      expect(captured.out).toBe("");
      const err = plain(captured.err);
      expect(err).toContain(`sign_up ${GROUP_ID}\n`);
      // More logs to page through, so the subject could be wrong and is left out.
      expect(err).not.toContain("Subject");
      expect(err).toMatch(/Started (\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}:\d{2}/);
      expect(err).toMatch(/TIME\s+TYPE\s+ACTOR\s+SUBJECT\s+LOCATION\s+LOG ID/);
      expect(err).toMatch(/sign_up\.created\s+-\s+ins_123\s+Lima, PE\s+log_1/);
      expect(err).toContain("sign_up.completed");
      expect(err).toContain("2 logs · more: re-run with `--cursor cur_next`");
      expect(ui.out).toContain("Reading log group");
    }),
  );

  it.effect.each([
    { label: "the page holds the whole group", options: {}, status: "false", shown: true },
    {
      label: "the page continues a --cursor",
      options: { cursor: "cur_1" },
      status: "false",
      shown: false,
    },
    {
      label: "an event filter narrowed the page",
      options: { type: "sign_up.completed" },
      status: "false",
      shown: false,
    },
    { label: "the group has more logs", options: {}, status: "true", shown: false },
  ])("shows the subject ($shown) when $label", ({ options, status, shown }) =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup([
        page([makeLog("log_1"), makeLog("log_2", { subject: "user_123" })], {
          next_page_status: status,
          starting_after: "cur_next",
        }),
      ]);

      yield* run(GROUP_ID, options);

      expect(captured.err.includes("Subject user_123")).toBe(shown);
    }),
  );

  it.effect("adds a PAYLOAD column with the requested fields when --fields is set", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup([
        page([makeLog("log_1", { payload: { sign_up_id: GROUP_ID } })], {
          next_page_status: "false",
        }),
      ]);

      yield* run(GROUP_ID, { type: "sign_up.created", fields: "sign_up_id" });

      const err = plain(captured.err);
      expect(err).toMatch(/LOCATION\s+PAYLOAD\s+LOG ID/);
      expect(err).toContain(`sign_up_id=${GROUP_ID}`);
    }),
  );

  it.effect("takes the group type from the ID prefix when no log is returned", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup([page([], { next_page_status: "false" })]);

      yield* run("sia_abc");

      const err = plain(captured.err);
      expect(err).toContain("sign_in sia_abc\n");
      expect(err).toContain("No logs found.");
      expect(err).toContain("0 logs");
      expect(err).not.toContain("more:");
    }),
  );
});
