/**
 * The run store: the one place `clerk migrate` keeps state.
 *
 * Every import, export, and undo is a run. A run is a folder under the runs
 * directory holding:
 *
 * - `run.json` — what ran, against what, from which file, and how it ended.
 * - `users.ndjson` — one line per user outcome. The last line for a source ID
 *   wins, so a continued run appends rather than rewrites.
 * - `lock` — the PID of the process working on the run. A live PID refuses a
 *   second writer; a dead one, or a run with no `finishedAt`, means the run
 *   was interrupted.
 *
 * `runs`, `undo`, and re-runs all read or write it, so there is no second
 * record to drift out of step.
 *
 * Every write goes through the platform `FileSystem`. Appends cannot be
 * interrupted, so a run stopped with Ctrl-C still leaves a complete record of
 * everything already processed.
 */

import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { Clock, Context, Effect, FileSystem, Option, type PlatformError } from "effect";
import { CliConfig } from "../../../lib/config.ts";
import { optionalEnv } from "../../../lib/environment.ts";
import { ProjectFileError, UsageError } from "../../../lib/errors.ts";
import { Git } from "../../../lib/git.ts";
import { Log } from "../../../lib/log.ts";
import { type ImportFlags, runsCommand, undoCommand } from "./carry-flags.ts";
import { RUNS_DIR_ENV } from "./runs-dir.ts";

export type RunKind = "import" | "undo" | "export";
export type RunStatus = "running" | "complete" | "partial" | "undone";
/**
 * `creating` is written as `POST /v1/users` goes out, and stays the latest line
 * when no answer says whether the create landed (an abort, a network error, a
 * 5xx). The user may then exist in Clerk without its ID on record, so `undo`
 * and a continued run look it up by `external_id`.
 */
export type UserStatus = "creating" | "created" | "failed" | "skipped" | "deleted" | "exported";

/**
 * What a run acted on. For an import or undo, the Clerk instance. For an
 * export, the source platform, plus the Clerk instance for `export clerk`.
 */
export type RunTarget = {
  env?: string;
  appId?: string;
  appLabel?: string;
  instanceId?: string;
  instanceType?: string;
  keySource?: string;
  /** The platform an export read from. */
  platform?: string;
};

export type RunFile = { path: string; sha256: string };

/** `notSent`: users a stopped import never sent, so they have no line. */
export type RunCounts = Partial<Record<UserStatus, number>> & {
  total: number;
  notSent?: number;
  /** Created users with extra identifiers left to attach. */
  pending?: number;
};

export type RunRecord = {
  id: string;
  kind: RunKind;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  target: RunTarget;
  source?: string;
  /** Content hash of a custom source, so an edited one is a different source. */
  sourceHash?: string;
  file?: RunFile;
  /** The export run an import read its file from. */
  fromExport?: string;
  /**
   * The flags an import's latest attempt ran with, as values: a record
   * outlives the CLI that wrote it, and `importFlags` spells them for this one.
   * An earlier build wrote a `string[]`, or none; `runs <id>` offers no
   * continue for those.
   */
  flags?: ImportFlags;
  /** The source the export file named, when a custom source replaced it. */
  envelopeSource?: string;
  /**
   * A Firebase import's hash parameters, as a scrypt hash of the four (never the
   * parameters themselves): every digest it builds carries them, so a continue
   * with others is refused.
   */
  firebaseHash?: string;
  /**
   * An export the source cut short (Auth0's 1000-user ceiling): its file is
   * not everyone, so it finishes `partial` and importing it says so.
   */
  truncated?: boolean;
  /**
   * Whether an import created unverified emails and phones reserved. A
   * continue reuses it, so every user of one run is created the same way.
   */
  reserveUnverified?: boolean;
  /** The import run an undo reverses. */
  undoes?: string;
  /** The undo run that reversed this one. */
  undoneBy?: string;
  counts: RunCounts;
};

/** An extra email or phone still to attach to a created user. */
export type PendingIdentifier = { kind: "email" | "phone"; value: string; verified: boolean };

