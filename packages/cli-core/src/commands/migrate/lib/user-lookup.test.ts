import { expect, it } from "@effect/vitest";
import { Clock, Effect, Exit } from "effect";
import { toFailure } from "../../../lib/errors.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  type RecordedRequest,
} from "../../../test/lib/platform.ts";
import { drive } from "../test-helpers.ts";
import { makeApiScheduler } from "./scheduler.ts";
import { LOOKUP_BATCH, lookupUsers } from "./user-lookup.ts";

const BAPI_URL = "https://api.clerk.test";

const platformWith = (respond: (request: RecordedRequest) => Response) =>
  fakePlatform({ env: { CLERK_BACKEND_API_URL: BAPI_URL }, respond });

// The instance is over its limit for every lookup, not just the one that hit it.
it.effect("holds every other lookup through a 429's wait", () =>
  Effect.gen(function* () {
    const sentAt: number[] = [];
    let answered = 0;
    const platform = platformWith(() =>
      answered++ === 0
        ? new Response(JSON.stringify({ errors: [{ code: "x", message: "slow down" }] }), {
            status: 429,
            headers: { "retry-after": "1" },
          })
        : jsonResponse([]),
    );

    const exit = yield* drive(
      Effect.gen(function* () {
        const schedule = yield* makeApiScheduler(1, 10_000);
        const stamped = Effect.tap(Clock.currentTimeMillis, (now) =>
          Effect.sync(() => sentAt.push(now)),
        );
        return yield* lookupUsers({
          filter: "external_id",
          // Two batches, so a second lookup is waiting when the first hits the limit.
          values: Array.from({ length: LOOKUP_BATCH + 1 }, (_, index) => `u${index}`),
          secretKey: "sk_test_x",
          schedule: Object.assign(
            <A, E, R>(effect: Effect.Effect<A, E, R>, options?: Parameters<typeof schedule>[1]) =>
              schedule(Effect.andThen(stamped, effect), options),
            { pause: schedule.pause, reserve: schedule.reserve, cancel: schedule.cancel },
          ),
        });
      }).pipe(Effect.map(() => undefined)),
      platform.layer,
    );

    expect(exit).toEqual(Exit.succeed(undefined));
    expect(sentAt).toHaveLength(3);
    for (const at of sentAt.slice(1)) expect(at).toBeGreaterThanOrEqual(1000);
  }),
);

// Lookups run at once share one count, so the spinner only climbs.
it.effect("lookups sharing a count report one total that only climbs", () =>
  Effect.gen(function* () {
    const updates: string[] = [];
    const platform = platformWith(() => jsonResponse([]));

    yield* drive(
      Effect.gen(function* () {
        const schedule = yield* makeApiScheduler(4, 10_000);
        const progress = { done: 0, total: 0 };
        const lookup = (filter: "external_id" | "email_address", count: number) =>
          lookupUsers({
            filter,
            values: Array.from({ length: count }, (_, index) => `u${index}`),
            secretKey: "sk_test_x",
            schedule,
            update: (message) => Effect.sync(() => updates.push(message)),
            label: "Checking",
            progress,
          });
        yield* Effect.all([lookup("external_id", LOOKUP_BATCH + 1), lookup("email_address", 1)], {
          concurrency: "unbounded",
        });
      }),
      platform.layer,
    );

    expect(updates).toEqual(["Checking: 1/3", "Checking: 2/3", "Checking: 3/3"]);
  }),
);

// External IDs are not unique: a batch can match more users than one page holds.
it.effect("reads every page of a batch that matches more than one page", () =>
  Effect.gen(function* () {
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `user_${from + index}`,
        external_id: "-dup",
      }));
    const platform = platformWith(() =>
      jsonResponse(platform.requests.length === 1 ? page(0, LOOKUP_BATCH) : page(LOOKUP_BATCH, 5)),
    );

    const exit = yield* drive(
      Effect.gen(function* () {
        const schedule = yield* makeApiScheduler(1, 10_000);
        return (yield* lookupUsers({
          filter: "external_id",
          values: ["-dup"],
          secretKey: "sk_test_x",
          schedule,
        })).length;
      }),
      platform.layer,
    );

    const urls = platform.requests.map((request) => new URL(request.url));
    expect(exit).toEqual(Exit.succeed(LOOKUP_BATCH + 5));
    expect(urls).toHaveLength(2);
    expect(urls[0]?.searchParams.has("starting_after")).toBe(false);
    expect(urls[1]?.searchParams.get("starting_after")).toBe(`user_${LOOKUP_BATCH - 1}`);
    // The `+` keeps a leading `-` from reading as "exclude".
    expect(urls[0]?.searchParams.getAll("external_id")).toEqual(["+-dup"]);
  }),
);

// Stopping quietly would pass a short lookup off as complete.
it.effect("fails, rather than looping or stopping short, when the cursor does not move", () =>
  Effect.gen(function* () {
    // A server that ignores `starting_after` serves the same full page again.
    const platform = platformWith(() =>
      jsonResponse(Array.from({ length: LOOKUP_BATCH }, (_, index) => ({ id: `user_${index}` }))),
    );

    const exit = yield* drive(
      Effect.gen(function* () {
        const schedule = yield* makeApiScheduler(1, 10_000);
        yield* lookupUsers({
          filter: "external_id",
          values: ["a"],
          secretKey: "sk_test_x",
          schedule,
        });
      }),
      platform.layer,
    );

    // As main's plain `CliError`: exit 1, no error code.
    expect(toFailure(failureOf(exit))).toEqual({
      kind: "cli",
      code: "migrate_failed",
      exitCode: 1,
      message: "Clerk returned the same page of users twice, so the lookup can't finish",
    });
    expect(platform.requests).toHaveLength(2);
  }),
);
