import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { toFailure } from "../../lib/errors.ts";
import { quoteArg } from "../../lib/json-body.ts";
import type { MainServices } from "../../lib/runtime.ts";
import { EXIT_CODE } from "../../startup/errors.ts";
import type { Failure } from "../../startup/failure.ts";
import { captureLog } from "../../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import {
  continueRun,
  latestUserLines,
  listRuns,
  lockFile,
  patchRun,
  readRun,
  startRun,
  type RunRecord,
  type UserLine,
} from "./lib/run-store.ts";
import { keyInstanceId } from "./lib/target.ts";
import {
  type DriveOptions,
  drive,
  realFileSystem,
  recordingTelemetry,
  withoutTerminal,
} from "./test-helpers.ts";
import { undoProgram, type UndoOptions } from "./undo.ts";

const realFs = realFileSystem();

const BAPI_URL = "https://api.clerk.test";

let workDir: string;
let configDir: string;
let runsDir: string;
let requests: { method: string; url: string }[];
/** Clerk IDs the stubbed instance still holds, with each one's last sign-in. */
let instanceUsers: Map<string, number | null>;
/** Clerk IDs whose DELETE fails with a 500. */
let failing: Set<string>;
/** external_id → Clerk ID, for users whose create was in flight. */
let inFlight: Map<string, string>;
/** external_id → the run whose marker Clerk holds on that in-flight user. */
let inFlightMarker: Map<string, string>;
/** Answers a request before the stubbed instance does, when it returns one. */
let intercept: (request: RecordedRequest) => Promise<Response | undefined> | Response | undefined;

const IMPORT_STARTED = "2026-09-01T00:00:00.000Z";
const AFTER_IMPORT = Date.parse("2026-09-02T00:00:00.000Z");

/** The stubbed instance. */
const clerk = (request: RecordedRequest): Response => {
  const url = new URL(request.url);
  const method = request.method;

  if (url.pathname === "/v1/instance") {
    return jsonResponse({ object: "instance", id: "ins_1", environment_type: "development" });
  }
  if (method === "GET" && url.pathname === "/v1/users" && url.searchParams.has("external_id")) {
    return jsonResponse(
      url.searchParams
        .getAll("external_id")
        .map((externalId) => externalId.replace(/^\+/, ""))
        .filter((externalId) => inFlight.has(externalId))
        .map((externalId) => ({
          id: inFlight.get(externalId),
          external_id: externalId,
          private_metadata: { clerkMigrateRun: inFlightMarker.get(externalId) },
        })),
    );
  }
  if (method === "GET" && url.pathname === "/v1/users") {
    const ids = url.searchParams.getAll("user_id");
    return jsonResponse(
      ids
        .filter((id) => instanceUsers.has(id))
        .map((id) => ({ id, last_sign_in_at: instanceUsers.get(id) })),
    );
  }
  if (method === "DELETE") {
    const id = url.pathname.split("/").pop() as string;
    if (failing.has(id)) return jsonResponse({ errors: [{ code: "boom", message: "boom" }] }, 500);
    instanceUsers.delete(id);
    return jsonResponse({ id, deleted: true });
  }
  return new Response("unexpected", { status: 500 });
};

const respond = async (request: RecordedRequest): Promise<Response> => {
  requests.push({ method: request.method, url: request.url });
  return (await intercept(request)) ?? clerk(request);
};

// Under the file's own temp dir (see `src/test/setup.ts`), removed after the file.
beforeEach(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-undo-")));
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "clerk-undo-config-"));
  runsDir = path.join(workDir, "runs");
  fs.mkdirSync(runsDir);
  requests = [];
  failing = new Set();
  inFlight = new Map();
  inFlightMarker = new Map();
  intercept = () => undefined;
  instanceUsers = new Map([
    ["user_a", null],
    ["user_b", AFTER_IMPORT],
  ]);
});

/** Runs a run-store program on the real disk, as another process would. */
const disk = <A, E>(program: Effect.Effect<A, E, MainServices>) =>
  Effect.gen(function* () {
    const exit = yield* drive(
      program,
      fakePlatform({ fileSystem: realFs, spawn: notARepo }).layer,
      { mode: "agent" },
    );
    if (Exit.isFailure(exit)) {
      return yield* Effect.die(new Error(`run-store program failed: ${String(exit.cause)}`));
    }
    return exit.value;
  });

