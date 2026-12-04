/**
 * `clerk migrate import <file|export-run-id>` — the user import itself.
 *
 * Registered as the `import` subcommand. The exported handler keeps the name
 * `run` because `import` is a reserved word.
 *
 * An import goes through the same steps every time:
 *
 * 1. Settle the file (an export run ID stands for the file that run wrote),
 *    the source (a file from `clerk migrate export` names its own), and the
 *    target instance, and print the target.
 * 2. Decide whether this continues an earlier run of the same file, source, and
 *    instance, from the run store.
 * 3. Run `checkImport()` against the real instance. `--dry-run` stops here.
 * 4. Refuse on any reject unless `--allow-partial`, then ask for consent.
 *    Nothing is written without `--yes` or a yes at the prompt.
 * 5. Import, one run line per user.
 */

import path from "node:path";
import { Effect, FileSystem, Option } from "effect";
import { bold, dim, green, red, yellow } from "../../startup/color.ts";
import { CliError, EXIT_CODE } from "../../startup/errors.ts";
import { CliConfig } from "../../lib/config.ts";
import { Credentials } from "../../lib/credentials.ts";
import { optionalEnv } from "../../lib/environment.ts";
import { AUTH_ERROR_REASON } from "../../startup/errors.ts";
import {
  AuthRequiredError,
  MigrateError,
  MissingInputFileError,
  UsageError,
  UserAbortError,
} from "../../lib/errors.ts";
import { quoteArg } from "../../lib/json-body.ts";
import { resolveKeylessTarget } from "../../lib/keyless-target.ts";
import { Log } from "../../lib/log.ts";
import { NEXT_STEPS, printAgentNextSteps } from "../../lib/next-steps.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { Output } from "../../lib/ui.ts";
import { authLoginProgram } from "../auth/login.ts";
import { linkProgram } from "../link/link.ts";
import { importUsers, splitIdentifiers } from "./import-users.ts";
import {
  carryFlags,
  importFlags,
  pickImportFlags,
  runsCommand,
  undoCommand,
} from "./lib/carry-flags.ts";
import {
  ALREADY_IMPORTED,
  APP_ID_PLACEHOLDER,
  checkImport,
  type ImportChecks,
} from "./lib/checks.ts";
import { fetchInstanceSettings, fetchUserCount } from "./lib/clerk-config.ts";
import { readEnvelope, type ExportEnvelope } from "./lib/export-file.ts";
import { WITHOUT_IDENTIFIER_WARNING, WITHOUT_PHONE_WARNING } from "./lib/failures.ts";
import {
  FIREBASE_FLAGS,
  firebaseHashConfigProblem,
  fingerprintFirebaseHashConfig,
  resolveFirebaseHashConfig,
  type FirebaseHashFlags,
} from "./lib/firebase-hash.ts";
import { resolveLimits, resolveUserLimit, type InstanceType } from "./lib/instance.ts";
import { plural } from "./lib/plural.ts";
import { progressDisplay } from "./lib/progress.ts";
import {
  continueRun,
  hasRetryableUsers,
  importsOfFile,
  IN_FILE_CODE,
  inUseMessage,
  latestUserLines,
  listRuns,
  lockImport,
  NO_PASSWORD_CODE,
  openUndoOf,
  patchRun,
  readRun,
  readUserLines,
  resolveRunsDir,
  RUN_ID_PATTERN,
  runDir,
  runState,
  sha256File,
  SOURCE_SKIP_CODE,
  startRun,
  type Run,
  type RunRecord,
  type UserLine,
  undoneInFull,
  undosOf,
  unfinishedUndoMessage,
  withAttempt,
} from "./lib/run-store.ts";
import { makeApiScheduler } from "./lib/scheduler.ts";
import { readSupabaseRows } from "./lib/supabase-providers.ts";
import {
  isClerkInstanceId,
  isStandInInstanceId,
  keyInstanceId,
  laterCarry,
  printTarget,
  resolveClerkTarget,
} from "./lib/target.ts";
import { canPrompt } from "./lib/terminal.ts";
import {
  fileExists,
  getFileType,
  loadUsersFromFile,
  resolveImportFilePath,
} from "./lib/transform.ts";
import { findInFlight } from "./lib/user-lookup.ts";
import { resolveSource } from "./sources/resolve.ts";
import { getSource, sourceKeys } from "./sources/registry.ts";
import { recordMigrateSource, recordMigrateTarget } from "./telemetry.ts";
import type { FirebaseHashConfig, ImportSummary, User } from "./types.ts";
import { promptForFile, promptForFirebaseHashConfig, promptForSource } from "./wizard.ts";

export type MigrateRunOptions = {
  /** An export file, or the ID of the export run that wrote one. */
  input?: string;
  /** A built-in source key, or the path to a source you wrote. */
  source?: string;
  /** Content hash of a custom `--source`, set once it is loaded. Not a flag. */
  sourceHash?: string;
  /** `--source` as typed, for printed commands: a custom source's path. Not a flag. */
  sourceArg?: string;
  /** The source an export file named, when a custom `--source` replaced it. Not a flag. */
  envelopeSource?: string;
  /** The file to read, once `input` is resolved. Not a flag. */
  file?: string;
  requirePassword?: boolean;
  /**
   * Import users with no legal acceptance into an instance that requires it.
   * Without it, a prompt asks; where nobody can be asked, they are rejected.
   */
  skipLegalChecks?: boolean;
  /**
   * Create the emails and phones the auth platform never verified as reserved, not
   * unverified. Without it, a prompt asks; where nobody can be asked, they
   * stay unverified.
   */
  reserveUnverified?: boolean;
  /** Check against the instance, report, and write nothing. */
  dryRun?: boolean;
  /** Import the users that pass, and record the rest as skipped. */
  allowPartial?: boolean;
  /** Start a fresh run even when an earlier one matches. */
  newRun?: boolean;
  yes?: boolean;
  json?: boolean;
  secretKey?: string;
  app?: string;
  instance?: string;
  /** Where runs are kept; overrides `CLERK_MIGRATE_DIR`. */
  runsDir?: string;
  /** The directory the command runs in. Not a flag. */
  cwd?: string;
} & FirebaseHashFlags;

/**
 * How an import ended, beyond succeeding: the exit code a dry run that would
 * be refused, or an import with failed users, leaves the process with.
 */
export type MigrateRunResult = { readonly exitCode?: 1 | 2 } | undefined;

/** How the import inside the frame ended, and the next steps it closes with. */
type FrameResult =
  | { readonly exitCode?: 1 | 2; readonly steps?: ReadonlyArray<string> }
  | undefined;

const EXAMPLE_IMPORT = {
  command: "clerk migrate import users.json --source clerk --yes",
  description: "Import a Clerk export",
};

/** The variables the limits and the Firebase parameters may come from. */
const LIMIT_ENV = [
  "CLERK_MIGRATE_RATE_LIMIT",
  "CLERK_MIGRATE_CONCURRENCY_LIMIT",
  "CLERK_MIGRATE_DEV_USER_LIMIT",
];

/** The named variables, read through the platform environment. */
const envOf = Effect.fn("migrate.envOf")(function* (names: ReadonlyArray<string>) {
  const env: Record<string, string | undefined> = {};
  for (const name of names) env[name] = Option.getOrUndefined(yield* optionalEnv(name));
  return env;
});

/**
 * A refusal a startup helper threw as a `CliError`, as the tagged error that
 * keeps its message and exit code.
 */
function refusalOf(error: unknown): UsageError | MigrateError {
  if (!(error instanceof CliError)) {
    return new MigrateError({ message: error instanceof Error ? error.message : String(error) });
  }
  const fields = { message: error.message, ...(error.docsUrl ? { docsUrl: error.docsUrl } : {}) };
  return error.exitCode === EXIT_CODE.USAGE ? new UsageError(fields) : new MigrateError(fields);
}

/**
 * Validates what a run needs before anything is read or sent.
 *
 * `--source` has already been resolved to a registered key by the time this
 * runs, custom sources included.
 *
 * Succeeds with the source key and file path, both guaranteed present.
 */
export const validateRunOptions = Effect.fn("migrate.validateRunOptions")(function* (
  options: MigrateRunOptions,
  cwd: string,
) {
  if (!options.source) {
    return yield* new UsageError({
      message: `Missing --source. Valid values: ${sourceKeys().join(", ")}, or the path to a source you wrote.`,
      examples: [EXAMPLE_IMPORT],
    });
  }
  if (!options.file) {
    return yield* new UsageError({
      message: "Missing the file to import (a JSON or CSV export, or an export run ID).",
      examples: [EXAMPLE_IMPORT],
    });
  }
  if (!(yield* fileExists(options.file, cwd))) {
    return yield* new MissingInputFileError({ file: options.file });
  }
  if (!getFileType(options.file)) {
    return yield* new UsageError({
      message: `Unsupported file type for ${options.file}. Provide a .json or .csv file.`,
    });
  }

  return { source: options.source, file: options.file };
});

/** Where a production instance's operator changes the SMS country blocklist. */
const SMS_SETTINGS_URL = "https://dashboard.clerk.com/~/customization/sms/settings";