export type UserLine = {
  sourceId: string;
  clerkId?: string;
  status: UserStatus;
  /**
   * On a `created` line: the extra identifiers not yet attached. A continued
   * run attaches them; a later `created` line without it means they are done.
   */
  pending?: PendingIdentifier[];
  /**
   * On a `created` line: the extra identifiers Clerk refused once the user
   * existed, by kind and Clerk's reason. The user is imported without them.
   */
  refused?: string[];
  /**
   * On a `created` line: Clerk's reason for refusing the first phone on the
   * create, which was retried without it. The user is imported without it.
   * On a `creating` line, the retry's: a continue that adopts the user keeps it.
   */
  phoneRefused?: string;
  /** Why a user was skipped. */
  reason?: string;
  error?: string;
  /**
   * Failed: the HTTP status, or "unknown". Skipped: a machine reason,
   * NO_PASSWORD_CODE, IN_FILE_CODE, or SOURCE_SKIP_CODE.
   */
  code?: string;
  passwordDropped?: boolean;
  /**
   * On a `creating` line: the create sent this user's unverified identifiers
   * reserved. A continued run that adopts the user attaches none of them.
   */
  reserved?: boolean;
};

/** What `runs` shows for a run: its stored status, or how it stopped. */
export type RunState = RunStatus | "interrupted";

const RUN_FILE = "run.json";
export const USERS_FILE = "users.ndjson";
const LOCK_FILE = "lock";

/** A failed read or write of a run file, naming the file. */
const fileError =
  (file: string) =>
  (cause: PlatformError.PlatformError): ProjectFileError =>
    new ProjectFileError({ path: file, cause });

const isAlreadyExists = (error: PlatformError.PlatformError) =>
  error.reason._tag === "AlreadyExists";

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

// --- Location --------------------------------------------------------------

/**
 * Where the project lives, for the default runs directory.
 *
 * A profile linked by directory names it outright. One linked by git remote
 * or repository names the repository, whose root is the git toplevel. An
 * unlinked directory outside git is its own project.
 */
const projectRoot = Effect.fn("migrate.projectRoot")(function* (cwd: string) {
  const profile = yield* (yield* CliConfig).resolveProfile(cwd);
  if (Option.isSome(profile) && profile.value.resolvedVia === "directory") {
    return profile.value.path;
  }
  return Option.getOrElse(yield* (yield* Git).repoRoot(cwd), () => cwd);
});

/**
 * The runs directory: `--runs-dir`, then `CLERK_MIGRATE_DIR`, then
 * `<project root>/.clerk/migrate`.
 *
 * @param options.write - The caller is about to write a run. The default
 *   location is gitignored first, because run files carry user data.
 */
export const resolveRunsDir = Effect.fn("migrate.resolveRunsDir")(function* (
  runsDir: string | undefined,
  options: { write?: boolean; cwd: string },
) {
  const { cwd } = options;
  if (runsDir) return path.resolve(cwd, runsDir);

  const fromEnv = yield* optionalEnv(RUNS_DIR_ENV);
  if (Option.isSome(fromEnv) && fromEnv.value) return path.resolve(cwd, fromEnv.value);

  const root = yield* projectRoot(cwd);
  if (options.write) yield* (yield* Git).ensureGitignoreEntry(root, ".clerk/");
  return path.join(root, ".clerk", "migrate");
});

/** The shape of a run ID, so one can be told apart from a file path. */
export const RUN_ID_PATTERN = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

/** The folder one run lives in. */
export function runDir(runsDir: string, id: string): string {
  return path.join(runsDir, id);
}

// --- IDs and hashes --------------------------------------------------------

/** Four random hex digits, the end of a run ID. */
const randomRunSuffix = () => randomBytes(2).toString("hex");

/**
 * `YYYYMMDD-HHmmss-xxxx`, local time.
 *
 * Sorts by start time, reads as a date, and the random suffix keeps two runs
 * started in the same second apart.
 */