/**
 * Holds the first request `matches` accepts until `act` has run beside the
 * undo, as another process would between two of the undo's requests. Pass
 * the result as the undo's `during`.
 */
const onFirstRequest = (
  matches: (request: RecordedRequest) => boolean,
  act: Effect.Effect<unknown, unknown, MainServices>,
): DriveOptions["during"] => {
  let held = false;
  const acted = Promise.withResolvers<void>();
  intercept = async (request) => {
    if (!held && matches(request)) {
      held = true;
      await acted.promise;
    }
    return undefined;
  };
  return () =>
    Effect.gen(function* () {
      while (!held) yield* Effect.sleep(1);
      yield* Effect.orDie(act);
    }).pipe(Effect.ensuring(Effect.sync(() => acted.resolve())));
};

type RunUndo = {
  env?: Record<string, string>;
  mode?: "human" | "agent";
  stdinIsTerminal?: boolean;
  confirm?: (message: string) => Promise<boolean>;
  during?: DriveOptions["during"];
  /** Replaces the telemetry the undo reports to. */
  telemetry?: ReturnType<typeof recordingTelemetry>;
};

/** `clerk migrate undo` against the stubbed instance, on the real disk. */
const undo = (runId: string, options: UndoOptions = {}, extra: RunUndo = {}) => {
  const program = undoProgram(runId, { ...options, cwd: workDir });
  return drive(
    extra.telemetry ? program.pipe(Effect.provide(extra.telemetry.layer)) : program,
    fakePlatform({
      env: { CLERK_BACKEND_API_URL: BAPI_URL, CLERK_CONFIG_DIR: configDir, ...extra.env },
      fileSystem: realFs,
      spawn: notARepo,
      respond,
      ...(extra.stdinIsTerminal === undefined ? {} : { stdinIsTerminal: extra.stdinIsTerminal }),
      ...(extra.confirm ? { confirm: extra.confirm } : {}),
    }).layer,
    { mode: extra.mode ?? "agent", ...(extra.during ? { during: extra.during } : {}) },
  );
};

/** A reported failure, with the fields any kind may carry readable without narrowing. */
type ReportedFailure = Failure & {
  message: string;
  exitCode?: number;
  examples?: ReadonlyArray<{ command: string; description: string }>;
};

/** What a failed undo reports to the global handler. */
const errorOf = <A, E>(exit: Exit.Exit<A, E>) => {
  expect(Exit.isFailure(exit)).toBe(true);
  return toFailure(failureOf(exit)) as ReportedFailure;
};

/** The exit code an undo that did not fail leaves the process with. */
const exitCodeOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isFailure(exit)) return errorOf(exit).exitCode;
  return (exit.value as { exitCode?: number } | undefined)?.exitCode ?? 0;
};

/** An import into `ins_1` that created two users and failed one. */
const importRun = (overrides: Partial<RunRecord> = {}) =>
  disk(
    Effect.gen(function* () {
      const run = yield* startRun(runsDir, {
        kind: "import",
        target: { instanceId: "ins_1", env: "development" },
        source: "clerk",
      });
      yield* run.update({ startedAt: IMPORT_STARTED });
      yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
      yield* run.append({ sourceId: "b", status: "created", clerkId: "user_b" });
      yield* run.append({ sourceId: "c", status: "failed", error: "taken" });
      const record = yield* run.finish();
      if (Object.keys(overrides).length > 0) yield* run.update(overrides);
      return { ...record, ...overrides };
    }),
  );

/** An import run with these lines, started at `IMPORT_STARTED` unless `started` is false. */
const importWith = (lines: UserLine[], started = true) =>
  disk(
    Effect.gen(function* () {
      const run = yield* openImport();
      if (started) yield* run.update({ startedAt: IMPORT_STARTED });
      for (const line of lines) yield* run.append(line);
      return yield* run.finish();
    }),
  );

const openImport = () =>
  startRun(runsDir, {
    kind: "import",
    target: { instanceId: "ins_1", env: "development" },
    source: "clerk",
  });

const runsOnDisk = () => disk(listRuns(runsDir));
const undoRuns = () =>
  runsOnDisk().pipe(Effect.map((runs) => runs.filter((run) => run.kind === "undo")));
const recordOf = (id: string) => disk(readRun(runsDir, id));

// `user_b` has signed in since the import; the guard on that has its own tests.
const withDir = (extra: UndoOptions = {}): UndoOptions => ({
  secretKey: "sk_test_x",
  includeSignedIn: true,
  runsDir,
  ...extra,
});
const deletes = () => requests.filter((request) => request.method === "DELETE");

