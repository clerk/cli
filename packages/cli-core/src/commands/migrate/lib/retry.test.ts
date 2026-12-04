import { describe, expect, test } from "bun:test";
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

/** Runs `program` against a test clock that only moves when told to. */
const run = <A, E>(program: Effect.Effect<A, E>) =>
  Effect.runPromiseExit(program.pipe(Effect.provide(TestClock.layer())));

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
  test.each([
    ["12", 12],
    ["0", undefined],
    ["-1", undefined],
    ["soon", undefined],
  ])("Retry-After: %s -> %p", (header, expected) => {
    expect(readRetryAfter(rateLimited({ "retry-after": header }))).toBe(
      expected as number | undefined,
    );
  });

  test("falls back to the error body's retryAfter meta", () => {
    const error = new BapiRequestError({
      status: 429,
      body: JSON.stringify({ errors: [{ code: "e", message: "slow", meta: { retryAfter: 7 } }] }),
      url: "https://api.clerk.test/v1/users",
    });
    expect(readRetryAfter(error)).toBe(7);
  });

  test("prefers the header over the body", () => {
    const error = new BapiRequestError({
      status: 429,
      body: JSON.stringify({ errors: [{ code: "e", message: "slow", meta: { retryAfter: 7 } }] }),
      url: "https://api.clerk.test/v1/users",
      headers: { "retry-after": "3" },
    });
    expect(readRetryAfter(error)).toBe(3);
  });

  test("returns undefined when neither carries a value", () => {
    expect(readRetryAfter(rateLimited())).toBeUndefined();
  });
});

describe("retryOn429", () => {
  test("returns the value when the call succeeds first time", async () => {
    expect(await run(retryOn429(Effect.succeed("ok")))).toEqual(Exit.succeed("ok"));
  });

  test("waits the interval the server asked for, then retries", async () => {
    const { state, effect } = failingWith([rateLimited({ "retry-after": "2" })]);

    const exit = await run(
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
  });

  // The settings read goes through FAPI, which is rate limited the same way.
  test("retries a FAPI 429 as well", async () => {
    const { state, effect } = failingWith([
      new FapiRequestError({
        status: 429,
        body: "{}",
        url: "https://fapi.test/v1/environment",
        headers: { "retry-after": "1" },
      }),
    ]);

    const exit = await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(retryOn429(effect));
        yield* TestClock.adjust("1 second");
        return yield* Fiber.join(fiber);
      }),
    );

    expect(exit).toEqual(Exit.succeed("ok"));
    expect(state.attempts).toBe(2);
  });

  test("falls back to the default delay when no Retry-After is given", async () => {
    const { state, effect } = failingWith([rateLimited()]);

    const exit = await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(retryOn429(effect, { defaultDelayMs: 5000 }));
        yield* TestClock.adjust("4999 millis");
        const early = state.attempts;
        yield* TestClock.adjust("1 millis");
        return { early, result: yield* Fiber.join(fiber) };
      }),
    );

    expect(exit).toEqual(Exit.succeed({ early: 1, result: "ok" }));
  });

  // The quota landing mid-backoff should not wait out the server's wait.
  test("a stop cuts a backoff short, and the retry goes at once", async () => {
    const { state, effect } = failingWith([rateLimited({ "retry-after": "5" })]);

    const exit = await run(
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
  });

  test("reports each backoff to the caller so it can log against its own run", async () => {
    const seen: { attempt: number; delaySeconds: number; message: string }[] = [];
    const { effect } = failingWith([rateLimited(), rateLimited({ "retry-after": "2" })]);

    await run(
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
  });

  test("gives up after the ceiling, distinctly from an ordinary failure", async () => {
    const { state, effect } = failingWith(Array.from({ length: 10 }, () => rateLimited()));

    const exit = await run(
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
  });

  // Only rate limiting is transient; retrying a 422 would just repeat it.
  test.each([[400], [401], [404], [422], [500]])("lets a %i through untouched", async (status) => {
    const { state, effect } = failingWith([failed(status)]);

    const exit = await run(retryOn429(effect));

    expect(exit).toEqual(Exit.fail(failed(status)));
    expect(state.attempts).toBe(1);
  });

  // With a stop, the backoff is waited inside the schedule: a failure that is
  // not retried must not wait it out, or report it.
  test("fails a non-429 at once, reporting no backoff, even with a stop", async () => {
    const seen: unknown[] = [];

    const exit = await run(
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
  });

  test("lets a non-API failure through untouched", async () => {
    const usage = new UsageError({ message: "boom" });

    expect(await run(retryOn429(Effect.fail(usage)))).toEqual(Exit.fail(usage));
  });
});
