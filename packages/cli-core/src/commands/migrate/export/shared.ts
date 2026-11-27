/**
 * Shared plumbing for the export modules: the run that records each user,
 * where the file lands, and what the user is told about it.
 *
 * Every export is a run. The file lands in that run's folder as
 * `export.json` unless `--output` names somewhere else, and `--output`
 * resolves against the **current working directory**, the way every other
 * path flag in this CLI does.
 */

import path from "node:path";
import { Clock, Duration, Effect, FileSystem, Schedule, Schema } from "effect";
import { type HttpClientRequest } from "effect/http";
import {
  type CliFailure,
  failureMessage,
  MigrateError,
  RateLimitExceededError,
} from "../../../lib/errors.ts";
import { ClerkHttpClient, isOkStatus, parseJsonOrText } from "../../../lib/fetch.ts";
import { Log } from "../../../lib/log.ts";
import { MainLayer, type MainServices, runCliEffect } from "../../../lib/runtime.ts";
import { Telemetry } from "../../../lib/telemetry.ts";
import { dim, green, yellow } from "../../../startup/color.ts";
import { carryFlags, withFlags } from "../lib/carry-flags.ts";
import { ENVELOPE_VERSION, type ExportEnvelope } from "../lib/export-file.ts";
import { getRetryDelay, MAX_RETRIES, RETRY_DELAY_MS } from "../lib/instance.ts";
import { ACCOUNT_LINKING_NOTE } from "../sources/registry.ts";
import {
  resolveRunsDir,
  sha256File,
  startRun,
  type Run,
  type RunRecord,
  type RunTarget,
} from "../lib/run-store.ts";
import type { FirebaseHashConfig } from "../types.ts";

/** What every export command takes on top of its own credentials. */
export type ExportCommonOptions = {
  /** Where to write the file, instead of the run folder. */
  output?: string;
  /** Where runs are kept; overrides `CLERK_MIGRATE_DIR`. */
  runsDir?: string;
  json?: boolean;
  /** Resolves `--output` and the default runs directory; the process's own when unset. */
  cwd?: string;
};

/** Where an export resolves its paths. */
export const exportCwd = (options: ExportCommonOptions): string => options.cwd ?? process.cwd();

/**
 * Starts the export run that records each user as it is exported.
 *
 * Started once the users are in hand, so a rejected credential leaves no run
 * behind.
 */
export const startExportRun = Effect.fn("migrate.startExportRun")(function* (
  options: ExportCommonOptions,
  target: RunTarget,
) {
  yield* (yield* Telemetry).setStage("migrate_export_write");
  const runsDir = yield* resolveRunsDir(options.runsDir, { write: true, cwd: exportCwd(options) });
  return yield* startRun(runsDir, { kind: "export", target, source: target.platform });
});

/** Where the file lands: `--output`, or `export.json` in the run folder. */
export function exportPath(run: Run, options: ExportCommonOptions): string {
  return options.output
    ? path.resolve(exportCwd(options), options.output)
    : path.join(run.dir, "export.json");
}

/**
 * Writes the envelope, creating any missing parent directories.
 *
 * @returns The absolute path written.
 */
export const writeExportFile = Effect.fn("migrate.writeExportFile")(function* (
  file: string,
  envelope: ExportEnvelope,
) {
  const fs = yield* FileSystem.FileSystem;
  // Password hashes, PII and a Firebase signer key: owner-only.
  yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
  // Written whole to a new owner-only file, then renamed over the output: an
  // existing `--output` keeps its old contents if the write fails, and the
  // data is never at that file's own mode (`mode` applies only on create;
  // the rename keeps the new file's).
  const temp = `${file}.${process.pid}.tmp`;
  yield* fs
    .writeFileString(temp, JSON.stringify(envelope, null, 2), { mode: 0o600, flag: "wx" })
    .pipe(
      Effect.andThen(fs.rename(temp, file)),
      Effect.tapError(() => fs.remove(temp, { force: true }).pipe(Effect.ignore)),
    );
  return file;
});

export type CoverageField = { label: string; count: number };

/**
 * How complete an export is, per field.
 *
 * ✓ every user, ! some, dim ✗ none. The point is to see *before* importing
 * that, say, only 3 of 400 users have a password — which changes what the
 * migration means.
 */
export function formatFieldCoverage(fields: CoverageField[], total: number): string[] {
  return fields.map(({ label, count }) => {
    const icon = count === total ? green("✓") : count > 0 ? yellow("!") : dim("✗");
    return `  ${icon} ${dim(`${count}/${total} ${label}`)}`;
  });
}

/**
 * An extra block printed under the coverage table.
 *
 * For a breakdown that is not "how many users have this field" — WorkOS's
 * OAuth providers, where one user can appear in two rows and the denominator
 * is not the user count. Folding that into the coverage table would put rows
 * of two different kinds under one heading.
 */
export type ExportSection = {
  title: string;
  /** Printed as a padded table; `--json` carries them as they are. */
  items: { label: string; count: number }[];
  /** A caveat printed under the rows. */
  note?: string;
};