/** Stops the undo once its first delete is on disk, as a Ctrl-C would. */
const afterFirstDelete: DriveOptions["during"] = (fiber) =>
  Effect.gen(function* () {
    const deletedOnDisk = () =>
      fs
        .readdirSync(runsDir)
        .some((id) =>
          fs
            .readFileSync(path.join(runsDir, id, "users.ndjson"), { flag: "a+" })
            .includes('"status":"deleted"'),
        );
    while (deletes().length === 0 || !deletedOnDisk()) yield* Effect.sleep(1);
    yield* Fiber.interrupt(fiber);
  });

describe("refusals, all exit 2 and delete nothing", () => {
  it.effect("an unknown run", () =>
    Effect.gen(function* () {
      yield* captureLog;
      expect(exitCodeOf(yield* undo("nope", withDir({ yes: true })))).toBe(EXIT_CODE.USAGE);
    }),
  );

  it.effect("an unknown run lists the same runs folder", () =>
    Effect.gen(function* () {
      yield* captureLog;
      expect(errorOf(yield* undo("nope", withDir({ yes: true }))).message).toContain(
        `clerk migrate runs --runs-dir ${quoteArg(runsDir)}`,
      );
    }),
  );

  it.effect("a run that is not an import", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* disk(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, { kind: "export", target: { platform: "auth0" } });
          return yield* run.finish();
        }),
      );
      expect(errorOf(yield* undo(record.id, withDir({ yes: true }))).message).toMatch(
        /is an export run\. Only an import run can be undone/,
      );
      expect(deletes()).toHaveLength(0);
    }),
  );

  it.effect("a run already undone", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun({ status: "undone", undoneBy: "20260901-000000-beef" });
      expect(errorOf(yield* undo(record.id, withDir({ yes: true }))).message).toMatch(
        /already undone by run 20260901-000000-beef/,
      );
    }),
  );

  it.effect("a key that addresses a different instance, naming both", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun({ target: { instanceId: "ins_other", env: "production" } });
      expect(errorOf(yield* undo(record.id, withDir({ yes: true }))).message).toMatch(
        /imported into instance \(production, ins_other\).*addresses instance \(development, ins_1\)/s,
      );
      expect(deletes()).toHaveLength(0);
    }),
  );

  // `key_` is the identity fallback when GET /v1/instance failed, e.g. rate
  // limited straight after a large import. That is unknown, not different.
  it.effect("an unconfirmed instance is not reported as a different one", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun({
        target: { instanceId: "key_0123456789abcdef", env: "development" },
      });
      const error = errorOf(yield* undo(record.id, withDir({ yes: true })));
      expect(error.message).toContain("Could not confirm");
      expect(error.message).not.toContain("addresses instance");
      expect(deletes()).toHaveLength(0);
    }),
  );

  // The import ran while Clerk could not name the instance; the same key is
  // the same instance once it can.
  it.effect("accepts a run recorded under this key's stand-in ID", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun({
        target: { instanceId: keyInstanceId("sk_test_x"), env: "development" },
      });

      expect(exitCodeOf(yield* undo(record.id, withDir({ yes: true })))).toBe(0);

      expect(deletes()).toHaveLength(2);
    }),
  );

  it.effect("no consent where nobody can be asked: the preview, then the command", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* importRun();

      const error = errorOf(yield* undo(record.id, withDir()));

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain("Pass --yes to confirm");
      expect(captured.err).toContain("Will delete 2 users");
      expect(deletes()).toHaveLength(0);
    }),
  );

  // Nothing is left to delete, but the import is still marked undone.
  it.effect("no consent with every user already gone names the mark, not 0 deletes", () =>
    Effect.gen(function* () {
      yield* captureLog;
      instanceUsers.clear();
      const record = yield* importRun();

      const error = errorOf(yield* undo(record.id, withDir()));

      expect(error.message).toContain(`marks run ${record.id} undone and needs consent`);
      expect(error.message).not.toContain("0 users");
      expect(error.examples?.[0]?.description).toBe(`Mark run ${record.id} undone`);
    }),
  );

  // The preview and the dry run say the same, rather than "Will delete 0 users".
  it.effect("a dry run with every user already gone names the mark, not 0 deletes", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      instanceUsers.clear();
      const record = yield* importRun();

      yield* undo(record.id, withDir({ dryRun: true }));

      const err = stripVTControlCharacters(captured.err);
      expect(err).toContain(`Will mark import run ${record.id} undone: nothing is left to delete.`);
      expect(err).toContain("to mark it undone.");
      expect(err).not.toContain("Will delete 0");
    }),
  );

  // Another process continues the import while the undo previews it.
  describe("the run changing during the preview", () => {
    /** Runs `act` when the undo's preview looks its users up. */
    const duringPreview = (act: Effect.Effect<unknown, unknown, MainServices>) =>
      onFirstRequest((request) => new URL(request.url).searchParams.has("user_id"), act);

    const continueImport = (record: RunRecord) =>
      Effect.gen(function* () {
        const run = yield* continueRun(runsDir, record);
        yield* run.append({ sourceId: "c", status: "created", clerkId: "user_c" });
        yield* run.finish();
      });

    // The run's own folder takes the lock, but the undo run can't be created
    // beside it. `--runs-dir` is never written to by resolveRunsDir.
    // Root writes through 0o555, so the undo run would be created.
    it.effect.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "--json prints the preview, marked writeFailed, when the runs folder can't be written",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          const record = yield* importRun();
          fs.chmodSync(runsDir, 0o555);
          const exit = yield* undo(record.id, withDir({ yes: true, json: true })).pipe(
            Effect.ensuring(Effect.sync(() => fs.chmodSync(runsDir, 0o755))),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          expect(JSON.parse(captured.out)).toMatchObject({
            import: { id: record.id },
            run: null,
            writeFailed: true,
          });
          expect(deletes()).toHaveLength(0);
        }),
    );

    // After the preview, --json always prints its object.
    it.effect("--json prints the preview, marked changed, when another process holds the run", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const record = yield* importRun();
        const during = duringPreview(
          Effect.sync(() => fs.writeFileSync(lockFile(runsDir, record.id), String(process.ppid))),
        );

        expect(
          errorOf(yield* undo(record.id, withDir({ yes: true, json: true }), { during })).message,
        ).toMatch(/in use by another process/);
        expect(JSON.parse(captured.out)).toMatchObject({
          import: { id: record.id },
          changed: true,
        });
        expect(deletes()).toHaveLength(0);
      }),
    );

    it.effect("still running: refused by the import run's lock", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const record = yield* importRun();
        const during = duringPreview(
          Effect.sync(() => fs.writeFileSync(lockFile(runsDir, record.id), String(process.ppid))),
        );

        expect(errorOf(yield* undo(record.id, withDir({ yes: true }), { during })).message).toMatch(
          /in use by another process/,
        );
        expect(deletes()).toHaveLength(0);
        expect((yield* recordOf(record.id))?.status).not.toBe("undone");
      }),
    );

    it.effect("finished: refused because the preview is out of date", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const record = yield* importRun();
        const during = duringPreview(continueImport(record));

        expect(errorOf(yield* undo(record.id, withDir({ yes: true }), { during })).message).toMatch(
          /preview is out of date/,
        );
        expect(deletes()).toHaveLength(0);
        expect(fs.existsSync(lockFile(runsDir, record.id))).toBe(false);
      }),
    );

    // After the preview, --json always prints its object.
    it.effect("--json prints the preview, marked changed, when it is out of date", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const record = yield* importRun();
        const during = duringPreview(continueImport(record));

        expect(
          errorOf(yield* undo(record.id, withDir({ yes: true, json: true }), { during })).message,
        ).toMatch(/preview is out of date/);
        expect(JSON.parse(captured.out)).toMatchObject({
          import: { id: record.id },
          changed: true,
        });
      }),
    );

    // --yes agreed to the preview's count, not to someone who signed in since.
    it.effect("refuses when a user signs in after the preview, without --include-signed-in", () =>
      Effect.gen(function* () {
        yield* captureLog;
        instanceUsers.set("user_b", null);
        const record = yield* importRun();
        let lookups = 0;
        intercept = (request) => {
          if (new URL(request.url).searchParams.has("user_id") && lookups++ === 1)
            instanceUsers.set("user_a", AFTER_IMPORT);
          return undefined;
        };

        expect(
          errorOf(yield* undo(record.id, withDir({ yes: true, includeSignedIn: false }))).message,
        ).toMatch(/1 more user the import created signed in after the preview/);
        expect(deletes()).toHaveLength(0);
        expect((yield* recordOf(record.id))?.status).not.toBe("undone");
      }),
    );

    // Past the preview, --json still prints its object, whatever happens next.
    it.effect("--json prints the preview, marked, when the recheck itself fails", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        instanceUsers.set("user_b", null);
        const record = yield* importRun();
        let lookups = 0;
        intercept = (request) =>
          new URL(request.url).searchParams.has("user_id") && lookups++ === 1
            ? jsonResponse({ errors: [{ code: "boom", message: "boom" }] }, 500)
            : undefined;

        const exit = yield* undo(
          record.id,
          withDir({ yes: true, includeSignedIn: false, json: true }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(JSON.parse(captured.out)).toMatchObject({
          import: { id: record.id },
          recheckFailed: true,
        });
        expect(deletes()).toHaveLength(0);
      }),
    );

    it.effect("--include-signed-in deletes a user who signed in after the preview", () =>
      Effect.gen(function* () {
        yield* captureLog;
        instanceUsers.set("user_b", null);
        const record = yield* importRun();
        let lookups = 0;
        intercept = (request) => {
          if (new URL(request.url).searchParams.has("user_id") && lookups++ === 0)
            instanceUsers.set("user_a", AFTER_IMPORT);
          return undefined;
        };

        yield* undo(record.id, withDir({ yes: true, includeSignedIn: true }));

        expect(deletes()).toHaveLength(2);
      }),
    );

    it.effect("undone by another undo: refused, and its undo is kept", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const record = yield* importRun();
        const during = duringPreview(
          patchRun(runsDir, record.id, { status: "undone", undoneBy: "20260901-000000-beef" }),
        );

        expect(errorOf(yield* undo(record.id, withDir({ yes: true }), { during })).message).toMatch(
          /already undone by run 20260901-000000-beef/,
        );
        expect(deletes()).toHaveLength(0);
        expect((yield* recordOf(record.id))?.undoneBy).toBe("20260901-000000-beef");
        expect(yield* undoRuns()).toHaveLength(0);
      }),
    );
  });
});