export function newRunId(now: Date, suffix = randomRunSuffix): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${date}-${time}-${suffix()}`;
}

/** Hex sha256 of a file's bytes. */
export const sha256File = Effect.fn("migrate.sha256File")(function* (file: string) {
  const bytes = yield* (yield* FileSystem.FileSystem)
    .readFile(file)
    .pipe(Effect.mapError(fileError(file)));
  return createHash("sha256").update(bytes).digest("hex");
});

// --- Locking ---------------------------------------------------------------

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The run's lock file. */
export function lockFile(runsDir: string, id: string): string {
  return path.join(runDir(runsDir, id), LOCK_FILE);
}

/**
 * The PID holding the run's lock, when that process is still alive.
 *
 * This process's own PID counts as stale: in a container the CLI often gets
 * the same PID every run, so a killed run's lock would otherwise read as live.
 */
export const liveLockPid = (runsDir: string, id: string) => livePidIn(lockFile(runsDir, id));

/** The live PID a lock file holds, by the same rules as {@link liveLockPid}. */
const livePidIn = Effect.fn("migrate.livePidIn")(function* (file: string) {
  const raw = yield* (yield* FileSystem.FileSystem).readFileString(file).pipe(Effect.option);
  if (Option.isNone(raw)) return undefined;
  const pid = Number(raw.value.trim());
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid && isPidAlive(pid)
    ? pid
    : undefined;
});

/**
 * Takes the run's lock. Created exclusively (`wx`), so two processes can't
 * both read "free" and both write; a stale lock is removed and taken once.
 */
const acquireLock = (runsDir: string, id: string) =>
  acquireLockFile(
    lockFile(runsDir, id),
    (holder, file) =>
      new UsageError({
        message:
          `Run ${id} is in use by another process${holder ? ` (PID ${holder})` : ""}. Wait for it to finish, then try again. ` +
          `If that process is not a migrate run, delete ${file}.`,
      }),
  );

/** Takes the lock at `file`, or fails with `refuse`'s error for its live holder. */
const acquireLockFile = Effect.fn("migrate.acquireLockFile")(function* (
  file: string,
  refuse: (holder: number | undefined, file: string) => UsageError,
) {
  const fs = yield* FileSystem.FileSystem;
  const log = yield* Log;
  // Written whole, then linked into place: the link fails on an existing lock
  // as `wx` does, but the lock never exists without its PID, which a second
  // process would read as stale and remove.
  const take = Effect.suspend(() => {
    // Random and exclusive: a name no one can plant a link at, and a crashed
    // run's leftover (same PID, in a container) never reads as a held lock.
    const whole = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    return fs.writeFileString(whole, String(process.pid), { flag: "wx", mode: 0o600 }).pipe(
      Effect.andThen(
        fs.link(whole, file).pipe(
          // A filesystem without hard links.
          Effect.catchIf(
            (error) => !isAlreadyExists(error),
            () => fs.writeFileString(file, String(process.pid), { flag: "wx", mode: 0o600 }),
          ),
          Effect.ensuring(fs.remove(whole, { force: true }).pipe(Effect.ignore)),
        ),
      ),
    );
  });

  const first = yield* Effect.result(take);
  if (first._tag === "Success") {
    yield* log.debug(`migrate: took the lock ${file}`);
    return;
  }
  if (!isAlreadyExists(first.failure)) return yield* fileError(file)(first.failure);

  // ponytail: two processes that both read the same stale lock can both
  // remove it, and the second can remove the first's new one. Clerk still
  // refuses the second create of any email, phone, or username, so the cost
  // is failed lines, not duplicate users. A lock on the reclaim would close it.
  const holder = yield* livePidIn(file);
  if (holder !== undefined) return yield* refuse(holder, file);
  yield* log.debug(`migrate: removing a stale lock (${file})`);
  yield* fs.remove(file, { force: true }).pipe(Effect.mapError(fileError(file)));
  const second = yield* Effect.result(take);
  if (second._tag === "Success") {
    yield* log.debug(`migrate: took the lock ${file}`);
    return;
  }
  // Another process took the stale lock between the remove and the write.
  if (isAlreadyExists(second.failure)) return yield* refuse(yield* livePidIn(file), file);
  return yield* fileError(file)(second.failure);
});

const releaseLock = Effect.fn("migrate.releaseLock")(function* (runsDir: string, id: string) {
  yield* (yield* Log).debug(`migrate: released run ${id}`);
  yield* (yield* FileSystem.FileSystem)
    .remove(lockFile(runsDir, id), { force: true })
    .pipe(Effect.ignore);
});

/**
 * What makes two imports the same job: the file and the instance, by its ID
 * or its key's stand-in ID. Not the source: whichever source maps the file,
 * its users are the same people.
 */
export type ImportIdentity = { sha256: string; instanceId: string };

/**
 * The lock one import of a file into an instance holds. In the
 * temp directory, as it is taken before consent, when nothing may be written
 * to the runs folder yet. Not keyed by the runs folder: two imports with
 * different `--runs-dir` values would still send the same users.
 */
export function importLockFile(identity: ImportIdentity): string {
  const key = createHash("sha256")
    .update(JSON.stringify([identity.sha256, identity.instanceId]))
    .digest("hex")
    .slice(0, 32);
  return path.join(os.tmpdir(), `clerk-migrate-import-${key}.lock`);
}

/**
 * Takes the lock for one import of this file into this instance, before
 * its checks, so no second process can pass them and start a run beside it.
 *
 * Succeeds with the effect that releases the lock; fails with a
 * {@link UsageError} when a live process holds it.
 */
export const lockImport = Effect.fn("migrate.lockImport")(function* (identity: ImportIdentity) {
  const fs = yield* FileSystem.FileSystem;
  const file = importLockFile(identity);
  yield* acquireLockFile(
    file,
    (holder) =>
      new UsageError({
        message:
          `Another process${holder ? ` (PID ${holder})` : ""} is importing this file into this instance right now. ` +
          `Wait for it to finish. If that process is not a migrate run, delete ${file}.`,
      }),
  );
  return fs.remove(file, { force: true }).pipe(Effect.ignore);
});

// --- Reading ---------------------------------------------------------------

/** One run's record, or `undefined` when the folder holds no readable run. */
export const readRun = Effect.fn("migrate.readRun")(function* (runsDir: string, id: string) {
  const log = yield* Log;
  const file = path.join(runDir(runsDir, id), RUN_FILE);
  const raw = yield* Effect.result((yield* FileSystem.FileSystem).readFileString(file));
  if (raw._tag === "Failure") {
    if (!isNotFound(raw.failure)) {
      yield* log.debug(`migrate: could not read ${file}: ${raw.failure.message}`);
    }
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw.success) as RunRecord;
    if (parsed && typeof parsed === "object" && parsed.id === id) return parsed;
    yield* log.debug(`migrate: ${file} is not run ${id}'s record`);
  } catch (error) {
    yield* log.debug(`migrate: could not read ${file}: ${String(error)}`);
  }
  return undefined;
});

