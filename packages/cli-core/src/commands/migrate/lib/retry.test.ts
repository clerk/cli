import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import {
  BapiRequestError,
  FapiRequestError,
  RateLimitExceededError,
  UsageError,
} from "../../../lib/errors.ts";
import { readRetryAfter, retryOn429 } from "./retry.ts";

const rateLimited = (headers: Record<string, string> = {}) =>
  new BapiRequestError({
    status: 429,
    body: JSON.stringify({ errors: [{ code: "e", message: "slow" }] }),
    url: "https://api.clerk.test/v1/users",
    headers,
  });

const failed = (status: number) =>
  new BapiRequestError({
    status,
    body: JSON.stringify({ errors: [{ code: "e", message: "nope" }] }),
    url: "https://api.clerk.test/v1/users",
  });

/** Runs `program` on the test's clock, which only moves when told to. */
const run = <A, E>(program: Effect.Effect<A, E>) => Effect.exit(program);

/** An effect that fails with each of `failures` in turn, then succeeds. */
const failingWith = (failures: ReadonlyArray<BapiRequestError | FapiRequestError | UsageError>) => {
  const state = { attempts: 0 };
  const effect = Effect.suspend(() => {
    const failure = failures[state.attempts++];
    return failure ? Effect.fail(failure) : Effect.succeed("ok");
  });
  return { state, effect };
};

describe("readRetryAfter", () => {
  it.each([
    ["12", 12],
    ["0", undefined],
    ["-1", undefined],
    ["soon", undefined],
  ])("Retry-After: %s -> %j", (header, expected) => {
    expect(readRetryAfter(rateLimited({ "retry-after": header }))).toBe(
      expected as number | undefined,
    );
  });

  it("falls back to the error body's retryAfter meta", () => {
    const error = new BapiRequestError({
      status: 429,
      body: JSON.stringify({ errors: [{ code: "e", message: "slow", meta: { retryAfter: 7 } }] }),
      url: "https://api.clerk.test/v1/users",
    });
    expect(readRetryAfter(error)).toBe(7);
  });

  it("prefers the header over the body", () => {
    const error = new BapiRequestError({
      status: 429,
      body: JSON.stringify({ errors: [{ code: "e", message: "slow", meta: { retryAfter: 7 } }] }),
      url: "https://api.clerk.test/v1/users",
      headers: { "retry-after": "3" },
    });
    expect(readRetryAfter(error)).toBe(3);
  });

  it("returns undefined when neither carries a value", () => {
    expect(readRetryAfter(rateLimited())).toBeUndefined();
  });
});