/** Clerk's fictional email addresses and phone numbers, for development. */
const TEST_NUMBERS_URL = "https://clerk.com/docs/guides/development/testing/test-emails-and-phones";

/**
 * What the API's error messages leave out: whether the operator can do
 * something about them, and where.
 *
 * Both of these read as account-level restrictions and are not. Blocked
 * countries are a per-instance SMS blocklist that development instances are
 * created with far more of, and the user limit is a development-instance quota
 * that production does not have by default — so "contact support", which both
 * messages point at, is the wrong first move for most readers.
 *
 * @returns One note per recognized error family, empty when none apply.
 */
export function explainErrors(errors: Iterable<string>, instanceType: InstanceType): string[] {
  const all = [...errors];
  const notes: string[] = [];

  if (all.some((error) => error.includes("Phone numbers from this country"))) {
    notes.push(
      instanceType === "dev"
        ? `Development instances block SMS to most countries by default — this is not a limit on your account. ` +
            `Use Clerk's test phone numbers while developing (${TEST_NUMBERS_URL}), and contact support only if ` +
            `you need real numbers in a specific country before going to production.`
        : `Unblock the countries you need under SMS settings in the Dashboard (${SMS_SETTINGS_URL}). ` +
            `Plans without SMS support cannot remove them; contact support if the setting is refused.`,
    );
  }

  // Only a development instance has a user limit; Clerk sets none on production.
  if (
    instanceType === "dev" &&
    all.some((error) => /You have reached your limit of \d+ users/.test(error))
  ) {
    notes.push(
      `The user limit is a development-instance quota. Import into a production ` +
        `instance to bring everyone across, or contact support to raise this instance's limit.`,
    );
  }

  return notes;
}

/** Every message a summary groups, for {@link explainErrors}. */
function explainedErrors(summary: ImportSummary): string[] {
  return [
    ...summary.errorBreakdown.keys(),
    ...summary.droppedPhones.keys(),
    ...summary.droppedIdentifiers.keys(),
  ];
}

// --- Settling the file, source, and target ----------------------------------

/**
 * Makes sure there is somewhere to import *into* before anything else happens.
 *
 * Without this the first complaint comes from deep inside the secret-key chain,
 * which resolves the linked profile before it ever asks for a token — so a
 * signed-out operator in an unlinked directory is told to `clerk link`, a
 * command that will only turn around and ask them to sign in.
 *
 * A human gets the same sign-in-then-link flow `clerk link` already runs. An
 * agent cannot answer a browser login or an application picker, so it gets the
 * error naming whichever half is missing.
 */
const ensureImportTarget = Effect.fn("migrate.ensureImportTarget")(function* (
  options: MigrateRunOptions,
  cwd: string,
) {
  // A secret key names the destination instance on its own, with no account
  // and no linked directory involved — mirroring resolveBapiSecretKey, which
  // takes `--app` over an exported CLERK_SECRET_KEY.
  if (options.secretKey) return;
  const envKey = yield* optionalEnv("CLERK_SECRET_KEY");
  if (!options.app && Option.isSome(envKey) && envKey.value) return;
  // `--app` names it too, but resolves its key through the Platform API, which
  // needs an account: it goes through the sign-in below, though not the link.
  // An unclaimed accountless application keeps its only secret key on disk.
  if (
    !options.app &&
    Option.isSome(yield* resolveKeylessTarget({ instance: options.instance, cwd }))
  ) {
    return;
  }

  const log = yield* Log;
  const interactive = yield* canPrompt(options);

  if (!(yield* (yield* Credentials).hasAccountCredentials)) {
    if (!interactive) {
      return yield* new AuthRequiredError({
        reason: AUTH_ERROR_REASON.NOT_LOGGED_IN,
        message:
          "Not logged in, so there is no Clerk instance to import into. Run `clerk auth login`, then `clerk link`.",
        examples: [
          { command: "clerk auth login", description: "Sign in, then re-run the import" },
          {
            command:
              "clerk migrate import users.json --source clerk --yes --secret-key sk_test_...",
            description: "Import without signing in",
          },
        ],
      });
    }
    yield* log.info("Not logged in. Signing in first...");
    yield* authLoginProgram({ showNextSteps: false });
  }

  // Left to the secret-key chain when non-interactive: its `not_linked` error
  // is the one every other command raises, and there is nothing to add to it.
  if (interactive && !options.app && Option.isNone(yield* (yield* CliConfig).resolveProfile(cwd))) {
    yield* log.info("This directory isn't linked to a Clerk application. Linking one first...");
    yield* linkProgram({ skipIfLinked: true, cwd });
  }
});

/** The file an import reads, and what an export run said about it. */
type ResolvedInput = {
  file: string;
  fromExport?: string;
  exportSha256?: string;
  /** The instance an export run read its users from. */
  exportInstanceId?: string;
  /** The export run's source cut it short, so its file is not every user. */
  exportTruncated?: true;
};

/** The envelope in a file, read through the platform filesystem, when it has one. */
const readEnvelopeAt = Effect.fn("migrate.readEnvelopeAt")(function* (filePath: string) {
  if (!filePath.toLowerCase().endsWith(".json")) return undefined;
  const text = yield* (yield* FileSystem.FileSystem).readFileString(filePath).pipe(Effect.option);
  return Option.isSome(text) ? readEnvelope(filePath, text.value) : undefined;
});

/** A file the import read changed before it finished reading it. */
const changedFile = (file: string) =>
  new UsageError({
    message:
      `${quoteArg(file)} changed while it was being imported. Nothing was imported. ` +
      "Run the import again once nothing else is writing to it.",
  });

/** The file an export run wrote changed after the run recorded it. */
const changedExport = (runId: string, file: string) =>
  new UsageError({
    message:
      `The file run ${runId} wrote, ${quoteArg(file)}, has changed since it was exported. Nothing was imported. ` +
      "Import it by its path if you mean its current contents, or export again.",
  });

/**
 * Settles which file to read. The argument may name the export run that wrote
 * the file; a human who gave none is asked for a path.
 */
const resolveInput = Effect.fn("migrate.resolveInput")(function* (
  options: MigrateRunOptions,
  cwd: string,
) {
  const value = options.input;
  if (!value) {
    if (!(yield* canPrompt(options))) {
      return yield* new UsageError({
        message:
          "`clerk migrate import` needs the file to import, or the export run that wrote it, and cannot prompt here.",
        examples: [
          {
            command: "clerk migrate import 20260929-141502-a1b2 --yes",
            description: "Import what an export run wrote",
          },
          {
            command: "clerk migrate import users.json --source clerk --yes",
            description: "Import a file",
          },
        ],
      });
    }
    return { file: yield* promptForFile(cwd) } as ResolvedInput;
  }
  if (!RUN_ID_PATTERN.test(value) || (yield* fileExists(value, cwd))) {
    return { file: value } as ResolvedInput;
  }

  const runsDir = yield* resolveRunsDir(options.runsDir, { cwd });
  const record = yield* readRun(runsDir, value);
  if (!record) {
    return yield* new UsageError({
      message: `No run \`${value}\` in ${runsDir}. Run \`clerk migrate runs\` to list them.`,
    });
  }
  if (record.kind !== "export") {
    return yield* new UsageError({
      message: `Run ${value} is an ${record.kind} run, which has no file to import. Name an export run, or a file.`,
    });
  }
  if (!record.file) {
    return yield* new UsageError({
      message: `Export run ${value} never wrote its file: it was interrupted, or the write failed. Run the export again.`,
    });
  }
  // `--output` can point a later export, or an edit, at the same path. The run
  // ID has to still mean the file that run wrote, not whatever is there now.
  const { path: file, sha256 } = record.file;
  if (!(yield* fileExists(file, cwd))) {
    return yield* new UsageError({
      message: `The file run ${value} wrote, ${quoteArg(file)}, is gone. Export again, or import a file by its path.`,
    });
  }
  const filePath = resolveImportFilePath(file, cwd);
  if (
    (yield* sha256File(filePath)) !== sha256 ||
    (yield* readEnvelopeAt(filePath))?.runId !== record.id
  ) {
    return yield* changedExport(value, file);
  }
  // Carried on, so the file is checked again where the users are read: another
  // export can still overwrite the path after this.
  return {
    file,
    fromExport: record.id,
    exportSha256: sha256,
    ...(record.target.instanceId ? { exportInstanceId: record.target.instanceId } : {}),
    ...(record.truncated ? { exportTruncated: true as const } : {}),
  } as ResolvedInput;
});

/**
 * Resolves `--source` to a registered key, loading a custom source from its
 * path so the rest of the run treats it exactly like a built-in. Fails with a
 * usage error for an unknown key.
 */
const applySource = Effect.fn("migrate.applySource")(function* (
  options: MigrateRunOptions,
  cwd: string,
) {
  if (!options.source) return options;
  const resolved = yield* resolveSource(options.source, { cwd });
  if (resolved.path && !options.json) {
    yield* (yield* Log).info(`Loaded the \`${resolved.key}\` source from ${options.source}.`);
  }
  return {
    ...options,
    source: resolved.key,
    sourceArg: options.source,
    ...(resolved.hash ? { sourceHash: resolved.hash } : {}),
  } as MigrateRunOptions;
});

