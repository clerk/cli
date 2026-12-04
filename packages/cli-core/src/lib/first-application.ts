/**
 * Give a first-time user an application so `clerk link` and `clerk init` have
 * something to operate on.
 */

import { Effect } from "effect";
import { DEFAULT_FIRST_APPLICATION_NAME } from "../startup/constants.ts";
import { failureMessage } from "./errors.ts";
import { Log } from "./log.ts";
import { Plapi } from "./plapi.ts";

const warnFailed = (error: unknown) =>
  Log.use((log) =>
    Effect.andThen(
      log.warn("Could not set up a default application. Run `clerk apps create` to create one."),
      log.debug(`ensure-first-app: failed (non-fatal): ${failureMessage(error)}`),
    ),
  );

/**
 * Create the default application when the account has none; a no-op when any
 * application exists. Never fails: every error becomes a warning pointing at
 * `clerk apps create`, with the detail under `--verbose`.
 */
export const ensureFirstApplication = Effect.gen(function* () {
  const plapi = yield* Plapi;
  const log = yield* Log;

  const apps = yield* plapi.listApplications;
  if (apps.length > 0) {
    yield* log.debug(`ensure-first-app: user has ${apps.length} application(s), skipping`);
    return;
  }
  const created = yield* plapi.createApplication(DEFAULT_FIRST_APPLICATION_NAME);
  yield* log.debug(`ensure-first-app: created ${created.application_id}`);
}).pipe(
  Effect.catch(warnFailed),
  Effect.catchDefect(warnFailed),
  Effect.withSpan("ensureFirstApplication"),
);