describe("retryOn429", () => {
  it.effect("returns the value when the call succeeds first time", () =>
    Effect.gen(function* () {
      expect(yield* run(retryOn429(Effect.succeed("ok")))).toEqual(Exit.succeed("ok"));
    }),
  );

  it.effect("waits the interval the server asked for, then retries", () =>
    Effect.gen(function* () {
      const { state, effect } = failingWith([rateLimited({ "retry-after": "2" })]);

      const exit = yield* run(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(retryOn429(effect));
          yield* TestClock.adjust("1999 millis");
          const early = state.attempts;
          yield* TestClock.adjust("1 millis");
          return { early, result: yield* Fiber.join(fiber) };
        }),
      );

      expect(exit).toEqual(Exit.succeed({ early: 1, result: "ok" }));
      expect(state.attempts).toBe(2);
    }),
  );

  // The settings read goes through FAPI, which is rate limited the same way.
  it.effect("retries a FAPI 429 as well", () =>
    Effect.gen(function* () {
      const { state, effect } = failingWith([
        new FapiRequestError({
          status: 429,
          body: "{}",
          url: "https://fapi.test/v1/environment",
          headers: { "retry-after": "1" },
        }),
      ]);

      const exit = yield* run(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(retryOn429(effect));
          yield* TestClock.adjust("1 second");
          return yield* Fiber.join(fiber);
        }),
      );

      expect(exit).toEqual(Exit.succeed("ok"));
      expect(state.attempts).toBe(2);
    }),
  );

  it.effect("falls back to the default delay when no Retry-After is given", () =>
    Effect.gen(function* () {
      const { state, effect } = failingWith([rateLimited()]);

      const exit = yield* run(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(retryOn429(effect, { defaultDelayMs: 5000 }));
          yield* TestClock.adjust("4999 millis");
          const early = state.attempts;
          yield* TestClock.adjust("1 millis");
          return { early, result: yield* Fiber.join(fiber) };
        }),
      );

      expect(exit).toEqual(Exit.succeed({ early: 1, result: "ok" }));
    }),
  );

  // The quota landing mid-backoff should not wait out the server's wait.
  it.effect("a stop cuts a backoff short, and the retry goes at once", () =>
    Effect.gen(function* () {
      const { state, effect } = failingWith([rateLimited({ "retry-after": "5" })]);

      const exit = yield* run(
        Effect.gen(function* () {
          const stop = yield* Deferred.make<void>();
          const fiber = yield* Effect.forkChild(retryOn429(effect, { stop }));
          yield* TestClock.adjust("50 millis");
          yield* Deferred.succeed(stop, undefined);
          return yield* Fiber.join(fiber);
        }),
      );

      expect(exit).toEqual(Exit.succeed("ok"));
      expect(state.attempts).toBe(2);
    }),
  );

  it.effect("reports each backoff to the caller so it can log against its own run", () =>
    Effect.gen(function* () {
      const seen: { attempt: number; delaySeconds: number; message: string }[] = [];
      const { effect } = failingWith([rateLimited(), rateLimited({ "retry-after": "2" })]);

      yield* run(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            retryOn429(effect, {
              defaultDelayMs: 5,
              onRetry: (info) => Effect.sync(() => seen.push(info)),
            }),
          );
          yield* TestClock.adjust("3 seconds");
          return yield* Fiber.join(fiber);
        }),
      );

      expect(seen).toEqual([
        {
          attempt: 1,
          delaySeconds: 0.005,
          message: "Rate limit hit (429), retrying in 0.005s (attempt 1/5)",
        },
        {
          attempt: 2,
          delaySeconds: 2,
          message: "Rate limit hit (429), retrying in 2s (attempt 2/5)",
        },
      ]);
    }),
  );

  it.effect("gives up after the ceiling, distinctly from an ordinary failure", () =>
    Effect.gen(function* () {
      const { state, effect } = failingWith(Array.from({ length: 10 }, () => rateLimited()));

      const exit = yield* run(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            retryOn429(effect, { maxRetries: 2, defaultDelayMs: 5 }),
          );
          yield* TestClock.adjust("1 second");
          return yield* Fiber.join(fiber);
        }),
      );

      expect(exit).toEqual(Exit.fail(new RateLimitExceededError({ attempts: 2 })));
      // One initial attempt plus maxRetries retries.
      expect(state.attempts).toBe(3);
    }),
  );

  // Only rate limiting is transient; retrying a 422 would just repeat it.
  it.effect.each([[400], [401], [404], [422], [500]] as const)(
    "lets a %i through untouched",
    ([status]) =>
      Effect.gen(function* () {
        const { state, effect } = failingWith([failed(status)]);

        const exit = yield* run(retryOn429(effect));

        expect(exit).toEqual(Exit.fail(failed(status)));
        expect(state.attempts).toBe(1);
      }),
  );

  // With a stop, the backoff is waited inside the schedule: a failure that is
  // not retried must not wait it out, or report it.
  it.effect("fails a non-429 at once, reporting no backoff, even with a stop", () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];

      const exit = yield* run(
        Effect.gen(function* () {
          const stop = yield* Deferred.make<void>();
          return yield* retryOn429(Effect.fail(failed(403)), {
            stop,
            onRetry: (info) => Effect.sync(() => seen.push(info)),
          });
        }),
      );

      expect(exit).toEqual(Exit.fail(failed(403)));
      expect(seen).toEqual([]);
    }),
  );

  it.effect("lets a non-API failure through untouched", () =>
    Effect.gen(function* () {
      const usage = new UsageError({ message: "boom" });

      expect(yield* run(retryOn429(Effect.fail(usage)))).toEqual(Exit.fail(usage));
    }),
  );
});