/**
 * The source an export file names for itself, checked against the one the
 * flags name. A source you wrote replaces it: it reads the same users, in the
 * platform's own shape, and maps them as it says.
 *
 * Fails with a usage error when two built-in sources disagree: importing an
 * Auth0 export through the Supabase mapping would create users with the wrong
 * fields.
 */
const applyEnvelope = Effect.fn("migrate.applyEnvelope")(function* (
  options: MigrateRunOptions,
  envelope: ExportEnvelope | undefined,
) {
  if (!envelope) return options;
  // A built-in name is a claim about where the file came from, and a wrong
  // one is a mistake. A path is a choice to map it differently, say to bring
  // across fields the built-in mapping leaves out.
  if (options.sourceHash) {
    if (!options.json) {
      yield* (yield* Log).info(
        `Mapping this ${envelope.source} export with ${options.sourceArg}, in place of the built-in \`${envelope.source}\` source.`,
      );
    }
    return { ...options, envelopeSource: envelope.source } as MigrateRunOptions;
  }
  if (options.source && options.source !== envelope.source) {
    return yield* new UsageError({
      message:
        `The file was exported from ${envelope.source}, but --source names ${options.source}. ` +
        "Drop --source: the file already says where it came from. To map its users differently, pass the path to a source you wrote.",
    });
  }
  // `--source` goes through the registry; the file's own word must too, or a
  // file from a newer CLI fails late, inside the import, with no list.
  if (!sourceKeys().includes(envelope.source)) {
    return yield* new UsageError({
      message:
        `The file says it was exported from "${envelope.source}", which this version of the CLI does not know. ` +
        `Valid sources: ${sourceKeys().join(", ")}.`,
    });
  }
  return { ...options, source: envelope.source } as MigrateRunOptions;
});

// --- Continuing an earlier run ---------------------------------------------

/** What identifies an import's earlier runs: the file and the instance. */
type FileAndInstance = { sha256: string; instanceId: string; keyInstanceId?: string };

/**
 * An import of this file into this instance, by its ID or its key's stand-in
 * ID, under any source. Whichever source maps them, its users are the same
 * people, so another source's run, or another version of one, holds them too.
 */
function sameFileAndInstance(record: RunRecord, match: FileAndInstance): boolean {
  return (
    record.kind === "import" &&
    record.file?.sha256 === match.sha256 &&
    (record.target.instanceId === match.instanceId ||
      record.target.instanceId === match.keyInstanceId)
  );
}

/**
 * Refuses while another process is importing this file, with this source key,
 * into this instance. Checked before any resume matching, and under
 * --new-run too: an edited custom source (another `sourceHash`) or a new run
 * would otherwise send the same external IDs alongside it.
 */
const assertNoActiveImport = Effect.fn("migrate.assertNoActiveImport")(function* (
  runsDir: string,
  match: FileAndInstance,
) {
  for (const record of yield* listRuns(runsDir)) {
    if (!sameFileAndInstance(record, match)) continue;
    if ((yield* runState(runsDir, record)) !== "running") continue;
    return yield* new UsageError({
      message: yield* inUseMessage(
        runsDir,
        record.id,
        "importing this file",
        "Wait for it to finish.",
      ),
    });
  }
});

/** How this import relates to earlier runs of the same file, source, and instance. */
type ResumeCase =
  | { kind: "new" }
  | { kind: "continue"; record: RunRecord; because: "interrupted" | "partial" }
  | { kind: "complete"; record: RunRecord };

/** What {@link findResume} matches an earlier run on. */
type ResumeMatch = {
  sha256: string;
  source: string;
  sourceHash?: string;
  instanceId: string;
  /** The key's stand-in ID, for a run recorded while Clerk could not name the instance. */
  keyInstanceId: string;
};

/**
 * Finds the latest import run of this file (by sha256), this source (and a
 * custom source's hash), and this instance, and decides what a re-run does:
 *
 * - none, or undone: a new run
 * - interrupted: continue it, skipping the users it created
 * - partial: continue it, retrying the users it didn't finish
 * - complete: nothing; the file is already in
 *
 * Fails with a usage error when that run is still running in another process,
 * or has an undo that never finished: some of its users are gone and some are
 * not, so neither continuing it nor starting over is safe. Also when Clerk did
 * not confirm the instance and a run of this file names a real one, or when
 * the latest run of this file was made with an earlier version of a custom
 * source and was not undone.
 */
const findResume = Effect.fn("migrate.findResume")(function* (
  runsDir: string,
  match: ResumeMatch,
  /** The import's runs-folder and target flags, for the command a refusal suggests. */
  carry: string[],
) {
  const runs = yield* listRuns(runsDir);
  // Only a run of this same source, and the same version of a custom one,
  // is continued.
  const latest = importsOfFile(runs, match).find(
    (record) => sameFileAndInstance(record, match) && record.sourceHash === match.sourceHash,
  );
  // An undone exact match starts a new run, so it checks the others too.
  if (!latest || (yield* undoneInFull(runsDir, latest, runs))) {
    // Another source's run of this file, or an earlier version of this one,
    // sent the same users: starting over beside it would reject every user it
    // created and leave it unfinished, so that takes --new-run. Any such run
    // not undone, not just the newest: an older interrupted run behind a
    // newer undone one still holds its users.
    let earlier: RunRecord | undefined;
    for (const record of runs) {
      if (!sameFileAndInstance(record, match)) continue;
      if (yield* undoneInFull(runsDir, record, runs)) continue;
      earlier = record;
      break;
    }
    if (earlier) {
      const how =
        earlier.source !== match.source
          ? `with the \`${earlier.source}\` source`
          : earlier.sourceHash !== match.sourceHash
            ? "with an earlier version of this source"
            : "too, and was not undone";
      return yield* new UsageError({
        message:
          `Run ${earlier.id} imported this file into this instance ${how}, so the users it created would come back as conflicts. Nothing was imported.\n` +
          `Pass --new-run to start a new run beside it, or undo it first with \`${undoCommand(earlier.id, carry)}\`.`,
      });
    }
    // Clerk did not name the instance (GET /v1/instance failed), so a run of
    // this file recorded under a real ID can be neither matched nor ruled out.
    // Starting over would reject every user it created and leave it unfinished.
    if (isStandInInstanceId(match.instanceId)) {
      for (const record of runs) {
        if (record.kind !== "import" || record.file?.sha256 !== match.sha256) continue;
        if (!isClerkInstanceId(record.target.instanceId)) continue;
        // An undone run holds no users, so starting over beside it is safe.
        if (yield* undoneInFull(runsDir, record, runs)) continue;
        return yield* new UsageError({
          message:
            `Clerk did not confirm which instance this key addresses, so this import cannot tell whether run ${record.id} is for it. ` +
            "Nothing was imported. Try again, or pass --new-run to start a new run.",
        });
      }
    }
    return { kind: "new" } as ResumeCase;
  }

  const state = yield* runState(runsDir, latest);
  if (state === "running") {
    return yield* new UsageError({
      message: yield* inUseMessage(
        runsDir,
        latest.id,
        "importing this file",
        "Wait for it to finish.",
      ),
    });
  }
  if (state === "undone") return { kind: "new" } as ResumeCase;

  const openUndo = yield* openUndoOf(runsDir, latest.id, runs);
  if (openUndo) {
    return yield* new UsageError({ message: unfinishedUndoMessage(latest.id, openUndo.id, carry) });
  }
  // Undone in full, though the import run was never marked so.
  if (undosOf(runs, latest.id).length > 0) return { kind: "new" } as ResumeCase;

  if (state === "complete") return { kind: "complete", record: latest } as ResumeCase;
  return {
    kind: "continue",
    record: latest,
    because: state === "interrupted" ? "interrupted" : "partial",
  } as ResumeCase;
});

// --- Reporting -------------------------------------------------------------

/** How many rejected source IDs to name per reason before summing the rest. */
const REJECT_SAMPLE = 5;

/** Whether a fix command names the app with {@link APP_ID_PLACEHOLDER}. */
function hasAppIdPlaceholder(checks: ImportChecks): boolean {
  return checks.fixes.some((fix) => fix.command?.includes(` --app ${APP_ID_PLACEHOLDER} `));
}

