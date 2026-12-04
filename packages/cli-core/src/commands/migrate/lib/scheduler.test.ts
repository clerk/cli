import { expect, it } from "@effect/vitest";
import { Clock, Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { makeApiScheduler } from "./scheduler.ts";

/**
 * Starts `effects` together and moves the clock `ms` before collecting them,
 * a millisecond at a time so a slot handed on between ticks still gets its
 * turn.
 */
const settle = <A, E>(effects: ReadonlyArray<Effect.Effect<A, E>>, ms: number) =>
  Effect.gen(function* () {
    const fibers = yield* Effect.forEach(effects, (effect) => Effect.forkChild(effect));
    for (let tick = 0; tick < ms; tick++) yield* TestClock.adjust(1);
    yield* Effect.yieldNow;
    return yield* Fiber.joinAll(fibers);
  });

it.effect("never runs more tasks at once than the concurrency limit", () =>
  Effect.gen(function* () {
    let active = 0;
    let peak = 0;

    yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(3, 10_000);
      const task = schedule(
        Effect.gen(function* () {
          active++;
          peak = Math.max(peak, active);
          yield* Effect.sleep(5);
          active--;
        }),
      );
      yield* settle(
        Array.from({ length: 20 }, () => task),
        1000,
      );
    });

    expect(peak).toBe(3);
    expect(active).toBe(0);
  }),
);

it.effect("frees a slot when a task fails, instead of deadlocking the queue", () =>
  Effect.gen(function* () {
    const exit = yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(1, 10_000);
      const [failed] = yield* settle([Effect.exit(schedule(Effect.fail("boom")))], 0);
      // If the slot had not been released on the failure path, this would hang.
      const [next] = yield* settle([schedule(Effect.succeed("ok"))], 1000);
      return { failed, next };
    });

    expect(exit).toEqual({ failed: Exit.fail("boom"), next: "ok" });
  }),
);

it.effect("frees a slot held by an interrupted task", () =>
  Effect.gen(function* () {
    const next = yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(1, 10_000);
      const holder = yield* Effect.forkChild(schedule(Effect.never));
      const queued = yield* Effect.forkChild(schedule(Effect.never));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(queued);
      yield* Fiber.interrupt(holder);
      const [next] = yield* settle([schedule(Effect.succeed("ok"))], 1000);
      return next;
    });

    expect(next).toBe("ok");
  }),
);

it.effect("paces calls to the rate limit", () =>
  Effect.gen(function* () {
    // 100 req/s -> 10ms between starts.
    const startedAt = yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(5, 100);
      return yield* settle(
        Array.from({ length: 5 }, () => schedule(Clock.currentTimeMillis)),
        1000,
      );
    });

    expect(startedAt).toEqual([0, 10, 20, 30, 40]);
  }),
);

it.effect("returns each task's own value", () =>
  Effect.gen(function* () {
    const results = yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(2, 10_000);
      return yield* settle(
        [1, 2, 3].map((n) => schedule(Effect.succeed(n * 2))),
        1000,
      );
    });

    expect(results).toEqual([2, 4, 6]);
  }),
);

it.effect("treats zero or negative limits as one", () =>
  Effect.gen(function* () {
    let active = 0;
    let peak = 0;

    yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(0, 10_000);
      const task = schedule(
        Effect.gen(function* () {
          active++;
          peak = Math.max(peak, active);
          yield* Effect.sleep(2);
          active--;
        }),
      );
      yield* settle(
        Array.from({ length: 4 }, () => task),
        1000,
      );
    });

    expect(peak).toBe(1);
  }),
);

it.effect("hands a freed slot to a call queued with `first` before the others", () =>
  Effect.gen(function* () {
    const order: string[] = [];

    yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(1, 10_000);
      const record = (name: string) => schedule(Effect.sync(() => order.push(name)));
      const holder = yield* Effect.forkChild(schedule(Effect.sleep(10)));
      yield* Effect.yieldNow;
      const later = yield* Effect.forkChild(record("create"));
      const urgent = yield* Effect.forkChild(
        schedule(
          Effect.sync(() => order.push("attach")),
          { first: true },
        ),
      );
      yield* settle([], 1000);
      yield* Fiber.joinAll([holder, later, urgent]);
    });

    expect(order).toEqual(["attach", "create"]);
  }),
);