/** A section's terminal lines: labels padded to one width, counts dimmed. */
export function formatSection(section: ExportSection): string[] {
  const width = Math.max(0, ...section.items.map((item) => item.label.length));
  const lines = section.items.map(
    ({ label, count }) =>
      `  ${label.padEnd(width)}  ${dim(`${count} user${count === 1 ? "" : "s"}`)}`,
  );
  if (section.note) lines.push(dim(`  ${section.note}`));
  return lines;
}

/**
 * The import command for an export run, and what it will target.
 *
 * One command rather than a development and a production variant, because
 * there is no flag whose absence means "development": the key decides, through
 * `--secret-key`, `--app`, `CLERK_SECRET_KEY`, the keyless project, and the
 * linked profile in that order. A line labelled "development" would be wrong
 * for anyone holding `CLERK_SECRET_KEY=sk_live_…`, which is the reader who can
 * least afford it. So the note names what picks the instance instead.
 */
export function formatImportCommand(runId: string, carry: string[] = []): string[] {
  return [
    "Import them with:",
    dim(`  ${withFlags(`clerk migrate import ${runId}`, carry)}`),
    "",
    dim("  Imports into whichever instance the resolved secret key belongs to."),
    dim("  For production, add `--instance prod` or use a production secret key."),
  ];
}

export type FinishExportInput = {
  run: Run;
  options: ExportCommonOptions;
  users: Record<string, unknown>[];
  coverage: CoverageField[];
  /** Extra blocks, printed under the coverage table in order. */
  sections?: ExportSection[];
  /** Firebase's hash parameters, carried to the import in the envelope. */
  firebase?: FirebaseHashConfig;
  /** The platform stopped short of every user; `--json` says so. */
  truncated?: boolean;
};

/** `exitCode` is 1 when the export stopped short of every user. */
export type FinishedExport = { record: RunRecord; outputPath: string; exitCode?: 1 };

/**
 * Writes the envelope, finishes the run, and reports it.
 *
 * The import command prints through `log.info` rather than the gutter's
 * next-steps outro, which is human-only: this is the one line that says what
 * to do with the file, and an agent that cannot see it has to guess. `--json`
 * returns the same facts on stdout instead.
 */
export const finishExport = Effect.fn("migrate.finishExport")(function* (input: FinishExportInput) {
  const log = yield* Log;
  const telemetry = yield* Telemetry;
  const { run, options, users, coverage } = input;
  const started = run.record();
  const platform = started.target.platform ?? started.source ?? "";
  const target = exportPath(run, options);
  const now = new Date(yield* Clock.currentTimeMillis);
  const outputPath = yield* writeExportFile(target, {
    clerkMigrate: ENVELOPE_VERSION,
    source: started.source ?? platform,
    exportedAt: now.toISOString(),
    runId: started.id,
    ...(input.firebase ? { firebase: input.firebase } : {}),
    users,
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        // Nothing was written, so there is no run either: left behind, it would
        // list as an export that stopped part-way.
        yield* run.release;
        yield* (yield* FileSystem.FileSystem)
          .remove(run.dir, { recursive: true, force: true })
          .pipe(Effect.ignore);
        return yield* new MigrateError({
          message:
            `Could not write the export to ${target}: ${writeFailure(error)}\n` +
            `Nothing was written. Run the export again${options.output ? " with another --output" : ""}.`,
        });
      }),
    ),
  );
  yield* run.update({
    file: { path: outputPath, sha256: yield* sha256File(outputPath) },
    ...(input.truncated ? { truncated: true } : {}),
  });
  const record = yield* run.finish();
  // Only the runs folder: the export's --secret-key, --app, and --instance name
  // the source, and would aim the import at it.
  const carry = carryFlags({ runsDir: options.runsDir });
  const next = withFlags(`clerk migrate import ${record.id}`, carry);
  const skipped = record.counts.skipped ?? 0;
  // Partial, like an import with failures: the file holds what came back, and
  // the exit says it is not everyone, where `truncated` alone is easy to miss.
  yield* telemetry.setStage("done");
  const exitCode = input.truncated ? (1 as const) : undefined;
  if (exitCode) yield* telemetry.declareSoftExitOutcome("error", "migrate_export_truncated");
  const finished: FinishedExport = { record, outputPath, ...(exitCode ? { exitCode } : {}) };

  if (options.json) {
    yield* log.data(
      JSON.stringify(
        {
          target: record.target,
          run: record,
          output: outputPath,
          users: users.length,
          skipped,
          coverage,
          ...(input.sections?.length ? { sections: input.sections } : {}),
          ...(input.truncated ? { truncated: true } : {}),
          next,
        },
        null,
        2,
      ),
    );
    return finished;
  }

  yield* log.blank;
  if (users.length === 0) {
    yield* log.warn(`No users found to export. Wrote an empty file to ${outputPath}.`);
    yield* log.info(dim(`Run ${record.id}`));
    return finished;
  }

  yield* log.info("Field coverage");
  for (const line of formatFieldCoverage(coverage, users.length)) yield* log.info(line);

  for (const section of input.sections ?? []) {
    yield* log.blank;
    yield* log.info(section.title);
    for (const line of formatSection(section)) yield* log.info(line);
  }

  yield* log.blank;
  yield* log.success(
    `Exported ${users.length} user${users.length === 1 ? "" : "s"} to ${outputPath}`,
  );
  if (skipped > 0) {
    yield* log.warn(
      `Skipped ${skipped} user${skipped === 1 ? "" : "s"} the export couldn't read. Each is a \`skipped\` line in the run, with why.`,
    );
  }
  yield* log.info(
    dim(
      `Run ${record.id}. See each user with \`${withFlags(`clerk migrate runs ${record.id}`, carry)}\`.`,
    ),
  );

  yield* log.blank;
  yield* log.info(dim(ACCOUNT_LINKING_NOTE));

  yield* log.blank;
  for (const line of formatImportCommand(record.id, carry)) yield* log.info(line);

  return finished;
});