const printChecks = Effect.fn("migrate.printChecks")(function* (checks: ImportChecks) {
  const log = yield* Log;
  yield* log.blank;
  yield* log.info(bold("Checks"));
  yield* log.info(`  ${plural(checks.total, "user")} checked`);

  if (checks.rejects.length > 0) {
    yield* log.info(`  ${red("✗")} ${red(`${plural(checks.rejects.length, "user")} rejected`)}`);
    for (const { reason, count } of checks.rejectReasons) {
      const ids = checks.rejects
        .filter((reject) => reject.reason === reason)
        .map((reject) =>
          reject.keptSourceId
            ? `${reject.sourceId} (kept: ${reject.keptSourceId})`
            : reject.sourceId,
        );
      const sample = ids.slice(0, REJECT_SAMPLE).join(", ");
      const more = ids.length > REJECT_SAMPLE ? `, and ${ids.length - REJECT_SAMPLE} more` : "";
      yield* log.info(`      ${count}: ${reason}`);
      yield* log.info(`         ${dim(sample + more)}`);
    }
  }

  if (checks.skipped.length > 0) {
    yield* log.info(
      `  ${dim("-")} ${plural(checks.skipped.length, "user")} skipped, as the source asked`,
    );
    for (const { reason, count } of checks.skippedReasons) {
      yield* log.info(`      ${count}: ${dim(reason)}`);
    }
  }

  if (checks.warnings.length > 0) {
    yield* log.info(`  ${yellow("⚠")} ${yellow("Imported, but not everything comes across")}`);
    for (const warning of checks.warnings) yield* log.info(`      ${dim(warning)}`);
  }

  yield* log.info(
    `  ${green("✓")} ${green(`${plural(checks.importable.length, "user")} to import`)}`,
  );

  if (checks.settingsUnavailable) {
    yield* log.info(
      `  ${yellow("!")} ${dim("Could not read this instance's settings, so required fields were not checked.")}`,
    );
  }

  if (checks.fixes.length > 0) {
    yield* log.blank;
    yield* log.info(bold("Or change the instance instead"));
    for (const fix of checks.fixes) {
      yield* log.info(`  ${fix.label}`);
      yield* log.info(dim(`    ${fix.command ?? fix.url}`));
    }
    // A key names no app, so the commands carry a placeholder to fill in.
    if (hasAppIdPlaceholder(checks)) {
      yield* log.info(
        dim(`  Replace ${APP_ID_PLACEHOLDER} with the app's ID: \`clerk apps list\` shows it.`),
      );
    }
  }
});

function checksJson(checks: ImportChecks) {
  return {
    total: checks.total,
    importable: checks.importable.length,
    rejects: checks.rejects,
    rejectReasons: checks.rejectReasons,
    skipped: checks.skipped,
    skippedReasons: checks.skippedReasons,
    warnings: checks.warnings,
    fixes: checks.fixes,
    ...(hasAppIdPlaceholder(checks)
      ? { placeholders: { [APP_ID_PLACEHOLDER]: "the app's ID: `clerk apps list` shows it" } }
      : {}),
    ...(checks.quota ? { quota: checks.quota } : {}),
    settingsUnavailable: checks.settingsUnavailable,
  };
}

/**
 * What a continue does with the users the run already imported: most are left
 * alone, and those with identifiers still pending get them attached.
 */
function continuedUsers(imported: number, attaching: number): string {
  const leftAlone = imported - attaching;
  const parts = [
    ...(leftAlone > 0 || attaching === 0
      ? [
          `${plural(leftAlone, "user")} already imported ${leftAlone === 1 ? "is" : "are"} left alone`,
        ]
      : []),
    ...(attaching > 0
      ? [
          `${plural(attaching, "user")} already imported ${attaching === 1 ? "gets" : "get"} the identifiers left to attach`,
        ]
      : []),
  ];
  return parts.join(", and ");
}

function formatSummary(
  summary: ImportSummary,
  skipped: number,
  record: RunRecord,
  instanceType: InstanceType,
): string[] {
  const lines = [
    `${green("Imported:")} ${summary.successful}`,
    // Imported by the run's earlier attempt, so not counted again above.
    ...(summary.attached > 0 ? [`${green("Finished attaching:")} ${summary.attached}`] : []),
    `${red("Failed:")} ${summary.failed}`,
  ];
  // No answer, so Clerk may hold them: a continue checks.
  if (summary.unconfirmed > 0) lines.push(`${yellow("Not confirmed:")} ${summary.unconfirmed}`);
  if (skipped > 0) lines.push(`${yellow("Skipped:")} ${skipped}`);
  // The user quota stopped the run: these go out on a re-run.
  if (summary.notSent > 0) lines.push(`${yellow("Not sent:")} ${summary.notSent}`);
  // Created, but an email or phone did not attach: a re-run attaches it.
  const pending = record.counts.pending ?? 0;
  if (pending > 0) {
    lines.push(`${yellow("Identifiers left to attach:")} ${plural(pending, "user")}`);
  }
  // Printed here, after the progress bar, which would redraw over it mid-run.
  if (summary.stopReason) {
    lines.push(
      "",
      yellow(
        "No more users were sent. Once the limit is raised, run the import again to send them.",
      ),
    );
  }

  if (summary.errorBreakdown.size > 0) {
    lines.push("", bold("Error breakdown:"));
    for (const [error, count] of summary.errorBreakdown) {
      lines.push(`  ${plural(count, "user")}: ${error}`);
    }
  }
  // Imported, so not failures, but the phone is gone: say so, and why.
  if (summary.droppedPhones.size > 0) {
    lines.push("", bold("Imported without their phone:"));
    for (const [reason, count] of summary.droppedPhones) {
      lines.push(`  ${plural(count, "user")}: ${reason}`);
    }
  }
  // The same for an extra email or phone Clerk refused once the user existed.
  if (summary.droppedIdentifiers.size > 0) {
    lines.push("", bold("Imported without an email or phone Clerk refused:"));
    for (const [reason, count] of summary.droppedIdentifiers) {
      lines.push(`  ${plural(count, "user")}: ${reason}`);
    }
  }
  for (const note of explainErrors(explainedErrors(summary), instanceType)) lines.push("", note);
  return lines;
}

/**
 * Once every user is in, the files that hold them are only a liability: the
 * export carries user data and password hashes, and the run is only needed
 * for `undo`.
 */
export const cleanupLines = Effect.fn("migrate.cleanupLines")(function* (
  runsDir: string,
  record: RunRecord,
) {
  const lines: string[] = [];
  if (record.fromExport) {
    const exportDir = runDir(runsDir, record.fromExport);
    // `export --output` writes the file outside the run folder, and deleting
    // the folder alone would leave the password hashes on disk. The export
    // run's own record says where: this run may have started from a copy,
    // and kept the copy's path when continued by the export's ID.
    const exportFile = (yield* readRun(runsDir, record.fromExport))?.file?.path;
    const importFile = record.file?.path;
    const outside = (file: string | undefined): file is string => {
      if (!file) return false;
      // On Windows a file on another drive comes back absolute, not as `..`.
      const relative = path.relative(exportDir, file);
      return path.isAbsolute(relative) || relative.startsWith("..");
    };
    lines.push(
      `The export in run ${record.fromExport} holds your users' data. Once you have checked the import, delete it:`,
      dim(`  rm -rf ${quoteArg(exportDir)}`),
      ...(outside(exportFile) ? [dim(`  rm ${quoteArg(exportFile)}`)] : []),
    );
    if (importFile !== exportFile && outside(importFile)) {
      lines.push(
        "The file this import read holds the same data:",
        dim(`  rm ${quoteArg(importFile)}`),
      );
    }
  }
  lines.push(
    `Keep run ${record.id} while you might still undo it. After that:`,
    dim(`  rm -rf ${quoteArg(runDir(runsDir, record.id))}`),
  );
  return lines;
});

// --- The import ------------------------------------------------------------

/**
 * The exact command that would carry on from here. The consent and refusal
 * messages, run straight away, use the live flags; the retry step after a run,
 * run later, passes `carry` built from the run's target. Every value is
 * shell-quoted; secrets are placeholders.
 */
function commandFor(
  options: MigrateRunOptions,
  fromExport: string | undefined,
  extra: string[],
  /** The target and runs-folder flags; a command for later passes the run's. */
  carry = carryFlags(options),
) {
  const input = fromExport ?? options.input ?? options.file ?? "<file>";
  const parts = ["clerk migrate import", quoteArg(input)];
  const source = options.sourceArg ?? options.source;
  // An export names its own source, unless a source you wrote replaced it.
  if ((!fromExport || options.envelopeSource) && source) parts.push("--source", quoteArg(source));
  if (options.newRun) parts.push("--new-run");
  parts.push(...importFlags(options));
  if (options.reserveUnverified) parts.push("--reserve-unverified");
  // Names, not `<…>`: pasted as is, a shell reads `<key>` as a redirect.
  if (options.firebaseSignerKey) parts.push("--firebase-signer-key", "SIGNER_KEY");
  if (options.firebaseSaltSeparator !== undefined) {
    parts.push("--firebase-salt-separator", "SALT_SEPARATOR");
  }
  if (options.firebaseRounds) parts.push("--firebase-rounds", "ROUNDS");
  if (options.firebaseMemCost) parts.push("--firebase-mem-cost", "MEM_COST");
  parts.push(...carry);
  if (options.json) parts.push("--json");
  return [...parts, ...extra].join(" ");
}

/**
 * Why the checks refused, in the error itself: an agent may read only that,
 * not the report above it.
 */
function rejectSummary(checks: ImportChecks, json = false): string {
  const [top, ...rest] = checks.rejectReasons.toSorted((a, b) => b.count - a.count);
  if (!top) return "";
  const why =
    rest.length === 0
      ? `Reason: ${top.reason}.`
      : `Most common reason (${top.count}): ${top.reason}; and ${plural(rest.length, "other reason")}.`;
  return ` ${why}${json ? " See `checks.rejects` for each user." : ""}`;
}

