import { describe, expect, it } from "@effect/vitest";
import { captureLog, captureLogOnly, captureUi, testMainLayer } from "../../test/lib/effect.ts";
import { Cause, Effect, Exit } from "effect";
import { HttpClientError } from "effect/http";
import { Bapi } from "../../lib/bapi.ts";
import { BapiRequestError, BapiResponseError, UsageError } from "../../lib/errors.ts";
import { failureOf, fakePlatform, reportedFailureOf } from "../../test/lib/platform.ts";
import {
  DEFAULT_FOLLOW_INTERVAL_MS,
  FollowWindow,
  isTransientError,
  LOOKBACK_MS,
  logsFollowProgram,
  MAX_DELAY_MS,
  MAX_RETRY_DELAY_MS,
  requestTimeoutError,
  RETRY_GIVE_UP_MS,
  retryDelayMs,
  type LogsFollowOptions,
} from "./follow.ts";
import { logsListProgram } from "./list.ts";
import {
  type Answer,
  apiError,
  followClock,
  HANG,
  LOGS_CWD,
  logsPlatform,
  page as logsPage,
  plain,
  runLogs,
  STOP,
} from "./test-helpers.ts";

const NOW = Date.UTC(2026, 10, 9, 15, 30, 0);
/** A minute before {@link NOW}: event times in the tests are offsets from it. */
const T = NOW - 60_000;

function makeLog(id: string, eventTime: number, overrides: Record<string, unknown> = {}) {
  return {
    object: "log",
    id,
    event_time: eventTime,
    type: "user.created",
    actor: "user_123",
    subject: "user_123",
    event_context: {
      device: { ip_address: "203.0.113.7", location: { city: "Lima", country_code: "PE" } },
    },
    ...overrides,
  };
}

/** A page; the last one unless `cursor` says otherwise. */
const page = (
  data: readonly unknown[],
  cursor: Record<string, unknown> = { next_page_status: "false" },
  headers: Record<string, string> = {},
) => logsPage(data, cursor, headers);

/** A page whose `Date` header says the API's clock reads `apiNow`. */
const pageAt = (apiNow: number, data: unknown[]) =>
  page(data, undefined, { date: new Date(apiNow).toUTCString() });

function printedIds(out: string): string[] {
  return out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { id: string }).id);
}

const isInterrupted = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);

const statusOf = (exit: Exit.Exit<unknown, unknown>) =>
  (failureOf(exit) as BapiRequestError | undefined)?.status;

/** A failure to connect, as the fake HTTP client reports a thrown error. */
const connectionFailure = () => new TypeError("fetch failed");

interface FollowRun {
  readonly answers?: Answer[];
  readonly fallback?: Answer;
  readonly mode?: "human" | "agent";
  /** Which sleeps count toward the Ctrl-C; the poll interval unless set. */
  readonly stopWhen?: (ms: number) => boolean;
}

/**
 * Runs `clerk logs --follow` with a clock every sleep moves forward at once,
 * pressing Ctrl-C (interrupting the program) during the `polls + 1`th
 * poll interval, or during a {@link STOP} answer.
 */
const runFollow = Effect.fn("runFollow")(function* (
  options: LogsFollowOptions,
  polls: number,
  run: FollowRun = {},
) {
  const interval = options.interval ?? DEFAULT_FOLLOW_INTERVAL_MS;
  const platform = logsPlatform({
    answers: run.answers,
    fallback: run.fallback ?? (() => page([])),
  });
  const clock = followClock(NOW, run.stopWhen ?? ((ms) => ms === interval), polls + 1);
  const exit = yield* runLogs(
    logsFollowProgram({ cwd: LOGS_CWD, ...options }),
    platform,
    run.mode ?? "human",
    { clock },
  );
  return {
    exit,
    sleeps: clock.sleeps,
    requests: platform.logsRequests,
    requestedUrl: platform.requestedUrl,
    platform,
  };
});