/** Every line of a run's `users.ndjson`, in the order written. */
export const readUserLines = Effect.fn("migrate.readUserLines")(function* (
  runsDir: string,
  id: string,
) {
  const raw = yield* (yield* FileSystem.FileSystem)
    .readFileString(path.join(runDir(runsDir, id), USERS_FILE))
    .pipe(Effect.option);
  const lines: UserLine[] = [];
  for (const line of Option.getOrElse(raw, () => "").split("\n")) {
    if (!line.trim()) continue;
    try {
      lines.push(JSON.parse(line) as UserLine);
    } catch {
      // A line cut short by a crash mid-write. Every earlier line still counts.
    }
  }
  return lines;
});

/** Each source ID's latest outcome, in first-seen order. */
export const latestUserLines = Effect.fn("migrate.latestUserLines")(function* (
  runsDir: string,
  id: string,
) {
  const latest = new Map<string, UserLine>();
  for (const line of yield* readUserLines(runsDir, id)) latest.set(line.sourceId, line);
  return latest;
});

/**
 * How a run stands now. A run that never finished and whose process is gone
 * was interrupted, whatever its stored status says.
 */
export const runState = Effect.fn("migrate.runState")(function* (
  runsDir: string,
  record: RunRecord,
) {
  // An interrupted run that was then undone has no finish time of its own.
  if (record.finishedAt || record.status === "undone") return record.status as RunState;
  return (
    (yield* liveLockPid(runsDir, record.id)) === undefined ? "interrupted" : "running"
  ) as RunState;
});