/**
 * The earlier import run into this instance, of any source, that created the
 * users the checks reject as already there: how many of them, and whether it
 * ran this same file. Fixing a skipped row changes the file, and the changed
 * file's run meets them; so does the same file run with `--new-run`.
 */
const earlierRunHolding = Effect.fn("migrate.earlierRunHolding")(function* (
  runsDir: string,
  instanceId: string,
  checks: ImportChecks,
  sha256: string,
) {
  const already = new Set(
    checks.rejects.filter((reject) => reject.reason === ALREADY_IMPORTED).map((r) => r.sourceId),
  );
  if (already.size === 0) return undefined;
  for (const record of yield* listRuns(runsDir)) {
    // Any source: findResume and the import lock match on file and instance.
    if (record.kind !== "import" || record.target.instanceId !== instanceId) continue;
    if ((yield* runState(runsDir, record)) === "undone") continue;
    let count = 0;
    for (const line of (yield* latestUserLines(runsDir, record.id)).values()) {
      if (line.status === "created" && already.has(line.sourceId)) count++;
    }
    if (count > 0) return { id: record.id, count, sameFile: record.file?.sha256 === sha256 };
  }
  return undefined;
});

/**
 * The run the same import without `--new-run` would continue, when that is
 * run `id` and it would import someone: `findResume` has to pick it, and it
 * has to hold a user the continue retries. A `--require-password` skip is one
 * when this import drops the flag.
 */
const continuesWithoutNewRun = Effect.fn("migrate.continuesWithoutNewRun")(function* (
  runsDir: string,
  match: ResumeMatch,
  carry: string[],
  id: string,
  requirePassword: boolean | undefined,
) {
  // It would refuse: see findResume's failures.
  const found = yield* Effect.result(findResume(runsDir, match, carry));
  if (found._tag === "Failure") return undefined;
  const resume = found.success;
  if (resume.kind !== "continue" || resume.record.id !== id) return undefined;
  const lines = [...(yield* latestUserLines(runsDir, id)).values()];
  const retries =
    hasRetryableUsers(resume.record, lines) ||
    (!requirePassword &&
      lines.some((line) => line.status === "skipped" && line.code === NO_PASSWORD_CODE));
  return retries ? resume.record : undefined;
});

/**
 * A continued run, linked to the export run it now reads from: one started
 * by path and continued by export run ID would otherwise lack the link, and
 * the cleanup would not name the export holding the users' data.
 */
const continueWithExport = Effect.fn("migrate.continueWithExport")(function* (
  run: Run,
  fromExport: string | undefined,
) {
  if (fromExport && run.record().fromExport !== fromExport) yield* run.update({ fromExport });
  return run;
});

/**
 * Records the checks' rejects, and the users their source skipped, as skipped
 * users, so the run says who they were. The checks never reject an adopted
 * user: it is created already.
 */
const recordRejects = Effect.fn("migrate.recordRejects")(function* (
  run: Run,
  checks: ImportChecks,
) {
  for (const { sourceId, reason, keptSourceId, inFile } of checks.rejects) {
    yield* run.append({
      sourceId,
      status: "skipped",
      reason: keptSourceId ? `${reason} (kept: ${keptSourceId})` : reason,
      ...(inFile ? { code: IN_FILE_CODE } : {}),
    });
  }
  for (const { sourceId, reason } of checks.skipped) {
    yield* run.append({ sourceId, status: "skipped", reason, code: SOURCE_SKIP_CODE });
  }
});

/** The import's identity locks, taken part-way through and released when it ends. */
type ImportLock = { releases: Effect.Effect<void>[] };

/** What the import settled before its frame opened. */
type Settled = {
  source: string;
  file: string;
  cwd: string;
  input: ResolvedInput;
  /** The platform the file came from. */
  platform: string;
  /** The revision the import must read throughout. */
  expectedSha256: string | undefined;
  /** The flags every suggested command needs to reach this runs folder and instance. */
  carry: string[];
  firebaseHashConfig: FirebaseHashConfig | undefined;
  lock: ImportLock;
};

/**
 * The import inside its frame: settle the target and the run it continues,
 * load and check the users, then, with consent, write them.
 */
