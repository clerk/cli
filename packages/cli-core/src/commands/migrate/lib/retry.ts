/**
 * Rate-limit backoff, shared by `migrate import` and `migrate undo`.
 *
 * Both walk the whole user set through BAPI and hit the same limits, so they
 * back off identically rather than approximately: extracting this is what
 * makes "deletion retries the same as import" true by construction.
 */

import { Deferred, Duration, Effect, Schedule } from "effect";
import { parseApiBody } from "../../../startup/errors.ts";
import { BapiRequestError, FapiRequestError, RateLimitExceededError } from "../../../lib/errors.ts";
import { MAX_RETRIES, RETRY_DELAY_MS, getRetryDelay } from "./instance.ts";

/** A BAPI or FAPI answer that `retryOn429` backs off from. */
type RateLimited = BapiRequestError | FapiRequestError;

const isRateLimited = (error: unknown): error is RateLimited =>
  (error instanceof BapiRequestError || error instanceof FapiRequestError) && error.status === 429;

/** Seconds to wait per a 429's `Retry-After` header or error meta, if given. */
export function readRetryAfter(error: RateLimited): number | undefined {
  const header = error.headers?.["retry-after"];
  if (header) {
    const parsed = Number(header);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const meta = parseApiBody(error.status, error.body).meta?.retryAfter;
  return typeof meta === "number" && meta > 0 ? meta : undefined;
}

export type RetryOptions = {
  /** Called before each backoff, so the caller can log it against its own run. */
  onRetry?: (info: {
    attempt: number;
    delaySeconds: number;
    message: string;
  }) => Effect.Effect<void>;
  maxRetries?: number;
  /** Backoff when the response carries no `Retry-After`. */
  defaultDelayMs?: number;
  /**
   * Cuts a backoff short: the retry then goes at once, for the effect to find
   * the stop. A Ctrl-C needs no stop: it interrupts the backoff outright.
   */
  stop?: Deferred.Deferred<void>;
};

/**
 * Runs `effect`, backing off and retrying whenever BAPI or FAPI answers 429.
 *
 * Anything other than a 429 propagates untouched — only rate limiting is
 * transient. Exhausting the retries fails with {@link RateLimitExceededError}
 * so the caller can record it distinctly from an ordinary API failure.
 */
export const retryOn429 = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: RetryOptions = {},
): Effect.Effect<A, E | RateLimitExceededError, R> => {
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  const defaultDelayMs = options.defaultDelayMs ?? RETRY_DELAY_MS;
  const { stop, onRetry } = options;

  const backoff = Schedule.recurs(maxRetries).pipe(
    Schedule.setInputType<E>(),
    // First, so nothing below runs for a failure that is not retried.
    Schedule.while(({ input }) => isRateLimited(input)),
    // The server's `Retry-After` when it gave one, the default otherwise.
    Schedule.modifyDelay(({ input }) =>
      Effect.succeed(
        getRetryDelay(isRateLimited(input) ? readRetryAfter(input) : undefined, defaultDelayMs)
          .delayMs,
      ),
    ),
    Schedule.tap(({ attempt, duration }) => {
      if (!onRetry) return Effect.void;
      const delaySeconds = Duration.toMillis(duration) / 1000;
      return onRetry({
        attempt,
        delaySeconds,
        message: `Rate limit hit (429), retrying in ${delaySeconds}s (attempt ${attempt}/${maxRetries})`,
      });
    }),
    // The backoff is waited out here rather than by the retry itself, so a
    // stop can end it early; the retry then follows with no further delay.
    Schedule.modifyDelay(({ duration }) =>
      stop
        ? Effect.raceFirst(Effect.sleep(duration), Deferred.await(stop)).pipe(
            Effect.as(Duration.zero),
          )
        : Effect.succeed(duration),
    ),
  );

  return effect.pipe(
    Effect.retry(backoff),
    Effect.catchIf(isRateLimited, () =>
      Effect.fail(new RateLimitExceededError({ attempts: maxRetries })),
    ),
  );
};