/**
 * Counts are written when a run finishes, so an interrupted one still holds
 * its start's zeros. Those are counted from its user lines instead.
 */
export const withLiveCounts = Effect.fn("migrate.withLiveCounts")(function* (
  runsDir: string,
  record: RunRecord,
) {
  if (record.finishedAt) return record;
  return {
    ...record,
    counts: countLines((yield* latestUserLines(runsDir, record.id)).values()),
  } satisfies RunRecord;
});

/**
 * The `code` on a user `--require-password` left out. Matched rather than its
 * `reason`, which is display text a later version may reword.
 */
export const NO_PASSWORD_CODE = "no_password";

/**
 * The `code` on a user the checks skipped for the file's own data: invalid,
 * a duplicate within it, an email Clerk refuses, a malformed hash. A continue
 * reads the same file, so it skips them again.
 */
export const IN_FILE_CODE = "in_file";

/**
 * The `code` on a user its source asked to skip (an anonymous guest, a
 * soft-deleted account). Nobody means to bring them across, so they leave a
 * run `complete`, and a continue has nothing to retry for them.
 */
export const SOURCE_SKIP_CODE = "source_skip";

/**
 * Whether a continue has users to retry: one never sent, or a latest line it
 * retries. Not a `--require-password` skip, nor one for the file's own data:
 * the continue carries the flag and reads the same file, so it leaves that
 * user out again, and suggesting it would loop. A run that never
 * finished counts as having some: the users it never sent have no lines to
 * count.
 */
export function hasRetryableUsers(record: RunRecord, latest: Iterable<UserLine>): boolean {
  if (!record.finishedAt || (record.counts.notSent ?? 0) > 0) return true;
  return [...latest].some((line) =>
    line.status === "skipped"
      ? line.code !== NO_PASSWORD_CODE &&
        line.code !== IN_FILE_CODE &&
        line.code !== SOURCE_SKIP_CODE
      : line.status !== "created" || (line.pending?.length ?? 0) > 0,
  );
}

/**
 * The imports of this file with this source, newest first: the runs a
 * re-import of it chooses among, before it looks at the instance.
 */
export function importsOfFile(
  runs: RunRecord[],
  file: { sha256: string; source?: string },
): RunRecord[] {
  return runs.filter(
    (record) =>
      record.kind === "import" &&
      record.file?.sha256 === file.sha256 &&
      record.source === file.source,
  );
}

/** Every undo of this import, finished or not, newest first. */
export function undosOf(runs: RunRecord[], importId: string): RunRecord[] {
  return runs.filter((record) => record.kind === "undo" && record.undoes === importId);
}

/**
 * True when a run's users are gone: it is marked undone, or an undo of it
 * finished. `runs` is the caller's `listRuns`, when it has one already.
 */
export const undoneInFull = Effect.fn("migrate.undoneInFull")(function* (
  runsDir: string,
  record: RunRecord,
  runs?: RunRecord[],
) {
  if ((yield* runState(runsDir, record)) === "undone") return true;
  for (const undo of undosOf(runs ?? (yield* listRuns(runsDir)), record.id)) {
    if ((yield* runState(runsDir, undo)) === "complete") return true;
  }
  return false;
});

/**
 * The undo of this import that has not finished, if any. `runs` is the
 * caller's `listRuns`, when it has one already.
 */