const importInFrame = Effect.fn("migrate.importInFrame")(function* (
  initialOptions: MigrateRunOptions,
  settled: Settled,
) {
  const { source, file, cwd, input, platform, expectedSha256, carry, firebaseHashConfig, lock } =
    settled;
  let options = initialOptions;
  const log = yield* Log;
  const output = yield* Output;
  const telemetry = yield* Telemetry;
  const changed = (filePath: string) =>
    input.fromExport ? changedExport(input.fromExport, filePath) : changedFile(filePath);

  yield* telemetry.setStage("migrate_target");
  const { secretKey, target, maxAllowedUsers } = yield* resolveClerkTarget({
    cwd,
    ...(options.secretKey ? { secretKey: options.secretKey } : {}),
    ...(options.app ? { app: options.app } : {}),
    ...(options.instance ? { instance: options.instance } : {}),
  });
  yield* recordMigrateTarget(target);
  yield* telemetry.setStage("migrate_resume");
  if (!options.json) yield* printTarget(target);
  // Every user is already here, so each would be refused as a duplicate.
  if (input.exportInstanceId && input.exportInstanceId === target.instanceId) {
    return yield* new UsageError({
      message:
        `Run ${input.fromExport} exported this instance's own users, so importing it here would put them back where they came from. Nothing was imported.\n` +
        "Import into another instance: pass --instance prod, --app <app_id> --instance <id>, or that instance's --secret-key.",
    });
  }
  const env = yield* envOf(LIMIT_ENV);
  const limits = resolveLimits(secretKey, env);

  const filePath = resolveImportFilePath(file, cwd);
  const sha256 = yield* sha256File(filePath);
  if (expectedSha256 !== undefined && sha256 !== expectedSha256) return yield* changed(filePath);
  const runsDir = yield* resolveRunsDir(options.runsDir, { cwd });

  // Held from before the checks to the end of the run: the scan below
  // alone leaves a gap a second process can pass through before either
  // one writes a run.
  // Two locks: the key's stand-in ID, which the same key takes when
  // `GET /v1/instance` fails, and the instance's ID when Clerk named it,
  // which a second key for the instance takes.
  // ponytail: a second key whose lookup failed takes neither; the run scan
  // below is all that stops it. A lock on the key's instance needs Clerk.
  if (!options.dryRun) {
    for (const instanceId of new Set([keyInstanceId(secretKey), target.instanceId])) {
      lock.releases.push(yield* lockImport({ sha256, instanceId }));
    }
  }
  yield* assertNoActiveImport(runsDir, {
    sha256,
    instanceId: target.instanceId,
    keyInstanceId: keyInstanceId(secretKey),
  });
  const match: ResumeMatch = {
    sha256,
    source,
    ...(options.sourceHash ? { sourceHash: options.sourceHash } : {}),
    instanceId: target.instanceId,
    keyInstanceId: keyInstanceId(secretKey),
  };
  const resume: ResumeCase = options.newRun
    ? { kind: "new" }
    : yield* findResume(runsDir, match, carry);

  // The users this run created carry digests built from its parameters, so
  // the rest must be built from the same ones. A run from before this was
  // recorded has none to compare, and continues as it did.
  const firebaseHash = firebaseHashConfig
    ? fingerprintFirebaseHashConfig(firebaseHashConfig)
    : undefined;
  if (
    resume.kind === "continue" &&
    resume.record.firebaseHash &&
    resume.record.firebaseHash !== firebaseHash
  ) {
    return yield* new UsageError({
      message:
        `Run ${resume.record.id} imported this file with different Firebase hash parameters, and the users it created carry digests built from them. Nothing was imported.\n` +
        "Pass the same --firebase-* flags to continue it, or --new-run to start a new run.",
    });
  }

  if (resume.kind === "complete") {
    yield* telemetry.setStage("migrate_already_imported");
    // Imported by path and named now by its export run ID: the record
    // links the export, so the cleanup names the folder holding the data.
    const record =
      input.fromExport && resume.record.fromExport !== input.fromExport
        ? ((yield* patchRun(runsDir, resume.record.id, { fromExport: input.fromExport })) ??
          resume.record)
        : resume.record;
    if (options.json) {
      yield* log.data(JSON.stringify({ target, run: record, alreadyImported: true }, null, 2));
    } else {
      yield* log.success(
        `Already imported in run ${record.id}. Pass --new-run to import it again.`,
      );
      yield* log.blank;
      for (const line of yield* cleanupLines(runsDir, record)) yield* log.info(line);
    }
    return undefined as FrameResult;
  }

  // Users the run being continued already created are done: they are not
  // checked or sent again. Those whose extra identifiers never attached
  // get just the attaches.
  const continued = resume.kind === "continue" ? resume.record : undefined;
  // The users this run created were made in its reserve mode, so the rest
  // are too: a continue reuses the mode rather than asking, and refuses a
  // flag that asks for the other. A run from before this was recorded has
  // none, and continues as it did.
  const recordedReserve = continued?.reserveUnverified;
  if (continued && recordedReserve !== undefined) {
    if (options.reserveUnverified && !recordedReserve) {
      return yield* new UsageError({
        message:
          `Run ${continued.id} created its users' unverified emails and phones unverified, so --reserve-unverified would create the rest differently. Nothing was imported.\n` +
          "Continue it without --reserve-unverified, or pass --new-run to start a new run.",
      });
    }
    options = { ...options, reserveUnverified: recordedReserve };
  }
  // What the plan below is built from; checked again once the run's lock
  // is held, since a prompt can wait while an undo or a continue writes.
  const plannedLines = continued ? (yield* readUserLines(runsDir, continued.id)).length : undefined;
  const done = new Map<string, string>();
  const attachOnly: UserLine[] = [];
  // Each create with no answer, by its `creating` line: what it reserved,
  // left out and lost decides how an adopted user is finished.
  const inFlight = new Map<string, UserLine>();
  if (continued) {
    for (const line of (yield* latestUserLines(runsDir, continued.id)).values()) {
      if (line.status === "creating") inFlight.set(line.sourceId, line);
      if (line.status !== "created" || !line.clerkId) continue;
      done.set(line.sourceId, line.clerkId);
      if (line.pending?.length) attachOnly.push(line);
    }
  }

  // Creates the run stopped with no answer to. Those Clerk holds are
  // adopted: checked as usual, but never created again.
  const schedule = yield* makeApiScheduler(limits.concurrencyLimit, limits.rateLimit);
  const adopted = new Map<string, string>();
  if (continued) {
    const found = yield* findInFlight({
      runId: continued.id,
      sourceIds: [...inFlight.keys()],
      secretKey,
      schedule,
    });
    for (const user of found) adopted.set(user.sourceId, user.clerkId);
  }

  if (!options.json) {
    // A dry run writes nothing, so it only says what the import would do.
    yield* log.info(
      resume.kind === "continue"
        ? `${options.dryRun ? "Would continue" : "Continuing"} run ${resume.record.id}, which ${resume.because === "interrupted" ? "was interrupted" : "finished partial"}: ` +
            `${continuedUsers(done.size, attachOnly.length)}.`
        : options.dryRun
          ? "Would start a new run."
          : "Starting a new run.",
    );
    if (adopted.size > 0) {
      yield* log.info(
        `${plural(adopted.size, "user")} whose create was cut off ${adopted.size === 1 ? "is" : "are"} already in the instance, and won't be created again.`,
      );
    }
  }

  yield* telemetry.setStage("migrate_load");
  const loaded = yield* output.withSpinner(
    `Loading users from ${file}...`,
    loadUsersFromFile(file, source, {
      cwd,
      ...(firebaseHashConfig ? { context: { firebaseHashConfig } } : {}),
    }),
  );
  let users = loaded.users.filter((user) => !done.has(user.userId));
  const failures = loaded.failures.filter((failure) => !done.has(failure.userId));

  // An instruction about this import, not a prediction: users without a
  // password are left out of the checks and recorded as skipped.
  let withoutPassword: User[] = [];
  if (options.requirePassword) {
    withoutPassword = users.filter((user) => !user.password && !adopted.has(user.userId));
    if (withoutPassword.length > 0 && !options.json) {
      yield* log.info(
        `--require-password: leaving out ${plural(withoutPassword.length, "user")} without a password.`,
      );
    }
    // A Set, not `includes`: half a large Supabase export can lack a
    // password, and a scan per user would stall before any check runs.
    const leftOut = new Set(withoutPassword);
    users = users.filter((user) => !leftOut.has(user));
  }

  const supabaseRows =
    platform === "supabase"
      ? yield* readSupabaseRows(file, cwd).pipe(
          Effect.catch((error) =>
            Effect.as(
              log.debug(`migrate: could not read Supabase providers: ${String(error)}`),
              undefined,
            ),
          ),
        )
      : undefined;

  // Checked again after the last read of the file, before anything is
  // created: the envelope, the users, and the provider rows all came from
  // one revision, the one an export run recorded if there is one.
  if (expectedSha256 !== undefined && (yield* sha256File(filePath)) !== expectedSha256) {
    return yield* changed(filePath);
  }

  yield* telemetry.setStage("migrate_checks");
  const [settings, existingUsers] = yield* output.withSpinner(
    "Checking the instance...",
    Effect.all(
      [
        fetchInstanceSettings(secretKey),
        resolveUserLimit(maxAllowedUsers, limits.instanceType, env)
          ? fetchUserCount(secretKey)
          : Effect.succeed(null),
      ],
      { concurrency: "unbounded" },
    ),
  );

  const interactive = yield* canPrompt(options);
  // Creating a user without legal acceptance needs consent of its own:
  // the flag, or a yes at a prompt. Otherwise the checks reject them.
  let skipLegalChecks = options.skipLegalChecks ?? false;
  const withoutLegal = settings?.sign_up?.legal_consent_enabled
    ? users.filter((user) => !user.legalAcceptedAt && !user.skipLegalChecks).length
    : 0;
  // `-y` imports without prompting, so it does not stop here either: the
  // checks reject these users, and --skip-legal-checks is the way through.
  if (!skipLegalChecks && withoutLegal > 0 && !options.dryRun && !options.yes && interactive) {
    skipLegalChecks = yield* (yield* Prompts).confirm({
      message: `${plural(withoutLegal, "user")} ${withoutLegal === 1 ? "has" : "have"} no legal acceptance on record, which this instance requires. Import them without it?`,
      default: false,
    });
  }

  // Unverified stays the default: reserved makes an address the source never
  // confirmed usable for sign-in, which is the operator's call to make.
  let reserveUnverified = options.reserveUnverified ?? false;
  const withUnverified = users.filter((user) => {
    const { unverifiedEmails, unverifiedPhones } = splitIdentifiers(user);
    return unverifiedEmails.length > 0 || unverifiedPhones.length > 0;
  }).length;
  // `-y` is consent to write, not a yes to this, so it does not ask.
  if (
    !reserveUnverified &&
    recordedReserve === undefined &&
    withUnverified > 0 &&
    !options.dryRun &&
    !options.yes &&
    interactive
  ) {
    reserveUnverified = yield* (yield* Prompts).confirm({
      message: `${plural(withUnverified, "user")} ${withUnverified === 1 ? "has" : "have"} an email or phone the auth platform never verified. Create them reserved (usable for sign-in, locked to the user) instead of unverified? A reserved one another user already holds rejects its user, not just that address.`,
      default: false,
    });
  }
  // The answers carry into every command printed from here on, so a
  // suggested re-run does not quietly drop what the operator chose.
  options = { ...options, skipLegalChecks, reserveUnverified };

  // A source you wrote without its own counts the export platform's, when
  // this CLI knows the platform: yours may map one it doesn't.
  const socialProviders =
    getSource(source).socialProviders ??
    (sourceKeys().includes(platform) ? getSource(platform).socialProviders : undefined);
  const checks = yield* output.withUpdatingSpinner(
    "Checking users against the instance...",
    (update) =>
      checkImport({
        users,
        skipLegalChecks,
        reserveUnverified,
        reserveLocked: recordedReserve === false,
        failures,
        unknownFields: loaded.unknownFields,
        ...(supabaseRows ? { supabaseRows } : {}),
        ...(socialProviders ? { socialProviders } : {}),
        settings,
        existingUsers,
        ...(maxAllowedUsers !== undefined ? { maxAllowedUsers } : {}),
        instanceType: limits.instanceType,
        target,
        secretKey,
        schedule,
        adoptedClerkIds: new Set(adopted.values()),
        adoptedSourceIds: new Set(adopted.keys()),
        // Their `creating` line says how the create ran, not this run's flag.
        reservedSourceIds: new Set(
          [...adopted.keys()].filter((id) => inFlight.get(id)?.reserved === true),
        ),
        update,
      }),
  );
  // With the checks' warnings, so `--json` carries it too: an agent reads
  // stdout, not the stderr a separate warning would go to.
  if (input.exportTruncated) {
    checks.warnings.unshift(
      `Export run ${input.fromExport} did not get every user: the source cut it short. ` +
        "Users it never reached are not in this import.",
    );
  }

  const refused = checks.rejects.length > 0 && !options.allowPartial;
  // The users --require-password left out never reach the checks, so the
  // JSON says how many, or `checks.total` would not add up to the file.
  // Attach-only users skip them too, and a consent refusal names them.
  const leftOut = {
    ...(withoutPassword.length > 0 ? { withoutPassword: withoutPassword.length } : {}),
    ...(attachOnly.length > 0 ? { attachOnly: attachOnly.length } : {}),
  };
  const preview = (extra: Record<string, unknown>) =>
    log.data(
      JSON.stringify(
        {
          target,
          run: continued ?? null,
          resume: resume.kind,
          checks: checksJson(checks),
          ...leftOut,
          ...extra,
        },
        null,
        2,
      ),
    );

  if (!options.json) yield* printChecks(checks);

  // What a refused import says to do next, which the dry run predicts.
  const refusalAdvice = Effect.gen(function* () {
    const earlier = yield* earlierRunHolding(runsDir, target.instanceId, checks, sha256);
    const undoEarlier = earlier ? undoCommand(earlier.id, carry) : undefined;
    const earlierRun =
      options.newRun && earlier
        ? yield* continuesWithoutNewRun(runsDir, match, carry, earlier.id, options.requirePassword)
        : undefined;
    // The flags that got that run past its checks: without them its
    // continue refuses the same users again.
    const recorded = earlierRun?.flags && !Array.isArray(earlierRun.flags) ? earlierRun.flags : {};
    const continueEarlier = earlierRun
      ? commandFor(
          {
            ...options,
            newRun: false,
            allowPartial: options.allowPartial || recorded.allowPartial,
            skipLegalChecks: options.skipLegalChecks || recorded.skipLegalChecks,
            // Its own mode: a continue refuses --reserve-unverified on a run
            // that kept them unverified.
            reserveUnverified: earlierRun.reserveUnverified ?? options.reserveUnverified,
          },
          input.fromExport,
          ["--yes"],
        )
      : undefined;
    // With every user rejected, --allow-partial would start a run that
    // imports nobody, so it isn't offered.
    const nonePass = checks.importable.length === 0 && attachOnly.length === 0;
    const ways = earlier
      ? [
          ...(nonePass ? [] : ["pass --allow-partial to import the rest into a new run"]),
          `undo run ${earlier.id} first (\`${undoEarlier}\`) to import the whole file again`,
        ].join(", or ")
      : "";
    const advice = earlier
      ? `${earlier.count} of them ${earlier.count === 1 ? "was" : "were"} created by run ${earlier.id}, from ${earlier.sameFile ? "this file" : "an earlier version of this file"}. ` +
        (continueEarlier
          ? `Drop --new-run to continue run ${earlier.id}. Or ${ways}.`
          : `${ways[0]!.toUpperCase()}${ways.slice(1)}.`)
      : nonePass
        ? "Fix them: with every user rejected, --allow-partial would import nobody."
        : "Fix them, or pass --allow-partial to import the rest and record them as skipped.";
    const steps = [
      ...(continueEarlier && earlier
        ? [{ command: continueEarlier, description: `Continue run ${earlier.id}` }]
        : []),
      ...(nonePass
        ? []
        : [
            {
              command: commandFor(options, input.fromExport, ["--allow-partial", "--yes"]),
              description: "Import the users that pass",
            },
          ]),
      ...(undoEarlier && earlier
        ? [{ command: undoEarlier, description: `Undo run ${earlier.id} first` }]
        : []),
    ];
    return { advice, steps };
  });

  if (options.dryRun) {
    yield* telemetry.setStage("migrate_dry_run");
    let nextSteps: string[] | undefined;
    if (options.json) {
      yield* preview({
        dryRun: true,
        ...(refused ? { refused: true, ...(yield* refusalAdvice) } : {}),
      });
    } else {
      yield* log.blank;
      yield* log.info(dim("Dry run: nothing was written."));
      // Said in words too, or the gutter would close on "Done".
      if (refused) {
        const { advice, steps } = yield* refusalAdvice;
        yield* log.warn(
          `The import would refuse: ${plural(checks.rejects.length, "user")} would be rejected. ${advice}`,
        );
        if (steps.length > 0) {
          nextSteps = steps.map((step) => step.command);
          // With no terminal, the gutter drops the steps it closes with.
          yield* Effect.sync(() => printAgentNextSteps(nextSteps!));
        }
      }
    }
    // The exit code says what the real run would do.
    if (!refused) return undefined as FrameResult;
    yield* telemetry.declareSoftExitOutcome("error", "migrate_checks_rejected");
    return { exitCode: 2, ...(nextSteps ? { steps: nextSteps } : {}) } as FrameResult;
  }

  if (refused) {
    const { advice, steps } = yield* refusalAdvice;
    if (options.json) yield* preview({ refused: true, advice, steps });
    return yield* new UsageError({
      message:
        `${plural(checks.rejects.length, "user")} would be rejected, so nothing was imported.` +
        `${rejectSummary(checks, options.json)} ${advice}`,
      examples: steps,
    });
  }

  if (
    checks.importable.length === 0 &&
    checks.rejects.length === 0 &&
    checks.skipped.length === 0 &&
    withoutPassword.length === 0 &&
    attachOnly.length === 0
  ) {
    yield* telemetry.setStage("migrate_nothing_to_import");
    // Settled, so a continued run is finished rather than left interrupted,
    // and the JSON reports it as finished, as run.json now does.
    // Continued by export run ID, the run records the export it now reads.
    const finished = continued
      ? yield* (yield* continueWithExport(
          yield* continueRun(
            runsDir,
            withAttempt(continued, target, pickImportFlags(options)),
            plannedLines,
            carry,
          ),
          input.fromExport,
        )).finish()
      : undefined;
    if (options.json) {
      yield* preview({ nothingToImport: true, ...(finished ? { run: finished } : {}) });
    } else {
      yield* log.warn("No users left to import.");
      if (finished?.status === "complete") {
        yield* log.blank;
        for (const line of yield* cleanupLines(runsDir, finished)) yield* log.info(line);
      }
    }
    return undefined as FrameResult;
  }

  // Rule 1: nothing is written without consent — `--yes`, or a yes at a
  // prompt. An agent, a non-TTY run, and `--json` never prompt. With users
  // skipped or attaches left, the question names them: "Import 0 users?"
  // hides both.
  const toCreate = plural(checks.importable.length, "user");
  const attaches =
    attachOnly.length > 0 ? `, attach identifiers to ${plural(attachOnly.length, "user")}` : "";
  const skipping = checks.rejects.length + checks.skipped.length + withoutPassword.length;
  const skips = skipping > 0 ? ` and skip ${plural(skipping, "user")}` : "";
  yield* telemetry.setStage("migrate_confirm");
  // Without a terminal, the refusal says what `--yes` would do, which the
  // prompt's own agent-mode error could not.
  if (!options.yes && !interactive) {
    if (options.json) yield* preview({ consent: "required" });
    return yield* new UsageError({
      message: `\`clerk migrate import\` will create ${toCreate}${attaches}${skips}. Pass --yes to confirm.`,
      examples: [
        {
          command: commandFor(options, input.fromExport, ["--yes"]),
          description: "Run the import",
        },
      ],
    });
  }
  if (!options.yes) yield* log.blank;
  const proceed = yield* (yield* Prompts).confirm({
    message: skips || attaches ? `Create ${toCreate}${attaches}${skips}?` : `Import ${toCreate}?`,
    default: false,
    answeredBy: answeredByYes(options.yes),
  });
  if (!proceed) return yield* new UserAbortError();

  // Gitignored only now, once there is consent to write a run.
  yield* resolveRunsDir(options.runsDir, { cwd, write: true });
  const flags = pickImportFlags(options);
  const run = continued
    ? yield* continueWithExport(
        // The answer is recorded, so a later `-y` continue keeps it.
        yield* continueRun(
          runsDir,
          { ...withAttempt(continued, target, flags), reserveUnverified },
          plannedLines,
          carry,
        ),
        input.fromExport,
      )
    : yield* startRun(runsDir, {
        kind: "import",
        target,
        source,
        ...(options.sourceHash ? { sourceHash: options.sourceHash } : {}),
        file: { path: filePath, sha256 },
        ...(input.fromExport ? { fromExport: input.fromExport } : {}),
        ...(options.envelopeSource ? { envelopeSource: options.envelopeSource } : {}),
        ...(firebaseHash ? { firebaseHash } : {}),
        reserveUnverified,
        flags,
      });
  // Printed now, not on the way out: on a Ctrl-C the signal handler exits
  // before the import returns, and the folder is the only record of who
  // was created.
  yield* log.info(`Run ${run.record().id}: ${run.dir}`);

  const { summary, record } = yield* Effect.gen(function* () {
    yield* recordRejects(run, checks);
    for (const user of withoutPassword) {
      yield* run.append({
        sourceId: user.userId,
        status: "skipped",
        reason: "no password (--require-password)",
        code: NO_PASSWORD_CODE,
      });
    }

    yield* telemetry.setStage("migrate_import");
    const summary: ImportSummary =
      checks.importable.length > 0 || attachOnly.length > 0
        ? yield* output.withProgress(
            progressDisplay({
              total: checks.importable.length + attachOnly.length,
              // An attach-only user isn't created, so "created" would
              // contradict "Imported" in the summary.
              verb: attachOnly.length > 0 ? "finished" : "created",
            }),
            (progress) =>
              importUsers({
                users: checks.importable,
                secretKey,
                limits,
                record: run.append,
                runId: run.record().id,
                attachOnly,
                adopted,
                adoptedLines: inFlight,
                skipPasswordRequirement: !options.requirePassword,
                reserveUnverified,
                progress,
              }),
          )
        : {
            totalProcessed: 0,
            successful: 0,
            attached: 0,
            failed: 0,
            unconfirmed: 0,
            notSent: 0,
            droppedPhones: new Map(),
            droppedIdentifiers: new Map(),
            validationFailed: 0,
            errorBreakdown: new Map(),
          };
    return { summary, record: yield* run.finish({ notSent: summary.notSent }) };
  }).pipe(
    // A Ctrl-C stops the import part way, and the users it never sent have
    // no line to count. Left unfinished, the run reads as interrupted.
    Effect.onError(() => run.release),
  );
  yield* telemetry.setStage("done");
  // Unconfirmed users aren't done either: Clerk may not hold them.
  const exitCode = summary.failed > 0 || summary.unconfirmed > 0 ? 1 : undefined;
  if (exitCode) yield* telemetry.declareSoftExitOutcome("error", "migrate_import_partial");

  if (options.json) {
    yield* log.data(
      JSON.stringify(
        {
          target,
          run: record,
          resume: resume.kind,
          checks: checksJson(checks),
          ...leftOut,
          result: {
            created: summary.successful,
            attached: summary.attached,
            failed: summary.failed,
            unconfirmed: summary.unconfirmed,
            notSent: summary.notSent,
            pending: record.counts.pending ?? 0,
            ...(summary.stopReason ? { stopReason: summary.stopReason } : {}),
            skipped: checks.rejects.length + checks.skipped.length + withoutPassword.length,
            errors: [...summary.errorBreakdown].map(([error, count]) => ({ error, count })),
            warnings: [
              ...[...summary.droppedPhones].map(([reason, count]) => ({
                warning: `${WITHOUT_PHONE_WARNING}${reason}`,
                count,
              })),
              ...[...summary.droppedIdentifiers].map(([reason, count]) => ({
                warning: `${WITHOUT_IDENTIFIER_WARNING}${reason}`,
                count,
              })),
            ],
            // What the human summary adds to Clerk's messages: whether the
            // operator can act on them, and how.
            notes: explainErrors(explainedErrors(summary), limits.instanceType),
          },
        },
        null,
        2,
      ),
    );
    return (exitCode ? { exitCode } : undefined) as FrameResult;
  }

  yield* log.blank;
  for (const line of formatSummary(
    summary,
    checks.rejects.length + checks.skipped.length + withoutPassword.length,
    record,
    limits.instanceType,
  )) {
    yield* log.info(line);
  }
  if (record.status === "complete") {
    yield* log.blank;
    for (const line of yield* cleanupLines(runsDir, record)) yield* log.info(line);
  }

  // `runs` takes only --runs-dir.
  const runsStep = runsCommand(carryFlags({ runsDir: options.runsDir }), record.id);
  // Run later, maybe without the key exported: from the run's target.
  const later = laterCarry(options.runsDir, record.target);
  const undo = undoCommand(record.id, later);
  // A partial run continues, as `runs <id>` says: a skip fixed since (a
  // setting the checks named) imports then. Not when only `--require-password`
  // skips are left: the continue would leave them out again.
  const steps =
    record.status === "partial" &&
    hasRetryableUsers(record, (yield* latestUserLines(runsDir, record.id)).values())
      ? NEXT_STEPS.MIGRATE_PARTIAL(
          runsStep,
          // The same import again continues this run; --new-run would not.
          // Run as printed: consent was given to this run, at the prompt or by -y.
          commandFor({ ...options, newRun: false }, input.fromExport, ["--yes"], later),
          undo,
        )
      : NEXT_STEPS.MIGRATE_DONE(runsStep, undo);
  yield* Effect.sync(() => printAgentNextSteps(steps));
  return { exitCode, steps } as FrameResult;
});