describe("logs --follow", () => {
  it.effect(
    "prints the backfill oldest first, then polls from the lookback before the newest event_time",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLogOnly;
        const { exit, requestedUrl } = yield* runFollow({ json: true }, 2, {
          answers: [
            page([makeLog("log_2", T + 2_000), makeLog("log_1", T + 1_000)]),
            page([makeLog("log_3", T + 3_000), makeLog("log_2", T + 2_000)]),
            page([makeLog("log_3", T + 3_000)]),
          ],
        });

        expect(isInterrupted(exit)).toBe(true);
        expect(printedIds(captured.out)).toEqual(["log_1", "log_2", "log_3"]);
        expect(requestedUrl(0).searchParams.has("event_time_after")).toBe(false);
        expect(requestedUrl(1).searchParams.get("event_time_after")).toBe(
          String(T + 2_000 - LOOKBACK_MS),
        );
        expect(requestedUrl(2).searchParams.get("event_time_after")).toBe(
          String(T + 3_000 - LOOKBACK_MS),
        );
        expect(requestedUrl(1).searchParams.get("limit")).toBe("500");
        expect(requestedUrl(1).searchParams.get("view")).toBe("flat");
      }),
  );

  it.effect("requests at the pinned API version with the resolved key", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { requests } = yield* runFollow({ json: true }, 1);

      for (const request of requests()) {
        expect(request.headers["clerk-api-version"]).toBe("2026-08-20");
        expect(request.headers.authorization).toBe("Bearer sk_test_123");
      }
    }),
  );

  it.effect("waits the interval between polls, 2s by default", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { sleeps } = yield* runFollow({ json: true }, 2);
      expect(sleeps).toEqual([2_000, 2_000, 2_000]);
    }),
  );

  it.effect("honors --interval", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { sleeps } = yield* runFollow({ json: true, interval: 5_000 }, 1);
      expect(sleeps).toEqual([5_000, 5_000]);
    }),
  );

  it.effect("bounds only the backfill with --limit", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { requestedUrl } = yield* runFollow({ json: true, limit: 7 }, 1, {
        answers: [page([makeLog("log_1", T + 1_000)])],
      });

      expect(requestedUrl(0).searchParams.get("limit")).toBe("7");
      expect(requestedUrl(1).searchParams.get("limit")).toBe("500");
    }),
  );

  it.effect("dedupes the logs a poll returns again by ID", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { requestedUrl } = yield* runFollow({ json: true }, 2, {
        answers: [
          page([makeLog("log_b", T + 5_000), makeLog("log_a", T + 5_000)]),
          // Same millisecond: log_a and log_b again, log_c new.
          page([
            makeLog("log_c", T + 5_000),
            makeLog("log_b", T + 5_000),
            makeLog("log_a", T + 5_000),
          ]),
          page([makeLog("log_d", T + 6_000), makeLog("log_c", T + 5_000)]),
        ],
      });

      expect(printedIds(captured.out)).toEqual(["log_a", "log_b", "log_c", "log_d"]);
      expect(requestedUrl(2).searchParams.get("event_time_after")).toBe(
        String(T + 5_000 - LOOKBACK_MS),
      );
    }),
  );

  it.effect("prints every log of a poll in chronological order", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      yield* runFollow({ json: true }, 1, {
        answers: [
          page([makeLog("log_1", T + 1_000)]),
          page([
            makeLog("log_4", T + 4_000),
            makeLog("log_3", T + 3_000),
            makeLog("log_2", T + 2_000),
          ]),
        ],
      });

      expect(printedIds(captured.out)).toEqual(["log_1", "log_2", "log_3", "log_4"]);
    }),
  );

  it.effect("keeps paging a poll while next_page_status is unknown", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { requests, requestedUrl } = yield* runFollow({ json: true }, 1, {
        answers: [
          page([makeLog("log_1", T + 1_000)]),
          page([], { next_page_status: "unknown", starting_after: "cur_1" }),
          page([makeLog("log_3", T + 3_000)], {
            next_page_status: "unknown",
            starting_after: "cur_2",
          }),
          page([makeLog("log_2", T + 2_000)], { next_page_status: "false" }),
        ],
      });

      expect(requests()).toHaveLength(4);
      expect(requestedUrl(2).searchParams.get("starting_after")).toBe("cur_1");
      expect(requestedUrl(3).searchParams.get("starting_after")).toBe("cur_2");
      expect(requestedUrl(3).searchParams.get("event_time_after")).toBe(
        String(T + 1_000 - LOOKBACK_MS),
      );
      expect(printedIds(captured.out)).toEqual(["log_1", "log_2", "log_3"]);
    }),
  );

  it.effect("follows from the end of the searched window when the backfill is empty", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { requestedUrl } = yield* runFollow({ json: true }, 1, {
        answers: [
          page([], { next_page_status: "false", searched_to: T + 9_000 }),
          page([makeLog("log_1", T + 9_000)]),
        ],
      });

      expect(requestedUrl(1).searchParams.get("event_time_after")).toBe(
        String(T + 9_000 - LOOKBACK_MS),
      );
      expect(printedIds(captured.out)).toEqual(["log_1"]);
    }),
  );

  it.effect(
    "anchors an empty backfill at the API's Date, not at searched_to, which runs 5 minutes ahead",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLogOnly;
        // A first page searches up to 5 minutes past the API's clock.
        const serverNow = NOW - 30_000;
        const { requestedUrl } = yield* runFollow({ json: true }, 1, {
          answers: [
            page(
              [],
              { next_page_status: "false", searched_to: serverNow + 5 * 60_000 },
              {
                date: new Date(serverNow).toUTCString(),
              },
            ),
            page([makeLog("log_1", serverNow + 1_000)]),
          ],
        });

        expect(requestedUrl(1).searchParams.get("event_time_after")).toBe(
          String(serverNow - LOOKBACK_MS),
        );
        expect(printedIds(captured.out)).toEqual(["log_1"]);
      }),
  );

  it.effect("anchors an empty backfill at the local clock when the response has no Date", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { requestedUrl } = yield* runFollow({ json: true }, 1, {
        answers: [page([], { next_page_status: "false", searched_to: NOW + 5 * 60_000 }), page([])],
      });

      expect(requestedUrl(1).searchParams.get("event_time_after")).toBe(String(NOW - LOOKBACK_MS));
    }),
  );

  it.effect(
    "sends the time range and filters on the backfill and the event filters on every poll",
    () =>
      Effect.gen(function* () {
        yield* captureLogOnly;
        const { requestedUrl } = yield* runFollow(
          { json: true, since: 3_600_000, type: "user.created", user: "user_123" },
          1,
          { answers: [page([makeLog("log_1", NOW - 1_000)])] },
        );

        expect(requestedUrl(0).searchParams.get("event_time_after")).toBe(String(NOW - 3_600_000));
        const poll = requestedUrl(1).searchParams;
        expect(poll.get("event_time_after")).toBe(String(NOW - 1_000 - LOOKBACK_MS));
        expect(poll.get("type")).toBe("user.created");
        expect(poll.get("user_id")).toBe("user_123");
      }),
  );

  it.effect("prints a log that arrives late, inside the lookback window, once", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { requestedUrl } = yield* runFollow({ json: true }, 2, {
        answers: [
          page([makeLog("log_new", T + 20_000)]),
          // log_late happened 6s before log_new but only reached the API now.
          page([makeLog("log_new", T + 20_000), makeLog("log_late", T + 14_000)]),
          page([makeLog("log_new", T + 20_000), makeLog("log_late", T + 14_000)]),
        ],
      });

      // Out of chronological order: it is printed when it arrives.
      expect(printedIds(captured.out)).toEqual(["log_new", "log_late"]);
      expect(requestedUrl(1).searchParams.get("event_time_after")).toBe(String(T + 10_000));
    }),
  );

  it.effect("doesn't refetch or reprint a log older than the lookback window", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { requestedUrl } = yield* runFollow({ json: true }, 1, {
        answers: [
          page([makeLog("log_2", T + 30_000), makeLog("log_1", T + 1_000)]),
          // An API that ignores the bound: log_1 is outside the window, so it stays printed.
          page([makeLog("log_1", T + 1_000)]),
        ],
      });

      expect(requestedUrl(1).searchParams.get("event_time_after")).toBe(String(T + 20_000));
      expect(printedIds(captured.out)).toEqual(["log_1", "log_2"]);
    }),
  );

  it.effect("looks back no more than 5 minutes before the API's Date after a quiet stretch", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const lastLog = NOW - 60 * 60_000;
      const { requestedUrl } = yield* runFollow({ json: true, since: 2 * 60 * 60_000 }, 2, {
        answers: [
          pageAt(NOW, [makeLog("log_old", lastLog)]),
          pageAt(NOW + 2_000, []),
          pageAt(NOW + 4_000, []),
        ],
      });

      // Not lastLog - 10s: that would rescan the whole hour on every poll.
      expect(requestedUrl(1).searchParams.get("event_time_after")).toBe(String(NOW - MAX_DELAY_MS));
      expect(requestedUrl(2).searchParams.get("event_time_after")).toBe(
        String(NOW + 2_000 - MAX_DELAY_MS),
      );
      expect(printedIds(captured.out)).toEqual(["log_old"]);
    }),
  );

  it.effect(
    "keeps the 5-minute floor moving with the local clock when responses have no Date",
    () =>
      Effect.gen(function* () {
        yield* captureLogOnly;
        const interval = 60_000;
        // Ctrl-C during the 11th sleep.
        const { requests, requestedUrl } = yield* runFollow({ json: true, interval }, 10, {
          answers: [page([makeLog("log_1", NOW - 1_000)])],
          stopWhen: () => true,
        });

        // Each poll's floor is the previous request's local send time minus 5
        // minutes, so the window never grows past 5 minutes plus one interval.
        const afters = requests()
          .slice(1)
          .map((request) => Number(new URL(request.url).searchParams.get("event_time_after")));
        expect(afters).toHaveLength(10);
        expect(
          afters.every(
            (after, index) => NOW + (index + 1) * interval - after <= MAX_DELAY_MS + interval,
          ),
        ).toBe(true);
        expect(Number(requestedUrl(10).searchParams.get("event_time_after"))).toBe(
          NOW + 9 * interval - MAX_DELAY_MS,
        );
      }),
  );

  it.effect("still prints a log that arrives late after a quiet stretch, once", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { requestedUrl } = yield* runFollow({ json: true, since: 2 * 60 * 60_000 }, 2, {
        answers: [
          pageAt(NOW, [makeLog("log_old", NOW - 60 * 60_000)]),
          // log_late happened 2 minutes ago but only reached the API now.
          pageAt(NOW, [makeLog("log_late", NOW - 2 * 60_000)]),
          pageAt(NOW, [makeLog("log_late", NOW - 2 * 60_000)]),
        ],
      });

      expect(printedIds(captured.out)).toEqual(["log_old", "log_late"]);
      expect(requestedUrl(2).searchParams.get("event_time_after")).toBe(
        String(NOW - 2 * 60_000 - LOOKBACK_MS),
      );
    }),
  );

  it.effect("looks back from the newest log while it is within 5 minutes of the API's Date", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { requestedUrl } = yield* runFollow({ json: true }, 1, {
        answers: [pageAt(NOW, [makeLog("log_1", NOW - 4 * 60_000)]), pageAt(NOW, [])],
      });

      expect(requestedUrl(1).searchParams.get("event_time_after")).toBe(
        String(NOW - 4 * 60_000 - LOOKBACK_MS),
      );
    }),
  );

  it.effect("doesn't look back past the oldest log of a backfill --limit cut short", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { requestedUrl } = yield* runFollow({ json: true, limit: 2 }, 1, {
        answers: [
          page([makeLog("log_3", T + 5_000), makeLog("log_2", T + 4_000)], {
            next_page_status: "unknown",
            starting_after: "cur_1",
          }),
          page([makeLog("log_1", T + 1_000)]),
        ],
      });

      expect(requestedUrl(1).searchParams.get("event_time_after")).toBe(String(T + 4_001));
      expect(printedIds(captured.out)).toEqual(["log_2", "log_3"]);
    }),
  );

  it.effect("doesn't look back past --since", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { requestedUrl } = yield* runFollow({ json: true, since: 5_000 }, 1, {
        answers: [page([makeLog("log_1", NOW - 1_000)])],
      });

      expect(requestedUrl(1).searchParams.get("event_time_after")).toBe(String(NOW - 5_000));
    }),
  );

  it.effect("finishes a poll that hit the request cap before moving on", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      let calls = 0;
      const { sleeps, requestedUrl } = yield* runFollow({ json: true }, 2, {
        fallback: () => {
          calls++;
          if (calls === 1) return page([makeLog("log_0", T)]);
          // The first poll: MAX_REQUESTS pages, each with more to come.
          if (calls <= 51) {
            return page([makeLog(`log_${calls}`, T + 60_000 - calls)], {
              next_page_status: "unknown",
              starting_after: `cur_${calls}`,
            });
          }
          if (calls === 52) return page([makeLog("log_older", T + 1_000)]);
          return page([]);
        },
      });

      const firstPoll = requestedUrl(1).searchParams.get("event_time_after");
      const resumed = requestedUrl(51).searchParams;
      expect(resumed.get("starting_after")).toBe("cur_51");
      expect(resumed.get("event_time_after")).toBe(firstPoll);
      // The resumed request goes out without waiting the interval.
      expect(sleeps).toEqual([2_000, 2_000, 2_000]);
      const ids = printedIds(captured.out);
      expect(ids).toContain("log_older");
      expect(ids.indexOf("log_older")).toBeGreaterThan(ids.indexOf("log_51"));
      expect(captured.err).toContain("A poll reached 50 requests");
    }),
  );

  it.effect("prints the pages a poll fetched before Ctrl-C interrupted it", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { exit } = yield* runFollow({ json: true }, 5, {
        answers: [
          page([makeLog("log_1", T + 1_000)]),
          page([makeLog("log_2", T + 2_000)], { next_page_status: "unknown", starting_after: "c" }),
          STOP,
        ],
      });

      expect(isInterrupted(exit)).toBe(true);
      expect(printedIds(captured.out)).toEqual(["log_1", "log_2"]);
    }),
  );

  it.effect("prints the backfill pages fetched before Ctrl-C interrupted it", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { exit } = yield* runFollow({ json: true, limit: 5 }, 5, {
        answers: [
          page([makeLog("log_2", T + 2_000), makeLog("log_1", T + 1_000)], {
            next_page_status: "unknown",
            starting_after: "c",
          }),
          STOP,
        ],
      });

      expect(isInterrupted(exit)).toBe(true);
      expect(printedIds(captured.out)).toEqual(["log_1", "log_2"]);
    }),
  );

  it.effect(
    "prints the pages a poll fetched before a later page failed, then exits with the error",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLogOnly;
        const { exit } = yield* runFollow({ json: true }, 1, {
          answers: [
            page([makeLog("log_1", T + 1_000)]),
            page([makeLog("log_2", T + 2_000)], {
              next_page_status: "unknown",
              starting_after: "c",
            }),
            apiError(403),
          ],
        });

        expect(statusOf(exit)).toBe(403);
        expect(printedIds(captured.out)).toEqual(["log_1", "log_2"]);
      }),
  );

  it.effect(
    "prints the pages a poll fetched before it repeated its cursor, then exits with the error",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLogOnly;
        const { exit } = yield* runFollow({ json: true }, 1, {
          answers: [
            page([makeLog("log_1", T + 1_000)]),
            page([makeLog("log_2", T + 2_000)], {
              next_page_status: "unknown",
              starting_after: "c",
            }),
            page([makeLog("log_3", T + 3_000)], {
              next_page_status: "unknown",
              starting_after: "c",
            }),
          ],
        });

        expect(reportedFailureOf(exit).message).toContain("same cursor twice");
        expect(printedIds(captured.out)).toEqual(["log_1", "log_2", "log_3"]);
      }),
  );

  it.effect("gives up with the last error after 5 minutes of transient failures", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { exit, requests } = yield* runFollow({ json: true, interval: 5_000 }, 5, {
        answers: [page([])],
        fallback: () => apiError(503),
      });

      expect(statusOf(exit)).toBe(503);
      expect(captured.err).toContain("Fetching logs has failed for 5 minutes. Giving up.");
      // Backoff 1+2+4+8+16 = 31s, then 30s waits: the first failure at or past
      // 5 minutes is the 15th.
      expect(requests().length - 1).toBe(15);
      expect(RETRY_GIVE_UP_MS).toBe(300_000);
    }),
  );

  it.effect("gives up on requests that keep timing out with main's timeout failure", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { exit } = yield* runFollow({ interval: 5_000 }, 5, {
        answers: [page([])],
        fallback: HANG,
      });

      // What a raw `TimeoutError` reports, not BapiTimeoutError's "Could not
      // reach <url> within 30s.": exit 1, and `unexpected_error` for agents.
      expect(reportedFailureOf(exit)).toEqual({
        kind: "unexpected",
        message: "The operation timed out.",
      });
      expect(captured.err).toContain(
        "Fetching logs failed (The operation timed out.). Retrying in 1s (attempt 1).",
      );
      expect(captured.err).toContain("Fetching logs has failed for 5 minutes. Giving up.");
      expect(captured.err).not.toContain("Could not reach");
      expect(ui.out).toContain("Failed");
    }),
  );

  it.effect("restarts the 5 minutes after a successful request", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const failures = (count: number) => Array.from({ length: count }, () => apiError(503));
      // 13 failures wait 1+2+4+8+16+30*8 = 271s, short of the limit; then a success.
      const { exit } = yield* runFollow({ json: true, interval: 5_000 }, 2, {
        answers: [
          page([]),
          ...failures(13),
          page([]),
          ...failures(13),
          page([makeLog("log_1", NOW)]),
        ],
      });

      expect(isInterrupted(exit)).toBe(true);
      expect(captured.err).not.toContain("Giving up");
      expect(printedIds(captured.out)).toEqual(["log_1"]);
    }),
  );

  it.effect("prints NDJSON: one log object per line", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const entry = makeLog("log_1", T + 1_000);
      yield* runFollow({ json: true }, 0, { answers: [page([entry, makeLog("log_0", T + 500)])] });

      const lines = captured.out.trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[1]!)).toEqual(entry);
      expect(captured.err).not.toContain("LOG ID");
    }),
  );

  it.effect("prints NDJSON in agent mode without --json", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      yield* runFollow({}, 0, { answers: [page([makeLog("log_1", T + 1_000)])], mode: "agent" });

      expect(printedIds(captured.out)).toEqual(["log_1"]);
    }),
  );

  it.effect("prints fixed-width lines under a header to stderr in human mode", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      yield* runFollow({}, 0, {
        answers: [
          page([
            makeLog("log_2", NOW, { actor: "", type: "session.created" }),
            makeLog("log_1", NOW),
          ]),
        ],
      });

      expect(captured.out).toBe("");
      const lines = plain(captured.err).split("\n");
      const header = lines.find((line) => line.includes("LOG ID"))!;
      expect(header).toMatch(/TIME\s+TYPE\s+ACTOR\s+SUBJECT\s+LOCATION\s+LOG ID/);
      const first = lines.findIndex((line) => line.includes("log_1"));
      const second = lines.findIndex((line) => line.includes("log_2"));
      expect(first).toBeLessThan(second);
      // Fixed widths: the LOG ID column starts at the same offset on every line.
      expect(lines[first]!.indexOf("log_1")).toBe(header.indexOf("LOG ID"));
      expect(lines[second]!.indexOf("log_2")).toBe(header.indexOf("LOG ID"));
      expect(lines[second]).toContain("session.created");
      expect(captured.err).toContain("Press Ctrl-C to stop");
    }),
  );

  it.effect("closes the frame as stopped on Ctrl-C, and as failed on an error", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      yield* captureLog;
      yield* runFollow({}, 0);
      expect(ui.out).toContain("Following logs");
      expect(ui.out).toContain("Stopped following");

      yield* runFollow({}, 0, { answers: [apiError(401)] });
      expect(ui.out).toContain("Failed");
    }),
  );

  it.effect("puts the PAYLOAD column last with --fields", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      yield* runFollow({ type: "user.created", fields: "user_id" }, 0, {
        answers: [page([makeLog("log_1", NOW, { payload: { user_id: "user_123" } })])],
      });

      const err = plain(captured.err);
      expect(err).toMatch(/LOCATION\s+LOG ID\s+PAYLOAD/);
      expect(err).toMatch(/log_1\s+user_id=user_123/);
    }),
  );

  it.effect("retries a transient failure with backoff and a warning, then keeps following", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      // An interval the backoff can't be mistaken for.
      const { sleeps } = yield* runFollow({ json: true, interval: 5_000 }, 1, {
        answers: [
          page([makeLog("log_1", T + 1_000)]),
          apiError(503),
          connectionFailure(),
          HANG,
          page([makeLog("log_2", T + 2_000)]),
        ],
      });

      // The 30s is the hung request's timeout.
      expect(sleeps).toEqual([5_000, 1_000, 2_000, 30_000, 4_000, 5_000]);
      expect(printedIds(captured.out)).toEqual(["log_1", "log_2"]);
      expect(captured.err).toContain("Fetching logs failed (503: status 503). Retrying in 1s");
      expect(captured.err).toMatch(/Fetching logs failed \(.*fetch failed.*\)\. Retrying in 2s/);
      expect(captured.err).toContain(
        "Fetching logs failed (The operation timed out.). Retrying in 4s",
      );
    }),
  );

  it.effect("retries a failed backfill request too", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      yield* runFollow({ json: true }, 0, {
        answers: [apiError(500), page([makeLog("log_1", T + 1_000)])],
      });

      expect(printedIds(captured.out)).toEqual(["log_1"]);
      expect(captured.err).toContain("Retrying in 1s");
    }),
  );

  it.effect("waits out a 429's Retry-After", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { sleeps } = yield* runFollow({ json: true }, 1, {
        answers: [page([]), apiError(429, { "retry-after": "7" }), page([])],
      });

      expect(sleeps).toContain(7_000);
      expect(captured.err).toContain("Retrying in 7s");
    }),
  );

  it.effect.each([401, 403, 400, 404])("exits with the API error on a %d", (status) =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { exit, requests } = yield* runFollow({ json: true }, 5, {
        answers: [page([makeLog("log_1", T + 1_000)]), apiError(status)],
      });

      expect(statusOf(exit)).toBe(status);
      expect((failureOf(exit) as BapiRequestError).context).toBe("Failed to follow logs");
      expect(requests()).toHaveLength(2);
      expect(captured.err).not.toContain("Retrying");
    }),
  );

  it.effect("exits with the API error when the backfill is unauthorized", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { exit } = yield* runFollow({ json: true }, 5, { answers: [apiError(401)] });

      expect(statusOf(exit)).toBe(401);
      expect((failureOf(exit) as BapiRequestError).context).toBe("Failed to list logs");
      expect(captured.out).toBe("");
    }),
  );

  it.effect("stops when Ctrl-C lands during the interval", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { exit, requests } = yield* runFollow({ json: true }, 0, {
        answers: [page([makeLog("log_1", T + 1_000)])],
      });

      expect(isInterrupted(exit)).toBe(true);
      expect(requests()).toHaveLength(1);
    }),
  );

  it.effect("stops when Ctrl-C lands during an in-flight poll", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { exit } = yield* runFollow({ json: true }, 5, {
        answers: [page([makeLog("log_1", T + 1_000)]), STOP],
      });

      expect(isInterrupted(exit)).toBe(true);
      expect(printedIds(captured.out)).toEqual(["log_1"]);
      expect(captured.err).not.toContain("Retrying");
    }),
  );

  it.effect("abandons the request in flight on Ctrl-C instead of waiting out its timeout", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { exit, requests, sleeps } = yield* runFollow({ json: true }, 5, {
        answers: [page([]), STOP],
      });

      expect(isInterrupted(exit)).toBe(true);
      expect(requests()).toHaveLength(2);
      expect(sleeps).toEqual([2_000]);
    }),
  );

  it.effect("leaves Ctrl-C to the CLI's handler, installing none of its own", () =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const before = process.listeners("SIGINT");

      const { exit } = yield* runFollow({ json: true }, 1, {
        answers: [page([makeLog("log_1", T + 1_000)])],
      });

      expect(isInterrupted(exit)).toBe(true);
      expect(process.listeners("SIGINT")).toEqual(before);
      expect(printedIds(captured.out)).toEqual(["log_1"]);
    }),
  );

  it.effect.each([
    { label: "a null item", data: [null] },
    { label: "a string item", data: ["log_1"] },
    { label: "an array item", data: [[]] },
  ])("stops with a clean error when a poll's data holds $label", ({ data }) =>
    Effect.gen(function* () {
      const captured = yield* captureLogOnly;
      const { exit, requests } = yield* runFollow({ json: true }, 5, {
        answers: [page([makeLog("log_1", T + 1_000)]), page(data)],
      });

      expect(failureOf(exit)).toBeInstanceOf(BapiResponseError);
      expect(reportedFailureOf(exit).message).toBe("The Logs API returned an unexpected response.");
      expect(requests()).toHaveLength(2);
      expect(printedIds(captured.out)).toEqual(["log_1"]);
    }),
  );

  it.effect("stops with an error when a poll repeats its cursor", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const { exit } = yield* runFollow({ json: true }, 5, {
        answers: [
          page([]),
          page([], { next_page_status: "unknown", starting_after: "cur_1" }),
          page([], { next_page_status: "unknown", starting_after: "cur_1" }),
        ],
      });

      expect(reportedFailureOf(exit).message).toContain("same cursor twice");
    }),
  );

  const invalid: Array<{ label: string; options: LogsFollowOptions; message: string }> = [
    { label: "--to", options: { to: 1_000 }, message: "--follow can't be combined with --to" },
    {
      label: "--cursor",
      options: { cursor: "cur_1" },
      message: "--follow can't be combined with --cursor.",
    },
    {
      label: "--grouped",
      options: { grouped: true },
      message: "--follow can't be combined with --grouped.",
    },
    {
      label: "--group-type without --grouped",
      options: { groupType: ["sign_in"] },
      message: "--group-type requires --grouped.",
    },
    {
      label: "an interval under 1s",
      options: { interval: 500 },
      message: "--interval must be at least 1s.",
    },
    {
      label: "--since with --from",
      options: { since: 1_000, from: 1_000 },
      message: "Pass either --since or --from, not both.",
    },
    {
      label: "an invalid filter",
      options: { user: "user_1", actor: "user_2" },
      message: "--user can't be combined with --actor.",
    },
  ];

  it.effect.each(invalid)(
    "rejects $label before resolving a key or calling the API",
    ({ options, message }) =>
      Effect.gen(function* () {
        yield* captureLogOnly;
        const { exit, platform } = yield* runFollow({ json: true, ...options }, 0);

        expect(failureOf(exit)).toBeInstanceOf(UsageError);
        expect(reportedFailureOf(exit).message).toContain(message);
        expect(platform.requests).toHaveLength(0);
      }),
  );

  it.effect("rejects --interval without --follow", () =>
    Effect.gen(function* () {
      yield* captureLogOnly;
      const platform = logsPlatform();

      const exit = yield* runLogs(
        logsListProgram({ cwd: LOGS_CWD, json: true, interval: 2_000 }),
        platform,
      );

      expect(reportedFailureOf(exit).message).toBe("--interval requires --follow.");
      expect(platform.requests).toHaveLength(0);
    }),
  );
});