export const openUndoOf = Effect.fn("migrate.openUndoOf")(function* (
  runsDir: string,
  importId: string,
  runs?: RunRecord[],
) {
  for (const undo of undosOf(runs ?? (yield* listRuns(runsDir)), importId)) {
    if ((yield* runState(runsDir, undo)) !== "complete") return undo;
  }
  return undefined;
});

/**
 * Why an import with an unfinished undo can't continue: some of its users are
 * gone and some are not. `carry` reaches the same runs folder and instance.
 */
export function unfinishedUndoMessage(importId: string, undoId: string, carry: string[]): string {
  return (
    `Run ${importId} has an undo that did not finish (run ${undoId}). ` +
    `Finish it with \`${undoCommand(importId, carry)}\`, or pass --new-run to import into a new run.`
  );
}

/** Why a run ID matched nothing, and the listing of that same runs folder. */
export function noRunMessage(runsDir: string, id: string, carry: string[]): string {
  return `No run \`${id}\` in ${runsDir}. Run \`${runsCommand(carry)}\` to list them.`;
}

/** Why a run another live process holds is refused, and how to clear a stale lock. */
export const inUseMessage = Effect.fn("migrate.inUseMessage")(function* (
  runsDir: string,
  id: string,
  doing: string,
  then: string,
) {
  return (
    `Run ${id} is ${doing} right now in another process (PID ${yield* liveLockPid(runsDir, id)}). ${then} ` +
    `If that process is not a migrate run, delete ${lockFile(runsDir, id)}.`
  );
});

/** Every readable run, newest first. */
export const listRuns = Effect.fn("migrate.listRuns")(function* (runsDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const log = yield* Log;
  const entries = yield* Effect.result(fs.readDirectory(runsDir));
  if (entries._tag === "Failure") {
    if (!isNotFound(entries.failure)) {
      yield* log.debug(`migrate: could not read ${runsDir}: ${entries.failure.message}`);
    }
    return [];
  }
  const records: RunRecord[] = [];
  for (const name of entries.success) {
    const info = yield* Effect.option(fs.stat(path.join(runsDir, name)));
    if (Option.isNone(info) || info.value.type !== "Directory") continue;
    const record = yield* readRun(runsDir, name);
    if (record) records.push(record);
  }
  return records.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
});

// --- Writing ---------------------------------------------------------------