it.effect("gives a cancelled reservation's slot to the next queued call", () =>
  Effect.gen(function* () {
    const result = yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(1, 10_000);
      const [turn] = yield* schedule.reserve(1);
      const queued = yield* Effect.forkChild(schedule(Effect.succeed("ok")));
      yield* Effect.yieldNow;
      yield* schedule.cancel([turn!]);
      // Had the reserved slot stayed taken, this would hang.
      return yield* settle([Fiber.join(queued)], 100);
    });

    expect(result).toEqual(["ok"]);
  }),
);

// A 429 means the instance is over its limit for everyone, not just the call
// that hit it.
it.effect("holds every unsent call through a pause", () =>
  Effect.gen(function* () {
    const startedAt = yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(4, 10_000);
      yield* schedule.pause(300);
      return yield* settle(
        Array.from({ length: 3 }, () => schedule(Clock.currentTimeMillis)),
        1000,
      );
    });

    for (const at of startedAt) expect(at).toBeGreaterThanOrEqual(300);
  }),
);

// Released together, the held calls would hit the limit the pause waited out.
it.effect("keeps calls paced when a pause ends", () =>
  Effect.gen(function* () {
    const startedAt = yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(4, 10);
      const first = schedule(schedule.pause(300));
      const held = [1, 2, 3].map(() => schedule(Clock.currentTimeMillis));
      const [, ...times] = yield* settle([Effect.as(first, 0), ...held], 2000);
      return times;
    });

    const sorted = startedAt.toSorted((a, b) => a - b);
    expect(sorted[0]).toBeGreaterThanOrEqual(300);
    // 10 req/s: each held call an interval after the last, not a burst.
    expect(sorted.slice(1).map((at, i) => at - sorted[i]!)).toEqual([100, 100]);
  }),
);

it.effect("holds a call already waiting on the pacing interval", () =>
  Effect.gen(function* () {
    // 2 req/s: the second call waits 500ms. The first, like a 429, pauses the
    // run while the second is in that wait.
    const [, second] = yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(2, 2);
      return yield* settle(
        [Effect.as(schedule(schedule.pause(800)), 0), schedule(Clock.currentTimeMillis)],
        2000,
      );
    });

    expect(second).toBe(800);
  }),
);

// A queue that will only find the run stopped should drain, not wait out
// one paced turn per call.
it.effect("a call whose stop is done runs at once and takes no paced turn", () =>
  Effect.gen(function* () {
    const { skipped, next } = yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(1, 2); // 500ms apart
      yield* schedule(Effect.void);
      const stop = yield* Deferred.make<void>();
      yield* Deferred.succeed(stop, undefined);
      const skipped = yield* settle(
        [1, 2, 3].map(() => schedule(Clock.currentTimeMillis, { stop })),
        0,
      );
      // Skipped calls took no turn, so the next paced call is the second one.
      const [next] = yield* settle([schedule(Clock.currentTimeMillis)], 1000);
      return { skipped, next };
    });

    expect(skipped).toEqual([0, 0, 0]);
    expect(next).toBe(500);
  }),
);

// The quota landing mid-wait should not wait out the turn.
it.effect("a stop cuts short a wait already under way", () =>
  Effect.gen(function* () {
    const at = yield* Effect.gen(function* () {
      const schedule = yield* makeApiScheduler(1, 1); // 1000ms apart
      yield* schedule(Effect.void);
      const stop = yield* Deferred.make<void>();
      const waiting = yield* Effect.forkChild(schedule(Clock.currentTimeMillis, { stop }));
      yield* TestClock.adjust(50);
      yield* Deferred.succeed(stop, undefined);
      return yield* Fiber.join(waiting);
    });

    expect(at).toBe(50);
  }),
);