/**
 * Everything before the frame: the source, the target to import into, the
 * file and what it says about itself, and Firebase's hash parameters.
 */
const importProgram = Effect.fn("migrate.importProgram")(function* (
  rawOptions: MigrateRunOptions,
  cwd: string,
  lock: ImportLock,
) {
  const telemetry = yield* Telemetry;
  // A mistyped --source fails before any sign-in or link.
  yield* telemetry.setStage("migrate_source");
  let options = yield* applySource(rawOptions, cwd);
  yield* recordMigrateSource(options.source, { custom: Boolean(options.sourceHash) });
  yield* telemetry.setStage("migrate_target_setup");
  yield* ensureImportTarget(options, cwd);

  yield* telemetry.setStage("migrate_input");
  const input = yield* resolveInput(options, cwd);
  options = { ...options, file: input.file };
  const inputPath = resolveImportFilePath(input.file, cwd);
  const present = yield* fileExists(input.file, cwd);
  // Hashed before the envelope is read: the envelope and the users are read
  // separately, so each later read is checked against this revision.
  const readSha256 = present ? yield* sha256File(inputPath) : undefined;
  const envelope = present ? yield* readEnvelopeAt(inputPath) : undefined;
  // The revision the import must read throughout: the one an export run
  // recorded, or the one the envelope came from.
  const expectedSha256 = input.exportSha256 ?? readSha256;
  options = yield* applyEnvelope(options, envelope);

  // Asked only when the file does not say where it came from; a source it
  // or `--source` names answers the prompt.
  if (options.source || ((yield* canPrompt(options)) && present)) {
    options = { ...options, source: yield* promptForSource(options.source || undefined) };
  }
  // The file's own word, or the answer at the prompt.
  yield* recordMigrateSource(options.source, { custom: Boolean(options.sourceHash) });

  const { source, file } = yield* validateRunOptions(options, cwd);
  // The flags every suggested command needs to reach this runs folder and instance.
  const carry = carryFlags(options);

  // The platform the file came from. An export through a source you wrote is
  // still that platform's: Firebase digests need the project's parameters, and
  // Supabase's raw rows hold its users' providers.
  const platform = options.envelopeSource ?? source;
  // A flag is typed for this run, so it wins over the export file. A variable
  // is ambient, and may be left over from another project, so it only fills in
  // for an export file without the parameters: with one, a partial flag set is
  // refused rather than completed from the variables.
  const fromEnvelope = platform === "firebase" ? envelope?.firebase : undefined;
  const fromFlagsAtAll = FIREBASE_FLAGS.some(([key]) => options[key] !== undefined);
  const variables = fromEnvelope ? {} : yield* envOf(FIREBASE_FLAGS.map(([, , name]) => name));
  const flagged = options;
  const fromFlags =
    fromFlagsAtAll || !fromEnvelope
      ? yield* Effect.try({
          try: () => resolveFirebaseHashConfig(flagged, platform, variables),
          catch: refusalOf,
        })
      : undefined;
  let firebaseHashConfig = fromFlags ?? fromEnvelope;
  let configFrom = fromFlags
    ? fromFlagsAtAll
      ? "the --firebase-* flags"
      : "the CLERK_FIREBASE_* variables"
    : "the export file";
  // `-y` is "import without prompting": it gets the usage error naming the flags.
  if (
    platform === "firebase" &&
    !firebaseHashConfig &&
    !options.yes &&
    (yield* canPrompt(options))
  ) {
    firebaseHashConfig = yield* promptForFirebaseHashConfig();
    configFrom = "the parameters entered";
    // A suggested command runs with --yes, which never asks: it names the flags.
    if (firebaseHashConfig) {
      options = {
        ...options,
        firebaseSignerKey: firebaseHashConfig.base64_signer_key,
        firebaseSaltSeparator: firebaseHashConfig.base64_salt_separator,
        firebaseRounds: firebaseHashConfig.rounds,
        firebaseMemCost: firebaseHashConfig.mem_cost,
      };
    }
  }
  // Wherever they came from, each goes into every password digest.
  const problem = firebaseHashConfig && firebaseHashConfigProblem(firebaseHashConfig);
  if (problem) {
    return yield* new UsageError({
      message:
        `The Firebase hash parameters from ${configFrom} won't work: ${problem}. Nothing was imported.\n` +
        "Find all four in the Firebase console under Authentication → Users → (⋮) → Password hash parameters.",
      docsUrl: "https://clerk.com/docs/guides/development/migrating/firebase",
    });
  }

  const result = yield* (yield* Output).withGutter(
    "Migrating users to Clerk",
    importInFrame(options, {
      source,
      file,
      cwd,
      input,
      platform,
      expectedSha256,
      carry,
      firebaseHashConfig,
      lock,
    }),
    { json: options.json, nextSteps: (outcome) => outcome?.steps },
  );
  return (result?.exitCode ? { exitCode: result.exitCode } : undefined) as MigrateRunResult;
});

/**
 * `clerk migrate import` as an Effect program. Succeeds with the exit code the
 * run leaves the process with, when it is not 0.
 */
export const migrateImportProgram = Effect.fn("migrate.import")(function* (
  rawOptions: MigrateRunOptions,
) {
  const cwd = rawOptions.cwd ?? process.cwd();
  // Released however the import ends. A process killed outright leaves them;
  // the next import reclaims a lock whose PID is gone.
  const lock: ImportLock = { releases: [] };
  return yield* importProgram(rawOptions, cwd, lock).pipe(
    Effect.ensuring(Effect.suspend(() => Effect.all(lock.releases, { discard: true }))),
  );
});

/**
 * Commander action for `clerk migrate import`.
 */
export async function run(options: MigrateRunOptions): Promise<void> {
  const result: MigrateRunResult = await runCliEffect(migrateImportProgram(options), MainLayer);
  if (result?.exitCode) process.exitCode = result.exitCode;
}
