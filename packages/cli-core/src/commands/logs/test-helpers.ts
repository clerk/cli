/**
 * A fake Backend API for the `clerk logs` command tests, over
 * {@link usersPlatform}: each `/v1/logs` request takes the next scripted
 * answer, and the run is driven to its end, or to the Ctrl-C a script asks for.
 */

import { Clock, Duration, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { MainServices } from "../../lib/runtime.ts";
import { testMainLayer } from "../../test/lib/effect.ts";
import { jsonResponse, type RecordedRequest, reportedFailureOf } from "../../test/lib/platform.ts";
import { usersPlatform, type UsersPlatformOptions } from "../../test/lib/users.ts";

export { USERS_CWD as LOGS_CWD } from "../../test/lib/users.ts";

export const ANSI_ESCAPE_PATTERN = new RegExp(String.raw`\x1b\[[0-9;]*m`, "g");

/** `text` without its colors. */
export const plain = (text: string) => text.replace(ANSI_ESCAPE_PATTERN, "");

/** The message of the failure a command exited with, as the CLI reports it. */
export const messageOf = (exit: Exit.Exit<unknown, unknown>) => reportedFailureOf(exit).message;

/** The lines of `text` without their colors and the frame's gutter. */
export const framedLines = (text: string) =>
  plain(text)
    .split("\n")
    .map((line) => line.replace(/^│ {0,2}/, ""));

/** Ctrl-C lands while this request is in flight: it never answers. */
export const STOP = Symbol("stop");
/** The request never answers, so it times out. */
export const HANG = Symbol("hang");

/**
 * One scripted answer: a response, an error the request fails with as a
 * failed connection would, {@link STOP}, {@link HANG}, or a function giving one.
 */
export type Answer =
  | Response
  | Error
  | typeof STOP
  | typeof HANG
  | (() => Response | Error | typeof STOP | typeof HANG);

/** A `GET /v1/logs` page, with `headers` such as `date`. */
export function page(
  data: readonly unknown[],
  cursor: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify({ data, cursor }), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** A body that may not be JSON: text as is, anything else as JSON. */
export const body = (value: unknown) => jsonResponse(value);

/** A Backend API error response with `status`. */
export function apiError(status: number, headers: Record<string, string> = {}, message?: string) {
  return new Response(
    JSON.stringify({ errors: [{ message: message ?? `status ${status}`, code: "error" }] }),
    { status, headers: { "content-type": "application/json", ...headers } },
  );
}

const isLogsRequest = (request: RecordedRequest) =>
  new URL(request.url).pathname.startsWith("/v1/logs");

export interface LogsPlatformOptions extends UsersPlatformOptions {
  /** Answers to the `/v1/logs` requests, in order; `fallback` once they run out. */
  readonly answers?: ReadonlyArray<Answer>;
  /** The answer once `answers` run out; an empty last page unless set. */
  readonly fallback?: Answer;
}

/**
 * A fake platform for the logs commands. `CLERK_SECRET_KEY` is `sk_test_123`
 * unless `env` says otherwise.
 */
export function logsPlatform(options: LogsPlatformOptions = {}) {
  const answers = [...(options.answers ?? [])];
  const state = { stop: false, hung: [] as Array<() => void> };
  const platform = usersPlatform({
    ...options,
    env: { CLERK_SECRET_KEY: "sk_test_123", ...options.env },
    respond: async (request) => {
      if (!isLogsRequest(request)) return options.respond?.(request);
      let answer = answers.length > 0 ? answers.shift()! : options.fallback;
      if (typeof answer === "function") answer = answer();
      if (answer === undefined) return page([], { next_page_status: "false" });
      if (answer === STOP) {
        state.stop = true;
        return new Promise<Response>(() => {});
      }
      if (answer === HANG) return new Promise<Response>(() => {});
      if (answer instanceof Error) throw answer;
      return answer.clone();
    },
  });
  const requests = () => platform.requests.filter(isLogsRequest);
  return {
    ...platform,
    state,
    /** The `/v1/logs` requests made, in order. */
    logsRequests: requests,
    /** The URL of the `call`th `/v1/logs` request. */
    requestedUrl: (call = 0) => new URL(requests()[call]!.url),
  };
}

export type LogsPlatform = ReturnType<typeof logsPlatform>;

/** Real time for the fake HTTP client's promises to settle. */
const settle = Effect.promise(async () => new Promise((resolve) => setTimeout(resolve, 1)));

/**
 * Run a logs program in `mode` with the clock at `now`, to its end or until a
 * {@link STOP} answer or `clock` asks for Ctrl-C, which interrupts it.
 */
export const runLogs = Effect.fn("runLogs")(function* <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  platform: LogsPlatform,
  mode: "human" | "agent" = "human",
  { now = 0, clock }: { now?: number; clock?: FollowClock } = {},
) {
  const timed = clock
    ? Effect.provideService(program, Clock.Clock, clock.clock)
    : Effect.andThen(TestClock.setTime(now), program);
  return yield* Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(timed);
    while (fiber.pollUnsafe() === undefined) {
      if (platform.state.stop || clock?.stopped) {
        yield* Fiber.interrupt(fiber);
        break;
      }
      yield* settle;
    }
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(testMainLayer(platform.layer, mode)));
});

/** How long one follow request may take; a sleep this long is its timeout. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * A clock for `clerk logs --follow`: it starts at `start` and every sleep
 * moves it forward by its duration, at once. Ctrl-C lands during the
 * `stopAt`th sleep `stopWhen` matches. A request timeout fires only when its
 * request hangs, a few real milliseconds in, and never counts toward `stopAt`.
 */
export function followClock(start: number, stopWhen: (ms: number) => boolean, stopAt: number) {
  let now = start;
  let matched = 0;
  const state = {
    /** Every sleep that finished, in milliseconds, and the one Ctrl-C landed in. */
    sleeps: [] as number[],
    stopped: false,
    get now() {
      return now;
    },
  };
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    sleep: (duration) =>
      Effect.callback<void>((resume) => {
        const ms = Duration.toMillis(duration);
        if (ms !== REQUEST_TIMEOUT_MS && stopWhen(ms) && ++matched >= stopAt) {
          state.sleeps.push(ms);
          state.stopped = true;
          return;
        }
        // The fake HTTP client answers within a millisecond, so a timeout
        // only fires for a request that hangs.
        const handle = setTimeout(
          () => {
            now += ms;
            state.sleeps.push(ms);
            resume(Effect.void);
          },
          ms === REQUEST_TIMEOUT_MS ? 20 : 0,
        );
        return Effect.sync(() => clearTimeout(handle));
      }),
  };
  return Object.assign(state, { clock });
}

export type FollowClock = ReturnType<typeof followClock>;