describe("--dry-run", () => {
  it.effect("previews the deletes and how many users signed in since, and deletes nothing", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* importRun();

      yield* undo(record.id, withDir({ dryRun: true }));

      expect(captured.err).toContain("Target: development instance ins_1");
      expect(captured.err).toContain("Will delete 2 users");
      expect(captured.err).toContain("1 of them has signed in since the import");
      expect(deletes()).toHaveLength(0);
      expect(yield* runsOnDisk()).toHaveLength(1);
    }),
  );

  // `run` is the undo's own run, as an import's is: null until one is written.
  it.effect("--json returns the target, the import, no run yet, and the preview", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* importRun();

      yield* undo(record.id, withDir({ dryRun: true, json: true }));

      expect(JSON.parse(captured.out)).toMatchObject({
        target: { instanceId: "ins_1", keySource: "--secret-key" },
        import: { id: record.id },
        run: null,
        preview: { toDelete: 2, signedInSince: 1, alreadyGone: 0, alreadyDeleted: 0 },
        dryRun: true,
      });
    }),
  );
});

describe("another undo during the preview", () => {
  it.effect("refuses when another undo started an undo run on the import", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun();
      // The other undo gets its lock between this one's preview and its own.
      const during = onFirstRequest(
        (request) => request.method === "GET" && request.url.includes("/v1/users"),
        Effect.gen(function* () {
          const other = yield* startRun(runsDir, {
            kind: "undo",
            target: { instanceId: "ins_1", env: "development" },
            undoes: record.id,
            source: "clerk",
          });
          yield* other.append({ sourceId: "a", clerkId: "user_a", status: "deleted" });
          yield* other.append({
            sourceId: "b",
            clerkId: "user_b",
            status: "failed",
            error: "boom",
          });
          yield* other.finish();
        }),
      );

      const error = errorOf(yield* undo(record.id, withDir({ yes: true }), { during }));

      expect(error.message).toContain("preview is out of date");
      expect(deletes()).toHaveLength(0);
      expect(yield* undoRuns()).toHaveLength(1);
    }),
  );
});