describe("FollowWindow", () => {
  it("looks back from the newest log printed, or from the anchor before any", () => {
    const window = new FollowWindow(T);
    expect(window.after).toBe(T - LOOKBACK_MS);

    window.mark(makeLog("log_2", T + 20_000) as never);
    window.mark(makeLog("log_1", T + 5_000) as never);

    expect(window.after).toBe(T + 20_000 - LOOKBACK_MS);
  });

  it("never looks back past its floor", () => {
    const window = new FollowWindow(T, T - 3_000);
    expect(window.after).toBe(T - 3_000);
  });

  it("forgets the IDs older than the window, so memory stays bounded", () => {
    const window = new FollowWindow(T);
    // One log a second for ten minutes: only the last window's worth is kept.
    for (let second = 0; second < 600; second++) {
      window.mark(makeLog(`log_${second}`, T + second * 1_000) as never);
      window.evict();
    }

    expect(window.size).toBe(LOOKBACK_MS / 1_000 + 1);
    expect(window.isNew(makeLog("log_599", T + 599_000) as never)).toBe(false);
    expect(window.isNew(makeLog("log_590", T + 590_000) as never)).toBe(false);
    expect(window.isNew(makeLog("log_new", T + 595_000) as never)).toBe(true);
  });

  it("treats a log older than the window as printed, even once its ID is gone", () => {
    const window = new FollowWindow(T);
    window.mark(makeLog("log_1", T) as never);
    window.mark(makeLog("log_2", T + 60_000) as never);
    window.evict();

    expect(window.size).toBe(1);
    expect(window.isNew(makeLog("log_1", T) as never)).toBe(false);
  });

  it("looks back no more than 5 minutes before the API's clock, and forgets older IDs", () => {
    const window = new FollowWindow(T);
    window.mark(makeLog("log_1", T) as never);
    window.observe(T + 10 * 60_000);
    window.evict();

    expect(window.after).toBe(T + 10 * 60_000 - MAX_DELAY_MS);
    expect(window.size).toBe(0);
    expect(window.isNew(makeLog("log_1", T) as never)).toBe(false);
  });

  it("keeps the --limit or --since floor above the 5-minute bound", () => {
    const window = new FollowWindow(T, T + 9 * 60_000);
    window.observe(T + 10 * 60_000);
    expect(window.after).toBe(T + 9 * 60_000);
  });

  it("keeps the IDs a poll still being finished can return", () => {
    const window = new FollowWindow(T);
    window.mark(makeLog("log_1", T) as never);
    window.mark(makeLog("log_2", T + 60_000) as never);
    window.evict(T);

    expect(window.size).toBe(2);
    expect(window.isNew(makeLog("log_1", T) as never, T)).toBe(false);
    expect(window.isNew(makeLog("log_0", T) as never, T)).toBe(true);
  });
});