const writeRecord = Effect.fn("migrate.writeRecord")(function* (
  runsDir: string,
  record: RunRecord,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = path.join(runDir(runsDir, record.id), RUN_FILE);
  // Written whole and renamed into place, so a reader never sees half a file.
  const temp = `${file}.tmp`;
  yield* fs
    .writeFileString(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    .pipe(Effect.andThen(fs.rename(temp, file)), Effect.mapError(fileError(file)));
});

/**
 * Totals by each source ID's latest status, and `pending`: the created users
 * whose extra identifiers never attached, left for a continue.
 */
export function countLines(latest: Iterable<UserLine>): RunCounts {
  const counts: RunCounts = { total: 0 };
  for (const line of latest) {
    counts.total++;
    counts[line.status] = (counts[line.status] ?? 0) + 1;
    if (line.status === "created" && (line.pending?.length ?? 0) > 0) {
      counts.pending = (counts.pending ?? 0) + 1;
    }
  }
  return counts;
}

/** A run being written by this process. */
export type Run = {
  readonly runsDir: string;
  readonly dir: string;
  /** The record as last written. */
  readonly record: () => RunRecord;
  /**
   * Appends one user outcome. Fails when the line cannot be written: a user
   * created with no record is beyond both `undo` and a re-run, so the create
   * it precedes must not go out.
   */
  append(line: UserLine): Effect.Effect<void, ProjectFileError>;
  /** Merges fields into `run.json`. */
  update(patch: Partial<RunRecord>): Effect.Effect<void, ProjectFileError>;
  /**
   * Counts the outcomes, settles the status, and releases the lock.
   *
   * `partial` when any user failed, was skipped, may not have been created,
   * was never sent (`notSent`: they have no line to count) or has identifiers
   * still pending, `complete` otherwise.
   */
  finish(options?: { notSent?: number }): Effect.Effect<RunRecord, ProjectFileError>;
  /**
   * Releases the lock and leaves the run unfinished: with no `finishedAt` and
   * no live holder, it reads as interrupted.
   */
  readonly release: Effect.Effect<void>;
};

const openRun = (
  runsDir: string,
  initial: RunRecord,
  context: Context.Context<FileSystem.FileSystem | Log>,
): Run => {
  const provide = Effect.provideContext(context);
  const fs = Context.get(context, FileSystem.FileSystem);
  const dir = runDir(runsDir, initial.id);
  const usersFile = path.join(dir, USERS_FILE);
  let record = initial;

  const update = (patch: Partial<RunRecord>) =>
    Effect.suspend(() => {
      record = { ...record, ...patch };
      return provide(writeRecord(runsDir, record));
    });

  const release = provide(releaseLock(runsDir, initial.id));

  return {
    runsDir,
    dir,
    record: () => record,
    append: (line) =>
      // Owner-only like the folder: the lines carry emails and phones.
      fs
        .writeFileString(usersFile, `${JSON.stringify(line)}\n`, { flag: "a", mode: 0o600 })
        .pipe(Effect.mapError(fileError(usersFile)), Effect.uninterruptible),
    update,
    finish: (options) =>
      Effect.gen(function* () {
        const latest = [...(yield* provide(latestUserLines(runsDir, record.id))).values()];
        const counts = countLines(latest);
        if (options?.notSent) counts.notSent = options.notSent;
        // Counted as skipped, but no reason to call the run partial.
        const sourceSkipped = latest.filter(
          (line) => line.status === "skipped" && line.code === SOURCE_SKIP_CODE,
        ).length;
        const unfinished =
          (counts.failed ?? 0) +
          (counts.skipped ?? 0) -
          sourceSkipped +
          (counts.creating ?? 0) +
          (counts.notSent ?? 0) +
          (counts.pending ?? 0);
        const now = yield* Clock.currentTimeMillis;
        yield* update({
          counts,
          status: unfinished > 0 || record.truncated ? "partial" : "complete",
          finishedAt: new Date(now).toISOString(),
        });
        yield* release;
        return record;
      }),
    release,
  };
};

export type StartRunInit = Omit<RunRecord, "id" | "status" | "startedAt" | "counts">;

/** Creates a run folder, takes its lock, and writes the first `run.json`. */
export const startRun = Effect.fn("migrate.startRun")(function* (
  runsDir: string,
  init: StartRunInit,
  suffix?: () => string,
) {
  const fs = yield* FileSystem.FileSystem;
  const now = new Date(yield* Clock.currentTimeMillis);
  // Owner-only: a run's files hold user data.
  yield* fs
    .makeDirectory(runsDir, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(fileError(runsDir)));
  // Created exclusively: two runs started in the same second share an ID one
  // time in 65,536, and must not share a folder.
  let id = newRunId(now, suffix);
  for (;;) {
    const made = yield* Effect.result(fs.makeDirectory(runDir(runsDir, id), { mode: 0o700 }));
    if (made._tag === "Success") break;
    if (!isAlreadyExists(made.failure)) return yield* fileError(runDir(runsDir, id))(made.failure);
    id = newRunId(now, suffix);
  }
  yield* acquireLock(runsDir, id);

  const record: RunRecord = {
    id,
    status: "running",
    startedAt: now.toISOString(),
    counts: { total: 0 },
    ...init,
  };
  yield* writeRecord(runsDir, record);
  yield* (yield* Log).debug(`migrate: started ${init.kind} run ${id} in ${runsDir}`);
  return openRun(runsDir, record, yield* Effect.context<FileSystem.FileSystem | Log>());
});

/**
 * A run's record with what this attempt ran with, which its later commands
 * repeat: where its key came from (never the key), and an import's flags. The
 * instance ID stays: `findResume` and `undo` key on it.
 */
export function withAttempt(record: RunRecord, live: RunTarget, flags?: ImportFlags): RunRecord {
  const { keySource, appId, appLabel } = live;
  return {
    ...record,
    target: { ...record.target, keySource, appId, appLabel },
    ...(flags ? { flags } : {}),
  };
}

/**
 * Reopens a finished or interrupted run to keep working on it. Fails with a
 * {@link UsageError} when another live process holds its lock.
 */
export const continueRun = Effect.fn("migrate.continueRun")(function* (
  runsDir: string,
  record: RunRecord,
  /**
   * How many user lines the caller planned against. The record and the lines
   * were read before the lock was taken, while a prompt may have waited: an
   * undo, or another continue, can change either in the meantime.
   */
  plannedLines?: number,
  /** The caller's runs-folder and target flags, for the command a refusal suggests. */
  carry: string[] = [],
) {
  const fs = yield* FileSystem.FileSystem;
  yield* acquireLock(runsDir, record.id);
  if (plannedLines !== undefined) {
    const fresh = yield* readRun(runsDir, record.id);
    const changed =
      !fresh ||
      fresh.status !== record.status ||
      fresh.undoneBy !== record.undoneBy ||
      (yield* readUserLines(runsDir, record.id)).length !== plannedLines;
    if (changed) {
      yield* releaseLock(runsDir, record.id);
      return yield* new UsageError({
        message:
          `Run ${record.id} changed while this import was waiting, so its plan is out of date. ` +
          "Nothing was imported. Run the command again.",
      });
    }
  }
  // Checked again under the lock, before the record says running: an undo
  // can start, and stop part-way, after the caller's own check, leaving the
  // import's status and lines as they were.
  const undoRun = record.kind === "import" ? yield* openUndoOf(runsDir, record.id) : undefined;
  if (undoRun) {
    yield* releaseLock(runsDir, record.id);
    return yield* new UsageError({
      message: unfinishedUndoMessage(record.id, undoRun.id, carry),
    });
  }
  // A crash mid-write leaves a torn last line; end it so the next append
  // starts a line of its own instead of fusing with it.
  const usersFile = path.join(runDir(runsDir, record.id), USERS_FILE);
  const written = yield* fs.readFileString(usersFile).pipe(Effect.orElseSucceed(() => ""));
  if (written && !written.endsWith("\n")) {
    yield* fs
      .writeFileString(usersFile, "\n", { flag: "a", mode: 0o600 })
      .pipe(Effect.mapError(fileError(usersFile)));
  }
  const { finishedAt: _finishedAt, ...reopened } = record;
  const running: RunRecord = { ...reopened, status: "running" };
  yield* writeRecord(runsDir, running);
  yield* (yield* Log).debug(`migrate: continuing ${record.kind} run ${record.id} in ${runsDir}`);
  return openRun(runsDir, running, yield* Effect.context<FileSystem.FileSystem | Log>());
});

/**
 * Takes a run's lock without opening it, so no other process can continue it.
 * Succeeds with the effect that releases it; fails with a {@link UsageError}
 * when another live process holds it.
 */
export const lockRun = Effect.fn("migrate.lockRun")(function* (runsDir: string, id: string) {
  yield* acquireLock(runsDir, id);
  const context = yield* Effect.context<FileSystem.FileSystem | Log>();
  return releaseLock(runsDir, id).pipe(Effect.provideContext(context));
});

/**
 * Merges fields into a run this process is not writing, such as `undoneBy`,
 * and returns what was written.
 */
export const patchRun = Effect.fn("migrate.patchRun")(function* (
  runsDir: string,
  id: string,
  patch: Partial<RunRecord>,
) {
  const record = yield* readRun(runsDir, id);
  if (!record) return undefined;
  const patched = { ...record, ...patch };
  yield* (yield* Log).debug(
    `migrate: patching run ${id} (${path.join(runDir(runsDir, id), RUN_FILE)}): ${Object.keys(patch).join(", ")}`,
  );
  yield* writeRecord(runsDir, patched);
  return patched;
});