describe("stopped part-way", () => {
  // One delete a second, so the Ctrl-C lands before the second one goes out.
  const slow = { env: { CLERK_MIGRATE_RATE_LIMIT: "1" }, during: afterFirstDelete };

  // The deletes still queued are interrupted; the undo must not read as done.
  it.effect("a Ctrl-C during the deletes leaves the undo unfinished, as interrupted", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun();

      const exit = yield* undo(record.id, withDir({ yes: true }), slow);

      expect(Exit.hasInterrupts(exit)).toBe(true);
      const undoRun = (yield* undoRuns())[0];
      expect(undoRun?.finishedAt).toBeUndefined();
      expect(fs.existsSync(path.join(runsDir, undoRun?.id ?? "", "lock"))).toBe(false);
      expect((yield* recordOf(record.id))?.status).not.toBe("undone");
    }),
  );

  // A script reads `run` to find the undo's folder.
  it.effect("--json names the undo run a Ctrl-C left on disk", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* importRun();

      const exit = yield* undo(record.id, withDir({ yes: true, json: true }), slow);

      expect(Exit.hasInterrupts(exit)).toBe(true);
      const undoRun = (yield* undoRuns())[0];
      // As it stands on disk, not as it opened: counted from its lines.
      const printed = JSON.parse(captured.out) as { run: RunRecord };
      expect(printed).toMatchObject({
        stopped: true,
        run: { id: undoRun?.id, state: "interrupted" },
      });
      expect(printed.run.counts.deleted).toBe(
        (yield* disk(latestUserLines(runsDir, undoRun!.id))).size,
      );
      expect(printed.run.counts.deleted).toBeGreaterThan(0);
    }),
  );
});