/** A failed write's own message, as `fs` words it. */
function writeFailure(error: unknown): string {
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error ? cause.message : failureMessage(error);
}

/**
 * The Commander action behind every export: runs the export's program and
 * leaves the process with the exit code it settled on (1 for a truncated
 * export).
 */
export async function runExport<E extends CliFailure>(
  program: Effect.Effect<FinishedExport | undefined, E, MainServices>,
): Promise<void> {
  const result = await runCliEffect(program, MainLayer);
  if (result?.exitCode) process.exitCode = result.exitCode;
}

// --- Platform APIs -----------------------------------------------------------

/**
 * A request an export platform (Auth0, WorkOS, Google) answered with a non-ok
 * status. Each export turns it into the failure it reports, naming the
 * platform; {@link retryPlatform429} backs off from its 429s.
 */
export class PlatformRequestError extends Schema.TaggedError<PlatformRequestError>()(
  "PlatformRequestError",
  {
    status: Schema.Number,
    body: Schema.String,
    url: Schema.String,
    headers: Schema.Record(Schema.String, Schema.String),
  },
) {}

/**
 * Sends `request` to an export platform, logged under `tag`, and answers its
 * body as JSON (or text when it isn't JSON). A non-ok status fails with
 * {@link PlatformRequestError}; a request that gets no answer fails with the
 * `HttpClientError`.
 */
export const platformRequest = Effect.fn("migrate.platformRequest")(function* (
  tag: string,
  request: HttpClientRequest.HttpClientRequest,
) {
  const client = (yield* ClerkHttpClient).client(tag);
  const response = yield* client.execute(request);
  const text = yield* response.text;
  if (!isOkStatus(response)) {
    return yield* new PlatformRequestError({
      status: response.status,
      body: text,
      url: request.url,
      headers: { ...response.headers },
    });
  }
  return parseJsonOrText(text);
});

/**
 * {@link platformRequest} for a listing whose ok body must be JSON. A body that
 * is not (a proxy's HTML page, a truncated answer) fails as the parse itself,
 * an unexpected failure, as `response.json()` does, rather than reading as an
 * empty page that ends the export early.
 */
export const platformJsonRequest = Effect.fn("migrate.platformJsonRequest")(function* (
  tag: string,
  request: HttpClientRequest.HttpClientRequest,
) {
  const parsed = yield* platformRequest(tag, request);
  return typeof parsed === "string" ? (JSON.parse(parsed) as unknown) : parsed;
});

const isPlatform429 = (error: unknown): error is PlatformRequestError =>
  error instanceof PlatformRequestError && error.status === 429;

/** Seconds a platform's 429 asks to wait, from its `Retry-After` header. */
function platformRetryAfter(error: PlatformRequestError): number | undefined {
  const parsed = Number(error.headers["retry-after"]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Runs `effect`, backing off and retrying whenever the platform answers 429,
 * the way `retryOn429` does for Clerk: the `Retry-After` the platform gave,
 * the default otherwise. Running out fails with `RateLimitExceededError`.
 */
export const retryPlatform429 = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: {
    maxRetries?: number;
    defaultDelayMs?: number;
    onRetry?: (info: { attempt: number; delaySeconds: number }) => Effect.Effect<void>;
  } = {},
): Effect.Effect<A, E | RateLimitExceededError, R> => {
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  const defaultDelayMs = options.defaultDelayMs ?? RETRY_DELAY_MS;
  const backoff = Schedule.recurs(maxRetries).pipe(
    Schedule.setInputType<E>(),
    Schedule.while(({ input }) => isPlatform429(input)),
    Schedule.modifyDelay(({ input }) =>
      Effect.succeed(
        getRetryDelay(isPlatform429(input) ? platformRetryAfter(input) : undefined, defaultDelayMs)
          .delayMs,
      ),
    ),
    Schedule.tap(({ attempt, duration }) =>
      options.onRetry
        ? options.onRetry({ attempt, delaySeconds: Duration.toMillis(duration) / 1000 })
        : Effect.void,
    ),
  );
  return effect.pipe(
    Effect.retry(backoff),
    Effect.catchIf(isPlatform429, () =>
      Effect.fail(new RateLimitExceededError({ attempts: maxRetries })),
    ),
  );
};
