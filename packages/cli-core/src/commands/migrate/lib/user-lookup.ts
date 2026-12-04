/**
 * Batched `GET /v1/users` lookups by a list of values.
 *
 * BAPI filters on up to 100 values per call and leaves out any it does not
 * find, so the work is proportional to the list rather than to the instance.
 * External IDs are not unique, so a batch can match more than a page: a full
 * page is followed by the next, from `starting_after`.
 * Every call goes through the run's scheduler and backs off on a 429, exactly
 * as the writes do.
 */

import * as Clerk from "@distilled.cloud/clerk";
import { Effect } from "effect";
import { Bapi } from "../../../lib/bapi.ts";
import { MigrateError } from "../../../lib/errors.ts";
import { retryOn429 } from "./retry.ts";
import type { ApiScheduler } from "./scheduler.ts";

/** BAPI accepts at most 100 values per filter on `GET /v1/users`. */
export const LOOKUP_BATCH = 100;

/** The fields of a BAPI user these lookups read. */
export type LookedUpUser = {
  id: string;
  external_id?: string | null;
  username?: string | null;
  private_metadata?: Record<string, unknown> | null;
  last_sign_in_at?: number | null;
  email_addresses?: { email_address?: string }[];
  phone_numbers?: { phone_number?: string }[];
};

export type LookupFilter =
  | "user_id"
  | "external_id"
  | "email_address"
  | "phone_number"
  | "username";

/** Splits `items` into chunks of at most `size`. */
export function batch<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

/** Every user matching any of `values` on `filter`. */
export const lookupUsers = Effect.fn("migrate.lookupUsers")(function* (options: {
  filter: LookupFilter;
  values: string[];
  secretKey: string;
  schedule: ApiScheduler;
  /** Relabels the spinner the lookups run under. */
  update?: (message: string) => Effect.Effect<void>;
  label?: string;
  /**
   * A count shared by lookups run at once, so the spinner only climbs. Each
   * adds its batches to `total` before its first request goes out.
   */
  progress?: { done: number; total: number };
}) {
  const bapi = yield* Bapi;
  const batches = batch([...new Set(options.values)], LOOKUP_BATCH);
  const progress = options.progress ?? { done: 0, total: 0 };
  progress.total += batches.length;

  const lookupBatch = Effect.fn("migrate.lookupBatch")(function* (values: string[]) {
    // BAPI reads a leading `-` on an `external_id` as "exclude" and strips a
    // leading `+`, so an explicit `+` keeps a source ID like `-abc` literal.
    const filter = {
      [options.filter]: values.map((value) =>
        options.filter === "external_id" ? `+${value}` : value,
      ),
    };

    const found: LookedUpUser[] = [];
    let after: string | undefined;
    for (;;) {
      const request = Clerk.getUserList({ ...filter, limit: LOOKUP_BATCH, starting_after: after });
      // A 429 pauses every lookup still queued, as on import.
      const body = yield* retryOn429(options.schedule(bapi.run(request, options.secretKey)), {
        onRetry: ({ delaySeconds }) => options.schedule.pause(delaySeconds * 1000),
      });
      const page = Array.isArray(body) ? (body as LookedUpUser[]) : [];
      found.push(...page);
      const last = page.at(-1)?.id;
      if (page.length < LOOKUP_BATCH || typeof last !== "string") break;
      // A cursor that does not move would page forever, and stopping there
      // would pass a short lookup off as complete.
      if (after === last) {
        return yield* new MigrateError({
          message: "Clerk returned the same page of users twice, so the lookup can't finish",
        });
      }
      after = last;
    }
    progress.done++;
    if (options.update) {
      yield* options.update(
        `${options.label ?? "Looking up users"}: ${progress.done}/${progress.total}`,
      );
    }
    return found;
  });

  const pages = yield* Effect.forEach(batches, lookupBatch, { concurrency: "unbounded" });
  return pages.flat().filter((user) => typeof user.id === "string");
});

/**
 * The `private_metadata` key every import create carries: the ID of the run
 * that sent it. It is how a continue or an undo knows a user found by
 * `external_id` is that run's own create, and not one an app or another tool
 * made with the same source ID.
 */
export const RUN_MARKER_KEY = "clerkMigrateRun";

/** A user a run recorded: its source ID, and the Clerk user it became. */
export type SourceUser = { sourceId: string; clerkId: string };

/**
 * The users behind creates that were in flight when run `runId` stopped:
 * found by `external_id`, and counted only when they carry the run's marker.
 * One without it stays unresolved: a continue's checks find it in the
 * instance, and `undo` leaves it alone. That includes a create from a run
 * recorded before the marker existed.
 */
export const findInFlight = Effect.fn("migrate.findInFlight")(function* (options: {
  runId: string;
  sourceIds: string[];
  secretKey: string;
  schedule: ApiScheduler;
}) {
  if (options.sourceIds.length === 0) return [] as SourceUser[];
  const found = yield* lookupUsers({
    filter: "external_id",
    values: options.sourceIds,
    secretKey: options.secretKey,
    schedule: options.schedule,
  });
  const wanted = new Set(options.sourceIds);
  return found
    .filter(
      (user) =>
        user.external_id &&
        wanted.has(user.external_id) &&
        user.private_metadata?.[RUN_MARKER_KEY] === options.runId,
    )
    .map((user): SourceUser => ({ sourceId: user.external_id as string, clerkId: user.id }));
});