// `CLERK_MODE=human` with no terminal: the prompt would fail to open one and spin.
describe("forced human mode with no terminal", () => {
  it.effect("refuses for consent rather than prompting", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun();
      // The probe opens the real `/dev/tty`, which a test can't take away.
      yield* withoutTerminal;

      const exit = yield* undo(record.id, withDir(), { mode: "human", stdinIsTerminal: false });

      expect(errorOf(exit).message).toMatch(/needs consent/);
      expect(deletes()).toHaveLength(0);
    }),
  );
});

describe("users who signed in since the import", () => {
  it.effect("--yes alone refuses to delete them, and deletes nothing", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun();

      const error = errorOf(yield* undo(record.id, withDir({ yes: true, includeSignedIn: false })));

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain("1 user the import created has signed in since");
      expect(error.examples?.[0]?.command).toContain("--yes --include-signed-in");
      expect(deletes()).toHaveLength(0);
    }),
  );

  // `consent` alone would tell a script to retry with --yes, which it gave.
  it.effect("--yes --json marks the refusal as needing --include-signed-in", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* importRun();

      expect(
        errorOf(yield* undo(record.id, withDir({ yes: true, json: true, includeSignedIn: false })))
          .message,
      ).toContain("--include-signed-in");

      expect(JSON.parse(captured.out)).toMatchObject({
        consent: "required",
        includeSignedIn: "required",
      });
    }),
  );

  // Without them the suggested command looks in the default runs folder, or
  // reaches another instance, and refuses.
  it.effect("the suggested command keeps the runs folder and the key", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun();

      const error = errorOf(yield* undo(record.id, withDir({ yes: true, includeSignedIn: false })));

      expect(error.examples?.[0]?.command).toBe(
        `clerk migrate undo ${record.id} --yes --include-signed-in --secret-key <key> --runs-dir ${quoteArg(runsDir)}`,
      );
    }),
  );

  it.effect("--include-signed-in deletes them too", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun();

      yield* undo(record.id, withDir({ yes: true, includeSignedIn: true }));

      expect(deletes()).toHaveLength(2);
    }),
  );
});

