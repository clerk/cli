/**
 * Concurrency gate plus rate pacing for BAPI calls.
 *
 * Replaces the standalone migration-tool's `p-limit` dependency: a bounded
 * queue is a few lines, and the compiled binary carries one fewer package.
 *
 * Both limits apply to individual API calls rather than whole users, so a user
 * with ten extra email addresses cannot burst past the instance's rate limit.
 * Time comes from the Effect clock, so tests drive the pacing with
 * `TestClock`.
 */

import { Clock, Deferred, Effect } from "effect";

/**
 * Runs an effect once a slot is free and the pacing interval has elapsed.
 *
 * `first` puts it ahead of every queued call without it: a user's extra
 * identifiers attach before the next user is created, so a run stopped midway
 * leaves few users waiting on attaches.
 */
export type ScheduleOptions = {
  first?: boolean;
  /**
   * Once done, the effect runs at once and takes no paced turn, and a wait
   * already under way is cut short. For a call that will only find the run
   * stopped, so a full instance drains the queue instead of pacing it. A
   * Ctrl-C needs no stop: it interrupts every queued call outright.
   */
  stop?: Deferred.Deferred<void>;
  /** A place `reserve` took earlier, used instead of queueing the call now. */
  turn?: Turn;
};

/** A place in the `first` queue, taken by `reserve`. */
export type Turn = Deferred.Deferred<void>;

export type ApiScheduler = (<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options?: ScheduleOptions,
) => Effect.Effect<A, E, R>) & {
  /**
   * Holds every call not yet sent until `ms` from now, so a 429 pauses the
   * whole run rather than only the call that hit it.
   */
  pause(ms: number): Effect.Effect<void>;
  /**
   * Takes `count` places in the `first` queue now, for calls scheduled later
   * with `turn`. A finished call's slot moves on as soon as its fiber yields,
   * so a follow-up that must run first (a user's attaches) reserves before
   * any slower step, such as writing the run store.
   */
  reserve(count: number): Effect.Effect<Turn[]>;
  /** Gives back the turns `reserve` took that were never scheduled. */
  cancel(turns: readonly Turn[]): Effect.Effect<void>;
};

export const makeApiScheduler = (
  concurrencyLimit: number,
  rateLimit: number,
): Effect.Effect<ApiScheduler> =>
  Effect.sync(() => {
    const maxConcurrent = Math.max(1, Math.floor(concurrencyLimit));
    const intervalMs = Math.ceil(1000 / Math.max(1, rateLimit));
    const waiting: Deferred.Deferred<void>[] = [];
    const waitingFirst: Deferred.Deferred<void>[] = [];
    let active = 0;
    let nextRequestAt = 0;
    let pausedUntil = 0;

    const handOn = () => {
      const next = waitingFirst.shift() ?? waiting.shift();
      // Hand the slot straight to the next waiter; `active` is unchanged
      // because the slot never actually frees up.
      if (next) Deferred.doneUnsafe(next, Effect.void);
      else active--;
    };

    // Turns a scheduled call owns, which `cancel` leaves alone.
    const scheduled = new WeakSet<Turn>();

    // Queues a turn, or takes a free slot at once.
    const take = (first: boolean): Turn => {
      const turn = Deferred.makeUnsafe<void>();
      if (active < maxConcurrent) {
        active++;
        Deferred.doneUnsafe(turn, Effect.void);
      } else (first ? waitingFirst : waiting).push(turn);
      return turn;
    };

    const giveBack = (turn: Turn) => {
      const queue = waitingFirst.includes(turn) ? waitingFirst : waiting;
      const index = queue.indexOf(turn);
      if (index !== -1) queue.splice(index, 1);
      // Already handed the slot: pass it on.
      else handOn();
    };

    const acquire = (turn: Turn) =>
      Deferred.await(turn).pipe(Effect.onInterrupt(() => Effect.sync(() => giveBack(turn))));

    // A fiber later, so the finished call's follow-up (a user's attaches)
    // reserves its turns before the slot is handed on.
    const release = Effect.forkDetach(Effect.yieldNow.pipe(Effect.andThen(Effect.sync(handOn))));

    const isDone = (stop: Deferred.Deferred<void> | undefined) =>
      stop ? Deferred.isDone(stop) : Effect.succeed(false);

    // Waits `ms`, or until `stop` is done.
    const wait = (ms: number, stop: Deferred.Deferred<void> | undefined) =>
      stop ? Effect.raceFirst(Effect.sleep(ms), Deferred.await(stop)) : Effect.sleep(ms);

    const pace = (stop: Deferred.Deferred<void> | undefined) =>
      Effect.gen(function* () {
        // A pause that starts during the wait takes a fresh paced slot after
        // it, so calls held through a pause resume an interval apart, not
        // together.
        while (!(yield* isDone(stop))) {
          const pauseSeen = pausedUntil;
          const now = yield* Clock.currentTimeMillis;
          const startAt = Math.max(now, nextRequestAt, pausedUntil);
          nextRequestAt = startAt + intervalMs;
          if (startAt > now) yield* wait(startAt - now, stop);
          if (pausedUntil === pauseSeen) break;
        }
      });

    const schedule = <A, E, R>(effect: Effect.Effect<A, E, R>, options?: ScheduleOptions) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const turn = options?.turn ?? take(options?.first ?? false);
          scheduled.add(turn);
          yield* restore(acquire(turn));
          return yield* restore(Effect.andThen(pace(options?.stop), effect)).pipe(
            Effect.ensuring(release),
          );
        }),
      );

    return Object.assign(schedule, {
      pause: (ms: number) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.sync(() => {
            pausedUntil = Math.max(pausedUntil, now + ms);
          }),
        ),
      reserve: (count: number) =>
        Effect.sync(() => Array.from({ length: count }, () => take(true))),
      cancel: (turns: readonly Turn[]) =>
        Effect.sync(() => {
          for (const turn of turns) if (!scheduled.has(turn)) giveBack(turn);
        }),
    });
  });
