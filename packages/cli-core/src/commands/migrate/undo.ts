/**
 * `clerk migrate undo <run-id>` — delete the users an import created.
 *
 * The import run is the whole record of what to delete: every source ID whose
 * latest line is `created`, by the Clerk ID recorded next to it. Nothing is
 * matched by searching the instance, so nothing the import did not create is
 * ever in scope.
 *
 * Refuses (exit 2) rather than guessing when:
 * - the resolved key addresses a different instance than the run imported into
 * - the run is not an import
 * - the run has already been undone
 *
 * The undo is a run of its own (`kind: "undo"`, `undoes: <id>`). The import is
 * marked `undone` only once every user is gone. A partial undo exits 1, and
 * running `undo` again continues the same undo run.
 */

import * as Clerk from "@distilled.cloud/clerk";
import { Cause, Effect, Option } from "effect";
import { bold, dim, green, red } from "../../startup/color.ts";
import { Bapi } from "../../lib/bapi.ts";
import { optionalEnv } from "../../lib/environment.ts";
import { BapiRequestError, UsageError, UserAbortError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { Output } from "../../lib/ui.ts";
import { recordMigrateSource, recordMigrateTarget } from "./telemetry.ts";
import { failureOf, tallyError } from "./lib/failures.ts";
import { carryFlags, runsCommand, undoCommand } from "./lib/carry-flags.ts";
import { canPrompt } from "./lib/terminal.ts";
import { resolveLimits } from "./lib/instance.ts";
import { retryOn429 } from "./lib/retry.ts";
import {
  continueRun,
  latestUserLines,
  lockRun,
  patchRun,
  readRun,
  readUserLines,
  resolveRunsDir,
  runState,
  startRun,
  type Run,
  type RunRecord,
  type RunState,
  openUndoOf,
  inUseMessage,
  noRunMessage,
  withAttempt,
  withLiveCounts,
} from "./lib/run-store.ts";
import { progressDisplay, type ProgressUpdate } from "./lib/progress.ts";
import { makeApiScheduler, type ApiScheduler } from "./lib/scheduler.ts";
import {
  type ClerkTarget,
  describeTarget,
  isStandInInstanceId,
  keyInstanceId,
  laterCarry,
  printTarget,
  resolveClerkTarget,
} from "./lib/target.ts";
import { plural } from "./lib/plural.ts";
import { findInFlight, lookupUsers, type SourceUser } from "./lib/user-lookup.ts";

export type UndoOptions = {
  dryRun?: boolean;
  yes?: boolean;
  /** With `--yes`, also delete users who have signed in since the import. */
  includeSignedIn?: boolean;
  json?: boolean;
  secretKey?: string;
  app?: string;
  instance?: string;
  runsDir?: string;
  /** The directory the command runs in. Not a flag. */
  cwd?: string;
};

/** The exit code a partial undo leaves the process with. */
export type UndoResult = { readonly exitCode?: 1 } | undefined;

type UndoPreview = {
  /** Users that will be deleted. */
  toDelete: number;
  /** Of those, how many have signed in since the import started. */
  signedInSince: number;
  /** Users the import created that are already gone from the instance. */
  alreadyGone: number;
  /** Users an earlier attempt at this undo already deleted. */
  alreadyDeleted: number;
};

/**
 * Loads the import run, refusing anything that cannot be undone. `runsCarry`
 * is `--runs-dir`, so a suggested listing reads the same runs folder.
 */
const readImportRun = Effect.fn("migrate.readImportRun")(function* (
  runsDir: string,
  runId: string,
  runsCarry: string[],
) {
  const record = yield* readRun(runsDir, runId);
  if (!record) return yield* new UsageError({ message: noRunMessage(runsDir, runId, runsCarry) });
  if (record.kind !== "import") {
    return yield* new UsageError({
      message: `Run ${runId} is an ${record.kind} run. Only an import run can be undone.`,
      examples: [{ command: runsCommand(runsCarry), description: "Find the import run to undo" }],
    });
  }
  if (record.status === "undone") {
    return yield* new UsageError({
      message: `Run ${runId} was already undone by run ${record.undoneBy ?? "(unknown)"}.`,
    });
  }
  if ((yield* runState(runsDir, record)) === "running") {
    return yield* new UsageError({
      message: yield* inUseMessage(
        runsDir,
        runId,
        "running",
        "Wait for it to finish, then undo it.",
      ),
    });
  }
  return record;
});

/** Refuses to delete from an instance the import did not write to. */
function assertSameInstance(
  record: RunRecord,
  target: ClerkTarget,
  secretKey: string,
): Effect.Effect<void, UsageError> {
  if (record.target.instanceId === target.instanceId) return Effect.void;
  // Recorded under the key's stand-in ID while Clerk could not name the
  // instance: the same key is the same instance.
  if (record.target.instanceId === keyInstanceId(secretKey)) return Effect.void;
  // A `key_` ID is the fallback for an instance lookup that failed. It cannot
  // be compared with an `ins_` ID, so this is "unknown", not "different".
  const unconfirmed = [record.target.instanceId, target.instanceId].some(isStandInInstanceId);
  if (unconfirmed) {
    return Effect.fail(
      new UsageError({
        message:
          `Could not confirm that the resolved key addresses the instance run ${record.id} imported into: ` +
          "Clerk did not answer GET /v1/instance (often rate limiting straight after a large import). " +
          "Nothing was deleted. Try again in a minute; --verbose shows the response.",
      }),
    );
  }
  return Effect.fail(
    new UsageError({
      message:
        `Run ${record.id} imported into ${describeTarget(record.target)}, but the resolved key ` +
        `addresses ${describeTarget(target)}. Nothing was deleted.\n` +
        "Target the instance the import used with --secret-key, --app or --instance.",
    }),
  );
}

/**
 * Every user the import created, minus those an earlier undo already deleted.
 *
 * `unconfirmed` holds the source IDs whose create was in flight when the run
 * stopped: they may exist in Clerk with no ID on record.
 */
const usersToDelete = Effect.fn("migrate.usersToDelete")(function* (
  runsDir: string,
  record: RunRecord,
  openUndo: RunRecord | undefined,
) {
  const deleted = new Set<string>();
  if (openUndo) {
    for (const line of (yield* latestUserLines(runsDir, openUndo.id)).values()) {
      if (line.status === "deleted") deleted.add(line.sourceId);
    }
  }

  const users: SourceUser[] = [];
  const unconfirmed: string[] = [];
  for (const line of (yield* latestUserLines(runsDir, record.id)).values()) {
    if (deleted.has(line.sourceId)) continue;
    if (line.status === "creating") unconfirmed.push(line.sourceId);
    if (line.status !== "created" || !line.clerkId) continue;
    users.push({ sourceId: line.sourceId, clerkId: line.clerkId });
  }
  return { users, unconfirmed, alreadyDeleted: deleted.size };
});

/**
 * Reads each user back from the instance, for the preview.
 *
 * Succeeds with the users still there, and how many of them have signed in
 * since the import started — the ones whose deletion someone will notice.
 */
const inspectUsers = Effect.fn("migrate.inspectUsers")(function* (options: {
  users: SourceUser[];
  since: string;
  secretKey: string;
  schedule: ApiScheduler;
  update?: (message: string) => Effect.Effect<void>;
}) {
  const found = yield* lookupUsers({
    filter: "user_id",
    values: options.users.map((user) => user.clerkId),
    secretKey: options.secretKey,
    schedule: options.schedule,
    ...(options.update ? { update: options.update } : {}),
    label: "Checking the imported users",
  });

  const byId = new Map(found.map((user) => [user.id, user]));
  const since = Date.parse(options.since);
  const present = options.users.filter((user) => byId.has(user.clerkId));
  const gone = options.users.filter((user) => !byId.has(user.clerkId));
  /** The Clerk IDs of the users who signed in since the import. */
  const signedIn = present
    .filter((user) => {
      const lastSignIn = byId.get(user.clerkId)?.last_sign_in_at;
      return typeof lastSignIn === "number" && lastSignIn > since;
    })
    .map((user) => user.clerkId);

  return { present, gone, signedIn };
});

type UndoSummary = {
  deleted: number;
  failed: number;
  errorBreakdown: Map<string, number>;
};

/** Deletes each user, rate-limited and 429-retried exactly as the import is. */
const deleteUsers = Effect.fn("migrate.deleteUsers")(function* (options: {
  users: SourceUser[];
  secretKey: string;
  /** Undo's own scheduler, so its lookups and deletes share one rate budget. */
  schedule: ApiScheduler;
  run: Run;
  progress?: ProgressUpdate;
}) {
  const { users, secretKey, schedule, run, progress: report } = options;
  const bapi = yield* Bapi;
  const errorBreakdown = new Map<string, number>();
  let deleted = 0;
  let failed = 0;

  const progress = () =>
    Effect.suspend(() => report?.({ done: deleted + failed, ok: deleted, failed }) ?? Effect.void);

  // A failure on one user must not stop the rest: a half-undone import with
  // no record of which half is far worse than a reported failure.
  const deleteOne = Effect.fn("migrate.deleteOne")(function* (user: SourceUser) {
    const retries: string[] = [];
    const sent = yield* Effect.result(
      retryOn429(schedule(bapi.run(Clerk.deleteUser({ user_id: user.clerkId }), secretKey)), {
        // A 429 pauses every delete still queued, as on import.
        onRetry: ({ message, delaySeconds }) =>
          Effect.andThen(
            Effect.sync(() => retries.push(message)),
            schedule.pause(delaySeconds * 1000),
          ),
      }),
    );
    if (sent._tag === "Success") {
      deleted++;
      yield* run.append({
        sourceId: user.sourceId,
        clerkId: user.clerkId,
        status: "deleted",
        ...(retries.length > 0 ? { error: retries.join("; ") } : {}),
      });
    } else if (sent.failure instanceof BapiRequestError && sent.failure.status === 404) {
      // Gone already, by the dashboard or another undo: the goal is met.
      deleted++;
      yield* run.append({
        sourceId: user.sourceId,
        clerkId: user.clerkId,
        status: "deleted",
        reason: "already deleted",
      });
    } else {
      failed++;
      const { message, code } = failureOf(sent.failure);
      tallyError(errorBreakdown, message);
      yield* run.append({
        sourceId: user.sourceId,
        clerkId: user.clerkId,
        status: "failed",
        error: [message, ...retries].join("; "),
        code,
      });
    }
    yield* progress();
  });

  yield* progress();
  yield* Effect.forEach(users, deleteOne, { concurrency: "unbounded", discard: true });
  return { deleted, failed, errorBreakdown } satisfies UndoSummary;
});

const printPreview = Effect.fn("migrate.printUndoPreview")(function* (
  record: RunRecord,
  preview: UndoPreview,
) {
  const log = yield* Log;
  yield* log.blank;
  // Every user already gone: the undo only records the import as undone.
  yield* log.info(
    preview.toDelete > 0
      ? `${bold(`Will delete ${plural(preview.toDelete, "user")}`)} created by import run ${record.id}.`
      : `${bold(`Will mark import run ${record.id} undone`)}: nothing is left to delete.`,
  );
  if (preview.signedInSince > 0) {
    const who =
      preview.signedInSince === 1 ? "1 of them has" : `${preview.signedInSince} of them have`;
    yield* log.warn(
      `${who} signed in since the import. Deleting removes their accounts and sessions.`,
    );
  }
  if (preview.alreadyGone > 0) {
    yield* log.info(
      dim(
        `${plural(preview.alreadyGone, "user")} the import created ${preview.alreadyGone === 1 ? "is" : "are"} already gone.`,
      ),
    );
  }
  if (preview.alreadyDeleted > 0) {
    yield* log.info(
      dim(
        `${plural(preview.alreadyDeleted, "user")} ${preview.alreadyDeleted === 1 ? "was" : "were"} deleted by an earlier attempt.`,
      ),
    );
  }
});

/** The undo run a stop left on disk, as `runs` shows an unfinished run. */
type StoppedRun = RunRecord & { state: RunState };

/**
 * What the JSON adds to the preview: why undo stopped before deleting, or,
 * once it did, its run and result. One of these, never two.
 */
type UndoOutcome =
  | { dryRun: true }
  | { consent: "required"; includeSignedIn?: "required" }
  | { changed: true; signedInSincePreview?: number }
  | { recheckFailed: true }
  | { writeFailed: true; run: StoppedRun | null }
  | { stopped: true; run: StoppedRun | null }
  | {
      run: RunRecord;
      result: { deleted: number; failed: number; errors: { error: string; count: number }[] };
    };

/** The migrate limits from the environment, as `resolveLimits` reads them. */
const limitEnv = Effect.fn("migrate.undoLimitEnv")(function* () {
  const env: Record<string, string | undefined> = {};
  for (const name of [
    "CLERK_MIGRATE_RATE_LIMIT",
    "CLERK_MIGRATE_CONCURRENCY_LIMIT",
    "CLERK_MIGRATE_DEV_USER_LIMIT",
  ]) {
    env[name] = Option.getOrUndefined(yield* optionalEnv(name));
  }
  return env;
});

/** An error the file system raised (EACCES, ENOSPC, …), rather than the API or the user. */
const isFileSystemError = <E>(cause: Cause.Cause<E>): boolean => {
  const error = Cause.findErrorOption(cause);
  return (
    Option.isSome(error) &&
    typeof error.value === "object" &&
    error.value !== null &&
    (error.value as { _tag?: unknown })._tag === "ProjectFileError"
  );
};

/**
 * `clerk migrate undo <run-id>` as an Effect program. Succeeds with the exit
 * code a partial undo leaves the process with.
 */
export const undoProgram = Effect.fn("migrate.undo")(function* (
  runId: string,
  options: UndoOptions = {},
) {
  const log = yield* Log;
  const output = yield* Output;
  const telemetry = yield* Telemetry;
  const cwd = options.cwd ?? process.cwd();

  const runsDir = yield* resolveRunsDir(options.runsDir, { cwd });
  const runsCarry = carryFlags({ runsDir: options.runsDir });
  yield* telemetry.setStage("migrate_run_lookup");
  const record = yield* readImportRun(runsDir, runId, runsCarry);
  yield* recordMigrateSource(record.source, { custom: Boolean(record.sourceHash) });
  // Before resolution, so a failed one still names the run's instance.
  yield* recordMigrateTarget(record.target);
  const importLines = (yield* readUserLines(runsDir, record.id)).length;
  // The flags that found this run and instance, for a refusal's command, run
  // again straight away in the same shell.
  const carry = carryFlags(options);
  const undoAgain = undoCommand(record.id, carry);

  yield* telemetry.setStage("migrate_target");
  const { secretKey, target } = yield* resolveClerkTarget({
    cwd,
    ...(options.secretKey ? { secretKey: options.secretKey } : {}),
    ...(options.app ? { app: options.app } : {}),
    ...(options.instance ? { instance: options.instance } : {}),
  });
  yield* recordMigrateTarget(target);
  // After a partial undo, run later, maybe without the key exported: from the target.
  const undoLater = undoCommand(record.id, laterCarry(options.runsDir, target));
  if (!options.json) yield* printTarget(target);
  yield* assertSameInstance(record, target, secretKey);

  const { concurrencyLimit, rateLimit } = resolveLimits(secretKey, yield* limitEnv());
  const openUndo = yield* openUndoOf(runsDir, record.id);
  const undoLines = openUndo ? (yield* readUserLines(runsDir, openUndo.id)).length : 0;
  const recorded = yield* usersToDelete(runsDir, record, openUndo);

  const schedule = yield* makeApiScheduler(concurrencyLimit, rateLimit);
  const users = [
    ...recorded.users,
    ...(yield* findInFlight({
      runId: record.id,
      sourceIds: recorded.unconfirmed,
      secretKey,
      schedule,
    })),
  ];
  yield* telemetry.setStage("migrate_inspect");
  const { present, gone, signedIn } =
    users.length > 0
      ? yield* output.withUpdatingSpinner("Checking the imported users...", (update) =>
          inspectUsers({ users, since: record.startedAt, secretKey, schedule, update }),
        )
      : { present: [] as SourceUser[], gone: [] as SourceUser[], signedIn: [] as string[] };

  const preview: UndoPreview = {
    toDelete: present.length,
    signedInSince: signedIn.length,
    alreadyGone: gone.length,
    alreadyDeleted: recorded.alreadyDeleted,
  };

  if (!options.json) yield* printPreview(record, preview);

  // Consent to go ahead, for the same run and instance.
  const command = undoCommand(record.id, [
    "--yes",
    ...(preview.signedInSince > 0 ? ["--include-signed-in"] : []),
    ...carry,
    ...(options.json ? ["--json"] : []),
  ]);
  const nothingLeft = present.length === 0 && gone.length === 0;

  // After the preview, --json prints its object exactly once, whatever
  // happens: the dry run, the result, a refusal with its marker, or, for
  // anything else that stops the undo, the preview marked `writeFailed` (the
  // file system refused) or `stopped`. The reason goes to stderr as for any
  // error. `import` is the run being undone; `run` is the undo's own run, null
  // until one is written, as an import's is.
  let printed = false;
  const printJson = (extra: UndoOutcome, imported = record) =>
    Effect.suspend(() => {
      if (!options.json || printed) return Effect.void;
      printed = true;
      return log.data(
        JSON.stringify({ target, import: imported, run: null, preview, ...extra }, null, 2),
      );
    });

  if (options.dryRun) {
    yield* telemetry.setStage("migrate_dry_run");
    yield* printJson({ dryRun: true });
    if (!options.json) {
      yield* log.blank;
      const then = present.length > 0 ? "to delete them" : "to mark it undone";
      yield* log.info(dim(`Dry run: nothing was deleted. Run \`${command}\` ${then}.`));
    }
    return undefined as UndoResult;
  }

  // Rule 1: nothing is deleted without consent — `--yes`, or a yes at a
  // prompt. `--json` never prompts.
  yield* telemetry.setStage("migrate_confirm");
  if (!nothingLeft) {
    // Every user already gone: the undo only records the import as undone.
    const what =
      present.length > 0
        ? `permanently deletes ${plural(present.length, "user")}`
        : `marks run ${record.id} undone`;
    // Without a terminal, the refusal names the command `--yes` completes.
    if (!options.yes && !(yield* canPrompt(options))) {
      yield* printJson({ consent: "required" });
      return yield* new UsageError({
        message: `\`clerk migrate undo\` ${what} and needs consent. Pass --yes to confirm.`,
        examples: [
          {
            command,
            description:
              present.length > 0
                ? "Delete the users this import created"
                : `Mark run ${record.id} undone`,
          },
        ],
      });
    }
    const proceed = yield* (yield* Prompts).confirm({
      message:
        present.length > 0
          ? `Permanently delete ${plural(present.length, "user")}?`
          : `Mark run ${record.id} undone? Its users are already gone.`,
      default: false,
      answeredBy: answeredByYes(options.yes),
    });
    if (!proceed) return yield* new UserAbortError();
  }

  // Rule 2: `--yes` consents to undoing the import, not to deleting accounts
  // people have used since. That takes its own flag; a human at the prompt has
  // the warning above.
  if (options.yes && preview.signedInSince > 0 && !options.includeSignedIn) {
    // Its own marker: a script that retries with --yes would loop on exit 2.
    yield* printJson({ consent: "required", includeSignedIn: "required" });
    return yield* new UsageError({
      message:
        `${plural(preview.signedInSince, "user")} the import created ${preview.signedInSince === 1 ? "has" : "have"} signed in since, and --yes alone does not delete them. ` +
        "Pass --include-signed-in to delete them too. Nothing was deleted.",
      examples: [{ command, description: "Delete every user this import created" }],
    });
  }

  const refuseChanged = (message: string, extra: { signedInSincePreview?: number } = {}) =>
    Effect.andThen(
      printJson({ changed: true, ...extra }),
      Effect.fail(new UsageError({ message })),
    );

  // The undo's own run, once it is on disk: a stop still names it.
  let run: Run | undefined;

  const deleteAfterPreview = Effect.gen(function* () {
    // Gitignored only now, once there is consent to write a run.
    yield* resolveRunsDir(options.runsDir, { cwd, write: true });

    // Held until the import is marked undone, so a re-import cannot continue
    // the run while its users are deleted and overwrite the `undone` mark.
    const releaseImport = yield* lockRun(runsDir, record.id).pipe(
      Effect.catchTag("UsageError", (error) => refuseChanged(error.message)),
    );

    const { summary, undoRecord, importRecord, undoRun } = yield* Effect.gen(function* () {
      // Another undo that finished during the preview has already marked it.
      yield* readImportRun(runsDir, record.id, runsCarry).pipe(
        Effect.catchTag("UsageError", (error) => refuseChanged(error.message)),
      );
      // A re-import that continued the run during the preview created users
      // the preview never listed. Another undo that started or carried on an
      // undo run in the meantime changed which users are left to delete, and a
      // second undo run would split the import's deletes between the two.
      const openNow = yield* openUndoOf(runsDir, record.id);
      if (
        (yield* readUserLines(runsDir, record.id)).length !== importLines ||
        openNow?.id !== openUndo?.id ||
        (openUndo !== undefined &&
          (yield* readUserLines(runsDir, openUndo.id)).length !== undoLines)
      ) {
        return yield* refuseChanged(
          `Run ${record.id} changed while this undo was waiting, so the preview is out of date. ` +
            `Nothing was deleted. Run \`${undoAgain}\` again.`,
        );
      }

      // A user who signed in after the preview is one nobody agreed to delete:
      // --yes covered the preview's users, and so did a yes at the prompt. By
      // ID, not count: one the preview showed can leave as another signs in.
      if (present.length > 0 && !options.includeSignedIn) {
        const now = yield* inspectUsers({
          users: present,
          since: record.startedAt,
          secretKey,
          schedule,
        }).pipe(Effect.onError(() => printJson({ recheckFailed: true })));
        const seen = new Set(signedIn);
        const more = now.signedIn.filter((clerkId) => !seen.has(clerkId)).length;
        if (more > 0) {
          return yield* refuseChanged(
            `${plural(more, "more user")} the import created signed in after the preview, and nothing agreed to delete them. Nothing was deleted.\n` +
              `Run \`${undoAgain}\` again to see them, or pass --include-signed-in to delete them too.`,
            { signedInSincePreview: more },
          );
        }
      }

      const opened = openUndo
        ? yield* continueRun(runsDir, withAttempt(openUndo, target))
        : yield* startRun(runsDir, {
            kind: "undo",
            target,
            undoes: record.id,
            source: record.source,
          });
      run = opened;

      const { summary, undoRecord } = yield* Effect.gen(function* () {
        // Users the import created that are no longer there: the undo's goal for
        // them is already met, so they count as deleted without another request.
        for (const user of gone) {
          yield* opened.append({ ...user, status: "deleted", reason: "not found in the instance" });
        }

        yield* telemetry.setStage("migrate_delete");
        const summary: UndoSummary =
          present.length > 0
            ? yield* output.withProgress(
                progressDisplay({ total: present.length, verb: "deleted" }),
                (progress) =>
                  deleteUsers({ users: present, secretKey, schedule, run: opened, progress }),
              )
            : { deleted: 0, failed: 0, errorBreakdown: new Map<string, number>() };
        return { summary, undoRecord: yield* opened.finish() };
      }).pipe(
        // A Ctrl-C interrupts every delete still queued. Left unfinished, the
        // undo reads as interrupted, as an import does.
        Effect.onError(() => opened.release),
      );

      yield* telemetry.setStage("done");
      const importRecord =
        undoRecord.status === "complete"
          ? ((yield* patchRun(runsDir, record.id, {
              status: "undone",
              undoneBy: undoRecord.id,
            })) ?? record)
          : record;
      return { summary, undoRecord, importRecord, undoRun: opened };
    }).pipe(Effect.ensuring(releaseImport));

    if (options.json) {
      yield* printJson(
        {
          run: undoRecord,
          result: {
            deleted: summary.deleted,
            failed: summary.failed,
            errors: [...summary.errorBreakdown].map(([error, count]) => ({ error, count })),
          },
        },
        importRecord,
      );
    } else {
      yield* log.blank;
      yield* log.info(`${bold("Deleted:")} ${green(String(summary.deleted))}`);
      yield* log.info(`${bold("Failed:")} ${red(String(summary.failed))}`);
      for (const [error, count] of summary.errorBreakdown) {
        yield* log.info(`  ${plural(count, "user")}: ${error}`);
      }
      yield* log.blank;
      yield* log.info(dim(`Undo run ${undoRecord.id}: ${undoRun.dir}`));
      if (undoRecord.status === "complete") {
        yield* log.success(`Import run ${record.id} is undone.`);
      } else {
        yield* log.info(`Run \`${undoLater}\` again to retry the users that failed.`);
      }
    }

    if (undoRecord.status !== "complete") {
      yield* telemetry.declareSoftExitOutcome("error", "migrate_undo_incomplete");
      return { exitCode: 1 } as UndoResult;
    }
    return undefined as UndoResult;
  });

  return yield* deleteAfterPreview.pipe(
    Effect.onError((cause) =>
      Effect.gen(function* () {
        // As `runs` shows it: the record still holds the counts it opened with.
        const written: StoppedRun | null = run
          ? {
              ...(yield* withLiveCounts(runsDir, run.record())),
              state: yield* runState(runsDir, run.record()),
            }
          : null;
        yield* printJson(
          isFileSystemError(cause)
            ? { writeFailed: true, run: written }
            : { stopped: true, run: written },
        );
      }).pipe(Effect.ignore),
    ),
  );
});

/**
 * The action for `clerk migrate undo`.
 */
export async function undo(runId: string, options: UndoOptions = {}): Promise<void> {
  const result: UndoResult = await runCliEffect(undoProgram(runId, options), MainLayer);
  if (result?.exitCode) process.exitCode = result.exitCode;
}