describe("deleting", () => {
  const deletedIds = () => deletes().map((request) => request.url.split("/").pop());

  // The run stopped with this user's POST /v1/users in flight: Clerk created
  // it, but its ID never reached the run record.
  it.effect("finds a user whose create was in flight by external_id, and deletes it", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importWith([
        { sourceId: "a", status: "created", clerkId: "user_a" },
        { sourceId: "d", status: "creating" },
        { sourceId: "e", status: "creating" },
      ]);
      inFlight.set("d", "user_d");
      inFlightMarker.set("d", record.id);
      instanceUsers.set("user_d", null);

      yield* undo(record.id, withDir({ yes: true }));

      expect(deletedIds()).toEqual(expect.arrayContaining(["user_a", "user_d"]));
      expect(deletes()).toHaveLength(2);
    }),
  );

  // Same source ID, but no marker from this run: an app or another tool's user.
  it.effect("leaves an in-flight match that does not carry the run's marker", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importWith(
        [
          { sourceId: "a", status: "created", clerkId: "user_a" },
          { sourceId: "d", status: "creating" },
        ],
        false,
      );
      inFlight.set("d", "user_d");
      instanceUsers.set("user_d", null);

      yield* undo(record.id, withDir({ yes: true }));

      expect(deletedIds()).toEqual(["user_a"]);
    }),
  );

  // Run A stopped with d's create in flight; a later run B then created d.
  // The user Clerk holds is B's, so undoing A leaves it alone.
  it.effect("leaves an in-flight user that another import run records as created", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const recordA = yield* importWith(
        [
          { sourceId: "a", status: "created", clerkId: "user_a" },
          { sourceId: "d", status: "creating" },
        ],
        false,
      );
      const recordB = yield* importWith(
        [{ sourceId: "d", status: "created", clerkId: "user_d" }],
        false,
      );
      inFlight.set("d", "user_d");
      inFlightMarker.set("d", recordB.id);
      instanceUsers.set("user_d", null);

      yield* undo(recordA.id, withDir({ yes: true }));

      expect(deletedIds()).toEqual(["user_a"]);
    }),
  );

  // The instance is over its limit for every delete, not just the one that hit it.
  it.effect("holds every other delete through a 429's wait", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun();
      let elapsed = 0;
      const deletedAt: number[] = [];
      intercept = (request) => {
        if (request.method !== "DELETE") return undefined;
        deletedAt.push(elapsed);
        if (deletedAt.length !== 1) return undefined;
        return new Response(JSON.stringify({ errors: [{ code: "x", message: "slow down" }] }), {
          status: 429,
          headers: { "retry-after": "1" },
        });
      };

      yield* undo(record.id, withDir({ yes: true }), {
        env: { CLERK_MIGRATE_CONCURRENCY_LIMIT: "1" },
        during: () =>
          Effect.forever(
            Effect.sleep(10).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  elapsed += 10;
                }),
              ),
            ),
          ),
      });

      expect(deletedAt).toHaveLength(3);
      expect(deletedAt.slice(1).every((at) => at - deletedAt[0]! >= 900)).toBe(true);
    }),
  );

  it.effect(
    "deletes what the import created, records an undo run, and marks the import undone",
    () =>
      Effect.gen(function* () {
        yield* captureLog;
        const record = yield* importRun();

        const exit = yield* undo(record.id, withDir({ yes: true }));

        expect(
          deletes()
            .map((request) => new URL(request.url).pathname)
            .sort(),
        ).toEqual(["/v1/users/user_a", "/v1/users/user_b"]);
        const undoRun = (yield* undoRuns())[0];
        expect(undoRun).toMatchObject({
          status: "complete",
          undoes: record.id,
          counts: { deleted: 2 },
        });
        expect(yield* recordOf(record.id)).toMatchObject({
          status: "undone",
          undoneBy: undoRun?.id,
        });
        expect(exitCodeOf(exit)).toBe(0);
      }),
  );

  it.effect("counts a user already gone from the instance as deleted, without asking Clerk", () =>
    Effect.gen(function* () {
      yield* captureLog;
      instanceUsers.delete("user_a");
      const record = yield* importRun();

      yield* undo(record.id, withDir({ yes: true }));

      expect(deletes()).toHaveLength(1);
      expect((yield* recordOf(record.id))?.status).toBe("undone");
    }),
  );

  // Run later, the exported key may be gone: the retry names it as a placeholder.
  it.effect("a failed delete with an exported key suggests the retry with the key", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      failing.add("user_b");
      const record = yield* importRun();

      yield* undo(record.id, withDir({ yes: true, secretKey: undefined }), {
        env: { CLERK_SECRET_KEY: "sk_test_x" },
      });

      expect(stripVTControlCharacters(captured.err)).toContain(
        `\`clerk migrate undo ${record.id} --secret-key <key> --runs-dir ${quoteArg(runsDir)}\` again to retry the users that failed`,
      );
    }),
  );

  it.effect("a failed delete leaves the undo partial, exits 1, and a re-run continues it", () =>
    Effect.gen(function* () {
      yield* captureLog;
      failing.add("user_b");
      const record = yield* importRun();

      expect(exitCodeOf(yield* undo(record.id, withDir({ yes: true })))).toBe(1);
      const [partial] = yield* undoRuns();
      expect(partial).toMatchObject({ status: "partial", counts: { deleted: 1, failed: 1 } });
      expect((yield* recordOf(record.id))?.status).toBe("partial");

      failing.clear();
      requests = [];
      expect(exitCodeOf(yield* undo(record.id, withDir({ yes: true })))).toBe(0);

      // Only the user that failed is retried, in the same undo run.
      expect(deletes().map((request) => new URL(request.url).pathname)).toEqual([
        "/v1/users/user_b",
      ]);
      const again = yield* undoRuns();
      expect(again).toHaveLength(1);
      expect(again[0]).toMatchObject({ id: partial?.id, status: "complete" });
      expect((yield* disk(latestUserLines(runsDir, partial!.id))).get("b")?.status).toBe("deleted");
      expect((yield* recordOf(record.id))?.status).toBe("undone");
    }),
  );

  // `runs <undo-id>` builds the undo's retry from its record: the key this
  // attempt used, not the first one's `.env`, which may not be there.
  it.effect("a continued undo records its own key source", () =>
    Effect.gen(function* () {
      yield* captureLog;
      failing.add("user_b");
      const record = yield* importRun();
      yield* undo(record.id, withDir({ yes: true }));
      const [partial] = yield* undoRuns();
      yield* disk(
        patchRun(runsDir, partial!.id, { target: { ...partial!.target, keySource: ".env" } }),
      );

      yield* undo(record.id, withDir({ yes: true }));

      expect((yield* recordOf(partial!.id))?.target.keySource).toBe("--secret-key");
    }),
  );

  it.effect("--json --yes returns the undo run and the result", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* importRun();

      yield* undo(record.id, withDir({ yes: true, json: true }));

      const out = JSON.parse(captured.out);
      // The import as it is now: undone, by this undo.
      expect(out.import).toMatchObject({ id: record.id, status: "undone", undoneBy: out.run.id });
      expect(out).toMatchObject({
        run: { kind: "undo", undoes: record.id, status: "complete" },
        result: { deleted: 2, failed: 0, errors: [] },
      });
    }),
  );
});