describe("retry policy", () => {
  const apiFailure = (status: number, headers: Record<string, string> = {}) =>
    new BapiRequestError({
      status,
      body: JSON.stringify({ errors: [{ message: `status ${status}`, code: "error" }] }),
      url: "https://api.clerk.test/v1/logs",
      headers,
    });

  /** A request the fake HTTP client fails as a refused connection would. */
  const connectionError = Effect.flip(Bapi.use((bapi) => bapi.get("/logs", "sk_test_123"))).pipe(
    Effect.provide(
      testMainLayer(
        fakePlatform({
          respond: () => {
            throw new TypeError("fetch failed");
          },
        }).layer,
      ),
    ),
  );

  it.effect("reads a failed connection as an HttpClientError", () =>
    Effect.gen(function* () {
      expect(HttpClientError.isHttpClientError(yield* connectionError)).toBe(true);
    }),
  );

  it.effect("treats a failed connection as transient", () =>
    Effect.gen(function* () {
      expect(isTransientError(yield* connectionError)).toBe(true);
    }),
  );

  it.each([
    { label: "a 500", error: apiFailure(500), transient: true },
    { label: "a 503", error: apiFailure(503), transient: true },
    { label: "a 429", error: apiFailure(429), transient: true },
    { label: "a 401", error: apiFailure(401), transient: false },
    { label: "a 403", error: apiFailure(403), transient: false },
    { label: "a 422", error: apiFailure(422), transient: false },
    {
      label: "an unexpected response",
      error: new BapiResponseError({ message: "The Logs API returned an unexpected response." }),
      transient: false,
    },
    { label: "an abort", error: new DOMException("aborted", "AbortError"), transient: false },
    {
      label: "a request timeout",
      error: requestTimeoutError("https://api.clerk.test/v1/logs"),
      transient: true,
    },
  ])("treats $label as transient: $transient", ({ error, transient }) => {
    expect(isTransientError(error)).toBe(transient);
  });

  it.each([
    [1, 1_000],
    [2, 2_000],
    [3, 4_000],
    [5, 16_000],
    [6, MAX_RETRY_DELAY_MS],
    [20, MAX_RETRY_DELAY_MS],
  ])("backs off attempt %d by %dms", (attempt, expected) => {
    expect(retryDelayMs(apiFailure(503), attempt)).toBe(expected);
  });

  it("caps a 429's Retry-After at the maximum backoff", () => {
    expect(retryDelayMs(apiFailure(429, { "retry-after": "600" }), 1)).toBe(MAX_RETRY_DELAY_MS);
  });
});