describe("telemetry", () => {
  /**
   * Runs the undo with what it reports to telemetry recorded, and the exit
   * code the process is left with.
   */
  const send = (runId: string, options: UndoOptions) =>
    Effect.gen(function* () {
      const telemetry = recordingTelemetry();
      const exit = yield* undo(runId, options, { telemetry });
      return { ...telemetry, exitCode: exitCodeOf(exit), failed: Exit.isFailure(exit) };
    });

  it.effect("a finished undo ends at done, naming the import's source and instance", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const sent = yield* send((yield* importRun()).id, withDir({ yes: true }));
      expect(sent).toMatchObject({ failed: false, exitCode: 0, softExits: [] });
      expect(sent.stages.at(-1)).toBe("done");
      expect(sent.sources.at(-1)).toBe("clerk");
      expect(sent.targets.at(-1)).toMatchObject({ instanceId: "ins_1" });
    }),
  );

  it.effect("an undo with deletes left is coded", () =>
    Effect.gen(function* () {
      yield* captureLog;
      failing.add("user_a");
      const sent = yield* send((yield* importRun()).id, withDir({ yes: true }));
      expect(sent.exitCode).not.toBe(0);
      expect(sent.stages.at(-1)).toBe("done");
      expect(sent.softExits).toEqual([["error", "migrate_undo_incomplete"]]);
    }),
  );

  it.effect.each([
    ["a dry run", { dryRun: true }, "migrate_dry_run"],
    ["no consent where nobody can be asked", {}, "migrate_confirm"],
  ] as const)("%s stops at its stage", ([_label, extra, stage]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const sent = yield* send((yield* importRun()).id, withDir(extra));
      expect(sent.stages.at(-1)).toBe(stage);
    }),
  );

  it.effect("an unknown run stops at migrate_run_lookup", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const sent = yield* send("20260101-000000-nope", withDir({ yes: true }));
      expect(sent.stages.at(-1)).toBe("migrate_run_lookup");
    }),
  );

  // Recorded before resolution, so a failed one still names the run's instance.
  it.effect("a target that fails to resolve still names the run's instance", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* importRun({
        target: { instanceId: "ins_recorded", env: "development" },
      });
      const sent = yield* send(record.id, withDir({ yes: true, instance: "prod" }));
      expect(sent.stages.at(-1)).toBe("migrate_target");
      expect(sent.targets[0]).toMatchObject({ instanceId: "ins_recorded" });
    }),
  );
});
