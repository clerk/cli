import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Exit, Fiber } from "effect";
import { toFailure } from "../../lib/errors.ts";
import { quoteArg } from "../../lib/json-body.ts";
import { _setConfigDir } from "../../startup/config.ts";
import { EXIT_CODE } from "../../startup/errors.ts";
import { CommandFailure, type Failure } from "../../startup/failure.ts";
import { _resetMode } from "../../startup/mode.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { captureTelemetryPayload, useCaptureLog } from "../../test/lib/stubs.ts";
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
import { terminal } from "./lib/terminal.ts";
import { type DriveOptions, driveEffect, realFileSystem } from "./test-helpers.ts";
import { undoProgram, type UndoOptions } from "./undo.ts";

const captured = useCaptureLog();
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

beforeEach(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-undo-")));
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "clerk-undo-config-"));
  _setConfigDir(configDir);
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

afterEach(() => {
  _setConfigDir(undefined);
  _resetMode();
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(configDir, { recursive: true, force: true });
});

/** Runs a run-store program on the real disk, as another process would. */
const disk = async <A, E>(program: Parameters<typeof driveEffect<A, E>>[0]): Promise<A> => {
  const exit = await driveEffect(
    program,
    fakePlatform({ fileSystem: realFs, spawn: notARepo }).layer,
    { mode: "agent" },
  );
  if (Exit.isFailure(exit)) throw new Error(`run-store program failed: ${String(exit.cause)}`);
  return exit.value;
};

type RunUndo = {
  env?: Record<string, string>;
  mode?: "human" | "agent";
  stdinIsTerminal?: boolean;
  confirm?: (message: string) => Promise<boolean>;
  during?: DriveOptions["during"];
};

/** `clerk migrate undo` against the stubbed instance, on the real disk. */
const undo = (runId: string, options: UndoOptions = {}, extra: RunUndo = {}) =>
  driveEffect(
    undoProgram(runId, { ...options, cwd: workDir }),
    fakePlatform({
      env: { CLERK_BACKEND_API_URL: BAPI_URL, ...extra.env },
      fileSystem: realFs,
      spawn: notARepo,
      respond,
      ...(extra.stdinIsTerminal === undefined ? {} : { stdinIsTerminal: extra.stdinIsTerminal }),
      ...(extra.confirm ? { confirm: extra.confirm } : {}),
    }).layer,
    { mode: extra.mode ?? "agent", ...(extra.during ? { during: extra.during } : {}) },
  );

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
const undoRuns = async () => (await runsOnDisk()).filter((run) => run.kind === "undo");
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
  test("an unknown run", async () => {
    expect(exitCodeOf(await undo("nope", withDir({ yes: true })))).toBe(EXIT_CODE.USAGE);
  });

  test("an unknown run lists the same runs folder", async () => {
    expect(errorOf(await undo("nope", withDir({ yes: true }))).message).toContain(
      `clerk migrate runs --runs-dir ${quoteArg(runsDir)}`,
    );
  });

  test("a run that is not an import", async () => {
    const record = await disk(
      Effect.gen(function* () {
        const run = yield* startRun(runsDir, { kind: "export", target: { platform: "auth0" } });
        return yield* run.finish();
      }),
    );
    expect(errorOf(await undo(record.id, withDir({ yes: true }))).message).toMatch(
      /is an export run\. Only an import run can be undone/,
    );
    expect(deletes()).toHaveLength(0);
  });

  test("a run already undone", async () => {
    const record = await importRun({ status: "undone", undoneBy: "20260901-000000-beef" });
    expect(errorOf(await undo(record.id, withDir({ yes: true }))).message).toMatch(
      /already undone by run 20260901-000000-beef/,
    );
  });

  test("a key that addresses a different instance, naming both", async () => {
    const record = await importRun({ target: { instanceId: "ins_other", env: "production" } });
    expect(errorOf(await undo(record.id, withDir({ yes: true }))).message).toMatch(
      /imported into instance \(production, ins_other\).*addresses instance \(development, ins_1\)/s,
    );
    expect(deletes()).toHaveLength(0);
  });

  // `key_` is the identity fallback when GET /v1/instance failed, e.g. rate
  // limited straight after a large import. That is unknown, not different.
  test("an unconfirmed instance is not reported as a different one", async () => {
    const record = await importRun({
      target: { instanceId: "key_0123456789abcdef", env: "development" },
    });
    const error = errorOf(await undo(record.id, withDir({ yes: true })));
    expect(error.message).toContain("Could not confirm");
    expect(error.message).not.toContain("addresses instance");
    expect(deletes()).toHaveLength(0);
  });

  // The import ran while Clerk could not name the instance; the same key is
  // the same instance once it can.
  test("accepts a run recorded under this key's stand-in ID", async () => {
    const record = await importRun({
      target: { instanceId: keyInstanceId("sk_test_x"), env: "development" },
    });

    expect(exitCodeOf(await undo(record.id, withDir({ yes: true })))).toBe(0);

    expect(deletes()).toHaveLength(2);
  });

  test("no consent where nobody can be asked: the preview, then the command", async () => {
    const record = await importRun();

    const error = errorOf(await undo(record.id, withDir()));

    expect(error.exitCode).toBe(EXIT_CODE.USAGE);
    expect(error.message).toContain("Pass --yes to confirm");
    expect(captured.err).toContain("Will delete 2 users");
    expect(deletes()).toHaveLength(0);
  });

  // Nothing is left to delete, but the import is still marked undone.
  test("no consent with every user already gone names the mark, not 0 deletes", async () => {
    instanceUsers.clear();
    const record = await importRun();

    const error = errorOf(await undo(record.id, withDir()));

    expect(error.message).toContain(`marks run ${record.id} undone and needs consent`);
    expect(error.message).not.toContain("0 users");
    expect(error.examples?.[0]?.description).toBe(`Mark run ${record.id} undone`);
  });

  // The preview and the dry run say the same, rather than "Will delete 0 users".
  test("a dry run with every user already gone names the mark, not 0 deletes", async () => {
    instanceUsers.clear();
    const record = await importRun();

    await undo(record.id, withDir({ dryRun: true }));

    const err = Bun.stripANSI(captured.err);
    expect(err).toContain(`Will mark import run ${record.id} undone: nothing is left to delete.`);
    expect(err).toContain("to mark it undone.");
    expect(err).not.toContain("Will delete 0");
  });

  // Another process continues the import while the undo previews it.
  describe("the run changing during the preview", () => {
    const duringPreview = (act: () => Promise<unknown> | void) => {
      let acted = false;
      intercept = async (request) => {
        if (!acted && new URL(request.url).searchParams.has("user_id")) {
          acted = true;
          await act();
        }
        return undefined;
      };
    };

    const continueImport = (record: RunRecord) => () =>
      disk(
        Effect.gen(function* () {
          const run = yield* continueRun(runsDir, record);
          yield* run.append({ sourceId: "c", status: "created", clerkId: "user_c" });
          yield* run.finish();
        }),
      );

    // The run's own folder takes the lock, but the undo run can't be created
    // beside it. `--runs-dir` is never written to by resolveRunsDir.
    // Root writes through 0o555, so the undo run would be created.
    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "--json prints the preview, marked writeFailed, when the runs folder can't be written",
      async () => {
        const record = await importRun();
        fs.chmodSync(runsDir, 0o555);
        let exit;
        try {
          exit = await undo(record.id, withDir({ yes: true, json: true }));
        } finally {
          fs.chmodSync(runsDir, 0o755);
        }
        expect(Exit.isFailure(exit)).toBe(true);
        expect(JSON.parse(captured.out)).toMatchObject({
          import: { id: record.id },
          run: null,
          writeFailed: true,
        });
        expect(deletes()).toHaveLength(0);
      },
    );

    // After the preview, --json always prints its object.
    test("--json prints the preview, marked changed, when another process holds the run", async () => {
      const record = await importRun();
      duringPreview(() => fs.writeFileSync(lockFile(runsDir, record.id), String(process.ppid)));

      expect(errorOf(await undo(record.id, withDir({ yes: true, json: true }))).message).toMatch(
        /in use by another process/,
      );
      expect(JSON.parse(captured.out)).toMatchObject({ import: { id: record.id }, changed: true });
      expect(deletes()).toHaveLength(0);
    });

    test("still running: refused by the import run's lock", async () => {
      const record = await importRun();
      duringPreview(() => fs.writeFileSync(lockFile(runsDir, record.id), String(process.ppid)));

      expect(errorOf(await undo(record.id, withDir({ yes: true }))).message).toMatch(
        /in use by another process/,
      );
      expect(deletes()).toHaveLength(0);
      expect((await recordOf(record.id))?.status).not.toBe("undone");
    });

    test("finished: refused because the preview is out of date", async () => {
      const record = await importRun();
      duringPreview(continueImport(record));

      expect(errorOf(await undo(record.id, withDir({ yes: true }))).message).toMatch(
        /preview is out of date/,
      );
      expect(deletes()).toHaveLength(0);
      expect(fs.existsSync(lockFile(runsDir, record.id))).toBe(false);
    });

    // After the preview, --json always prints its object.
    test("--json prints the preview, marked changed, when it is out of date", async () => {
      const record = await importRun();
      duringPreview(continueImport(record));

      expect(errorOf(await undo(record.id, withDir({ yes: true, json: true }))).message).toMatch(
        /preview is out of date/,
      );
      expect(JSON.parse(captured.out)).toMatchObject({ import: { id: record.id }, changed: true });
    });

    // --yes agreed to the preview's count, not to someone who signed in since.
    test("refuses when a user signs in after the preview, without --include-signed-in", async () => {
      instanceUsers.set("user_b", null);
      const record = await importRun();
      let lookups = 0;
      intercept = (request) => {
        if (new URL(request.url).searchParams.has("user_id") && lookups++ === 1)
          instanceUsers.set("user_a", AFTER_IMPORT);
        return undefined;
      };

      expect(
        errorOf(await undo(record.id, withDir({ yes: true, includeSignedIn: false }))).message,
      ).toMatch(/1 more user the import created signed in after the preview/);
      expect(deletes()).toHaveLength(0);
      expect((await recordOf(record.id))?.status).not.toBe("undone");
    });

    // Past the preview, --json still prints its object, whatever happens next.
    test("--json prints the preview, marked, when the recheck itself fails", async () => {
      instanceUsers.set("user_b", null);
      const record = await importRun();
      let lookups = 0;
      intercept = (request) =>
        new URL(request.url).searchParams.has("user_id") && lookups++ === 1
          ? jsonResponse({ errors: [{ code: "boom", message: "boom" }] }, 500)
          : undefined;

      const exit = await undo(
        record.id,
        withDir({ yes: true, includeSignedIn: false, json: true }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.parse(captured.out)).toMatchObject({
        import: { id: record.id },
        recheckFailed: true,
      });
      expect(deletes()).toHaveLength(0);
    });

    test("--include-signed-in deletes a user who signed in after the preview", async () => {
      instanceUsers.set("user_b", null);
      const record = await importRun();
      let lookups = 0;
      intercept = (request) => {
        if (new URL(request.url).searchParams.has("user_id") && lookups++ === 0)
          instanceUsers.set("user_a", AFTER_IMPORT);
        return undefined;
      };

      await undo(record.id, withDir({ yes: true, includeSignedIn: true }));

      expect(deletes()).toHaveLength(2);
    });

    test("undone by another undo: refused, and its undo is kept", async () => {
      const record = await importRun();
      duringPreview(() =>
        disk(patchRun(runsDir, record.id, { status: "undone", undoneBy: "20260901-000000-beef" })),
      );

      expect(errorOf(await undo(record.id, withDir({ yes: true }))).message).toMatch(
        /already undone by run 20260901-000000-beef/,
      );
      expect(deletes()).toHaveLength(0);
      expect((await recordOf(record.id))?.undoneBy).toBe("20260901-000000-beef");
      expect(await undoRuns()).toHaveLength(0);
    });
  });
});

describe("--dry-run", () => {
  test("previews the deletes and how many users signed in since, and deletes nothing", async () => {
    const record = await importRun();

    await undo(record.id, withDir({ dryRun: true }));

    expect(captured.err).toContain("Target: development instance ins_1");
    expect(captured.err).toContain("Will delete 2 users");
    expect(captured.err).toContain("1 of them has signed in since the import");
    expect(deletes()).toHaveLength(0);
    expect(await runsOnDisk()).toHaveLength(1);
  });

  // `run` is the undo's own run, as an import's is: null until one is written.
  test("--json returns the target, the import, no run yet, and the preview", async () => {
    const record = await importRun();

    await undo(record.id, withDir({ dryRun: true, json: true }));

    expect(JSON.parse(captured.out)).toMatchObject({
      target: { instanceId: "ins_1", keySource: "--secret-key" },
      import: { id: record.id },
      run: null,
      preview: { toDelete: 2, signedInSince: 1, alreadyGone: 0, alreadyDeleted: 0 },
      dryRun: true,
    });
  });
});

describe("another undo during the preview", () => {
  test("refuses when another undo started an undo run on the import", async () => {
    const record = await importRun();
    let raced = false;
    intercept = async (request) => {
      // The other undo gets its lock between this one's preview and its own.
      if (!raced && request.method === "GET" && request.url.includes("/v1/users")) {
        raced = true;
        await disk(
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
      }
      return undefined;
    };

    const error = errorOf(await undo(record.id, withDir({ yes: true })));

    expect(error.message).toContain("preview is out of date");
    expect(deletes()).toHaveLength(0);
    expect(await undoRuns()).toHaveLength(1);
  });
});

describe("stopped part-way", () => {
  // One delete a second, so the Ctrl-C lands before the second one goes out.
  const slow = { env: { CLERK_MIGRATE_RATE_LIMIT: "1" }, during: afterFirstDelete };

  // The deletes still queued are interrupted; the undo must not read as done.
  test("a Ctrl-C during the deletes leaves the undo unfinished, as interrupted", async () => {
    const record = await importRun();

    const exit = await undo(record.id, withDir({ yes: true }), slow);

    expect(Exit.hasInterrupts(exit)).toBe(true);
    const undoRun = (await undoRuns())[0];
    expect(undoRun?.finishedAt).toBeUndefined();
    expect(fs.existsSync(path.join(runsDir, undoRun?.id ?? "", "lock"))).toBe(false);
    expect((await recordOf(record.id))?.status).not.toBe("undone");
  });

  // A script reads `run` to find the undo's folder.
  test("--json names the undo run a Ctrl-C left on disk", async () => {
    const record = await importRun();

    const exit = await undo(record.id, withDir({ yes: true, json: true }), slow);

    expect(Exit.hasInterrupts(exit)).toBe(true);
    const undoRun = (await undoRuns())[0];
    // As it stands on disk, not as it opened: counted from its lines.
    const printed = JSON.parse(captured.out) as { run: RunRecord };
    expect(printed).toMatchObject({
      stopped: true,
      run: { id: undoRun?.id, state: "interrupted" },
    });
    expect(printed.run.counts.deleted).toBe(
      (await disk(latestUserLines(runsDir, undoRun!.id))).size,
    );
    expect(printed.run.counts.deleted).toBeGreaterThan(0);
  });
});

// `CLERK_MODE=human` with no terminal: the prompt would fail to open one and spin.
describe("forced human mode with no terminal", () => {
  const available = spyOn(terminal, "available");
  afterAll(() => available.mockRestore());

  test("refuses for consent rather than prompting", async () => {
    const record = await importRun();
    available.mockReturnValue(false);

    const exit = await undo(record.id, withDir(), { mode: "human", stdinIsTerminal: false });

    expect(errorOf(exit).message).toMatch(/needs consent/);
    expect(deletes()).toHaveLength(0);
  });
});

describe("users who signed in since the import", () => {
  test("--yes alone refuses to delete them, and deletes nothing", async () => {
    const record = await importRun();

    const error = errorOf(await undo(record.id, withDir({ yes: true, includeSignedIn: false })));

    expect(error.exitCode).toBe(EXIT_CODE.USAGE);
    expect(error.message).toContain("1 user the import created has signed in since");
    expect(error.examples?.[0]?.command).toContain("--yes --include-signed-in");
    expect(deletes()).toHaveLength(0);
  });

  // `consent` alone would tell a script to retry with --yes, which it gave.
  test("--yes --json marks the refusal as needing --include-signed-in", async () => {
    const record = await importRun();

    expect(
      errorOf(await undo(record.id, withDir({ yes: true, json: true, includeSignedIn: false })))
        .message,
    ).toContain("--include-signed-in");

    expect(JSON.parse(captured.out)).toMatchObject({
      consent: "required",
      includeSignedIn: "required",
    });
  });

  // Without them the suggested command looks in the default runs folder, or
  // reaches another instance, and refuses.
  test("the suggested command keeps the runs folder and the key", async () => {
    const record = await importRun();

    const error = errorOf(await undo(record.id, withDir({ yes: true, includeSignedIn: false })));

    expect(error.examples?.[0]?.command).toBe(
      `clerk migrate undo ${record.id} --yes --include-signed-in --secret-key <key> --runs-dir ${quoteArg(runsDir)}`,
    );
  });

  test("--include-signed-in deletes them too", async () => {
    const record = await importRun();

    await undo(record.id, withDir({ yes: true, includeSignedIn: true }));

    expect(deletes()).toHaveLength(2);
  });
});

describe("deleting", () => {
  const deletedIds = () => deletes().map((request) => request.url.split("/").pop());

  // The run stopped with this user's POST /v1/users in flight: Clerk created
  // it, but its ID never reached the run record.
  test("finds a user whose create was in flight by external_id, and deletes it", async () => {
    const record = await importWith([
      { sourceId: "a", status: "created", clerkId: "user_a" },
      { sourceId: "d", status: "creating" },
      { sourceId: "e", status: "creating" },
    ]);
    inFlight.set("d", "user_d");
    inFlightMarker.set("d", record.id);
    instanceUsers.set("user_d", null);

    await undo(record.id, withDir({ yes: true }));

    expect(deletedIds()).toEqual(expect.arrayContaining(["user_a", "user_d"]));
    expect(deletes()).toHaveLength(2);
  });

  // Same source ID, but no marker from this run: an app or another tool's user.
  test("leaves an in-flight match that does not carry the run's marker", async () => {
    const record = await importWith(
      [
        { sourceId: "a", status: "created", clerkId: "user_a" },
        { sourceId: "d", status: "creating" },
      ],
      false,
    );
    inFlight.set("d", "user_d");
    instanceUsers.set("user_d", null);

    await undo(record.id, withDir({ yes: true }));

    expect(deletedIds()).toEqual(["user_a"]);
  });

  // Run A stopped with d's create in flight; a later run B then created d.
  // The user Clerk holds is B's, so undoing A leaves it alone.
  test("leaves an in-flight user that another import run records as created", async () => {
    const recordA = await importWith(
      [
        { sourceId: "a", status: "created", clerkId: "user_a" },
        { sourceId: "d", status: "creating" },
      ],
      false,
    );
    const recordB = await importWith(
      [{ sourceId: "d", status: "created", clerkId: "user_d" }],
      false,
    );
    inFlight.set("d", "user_d");
    inFlightMarker.set("d", recordB.id);
    instanceUsers.set("user_d", null);

    await undo(recordA.id, withDir({ yes: true }));

    expect(deletedIds()).toEqual(["user_a"]);
  });

  // The instance is over its limit for every delete, not just the one that hit it.
  test("holds every other delete through a 429's wait", async () => {
    const record = await importRun();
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

    await undo(record.id, withDir({ yes: true }), {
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
  });

  test("deletes what the import created, records an undo run, and marks the import undone", async () => {
    const record = await importRun();

    const exit = await undo(record.id, withDir({ yes: true }));

    expect(
      deletes()
        .map((request) => new URL(request.url).pathname)
        .sort(),
    ).toEqual(["/v1/users/user_a", "/v1/users/user_b"]);
    const undoRun = (await undoRuns())[0];
    expect(undoRun).toMatchObject({
      status: "complete",
      undoes: record.id,
      counts: { deleted: 2 },
    });
    expect(await recordOf(record.id)).toMatchObject({
      status: "undone",
      undoneBy: undoRun?.id,
    });
    expect(exitCodeOf(exit)).toBe(0);
  });

  test("counts a user already gone from the instance as deleted, without asking Clerk", async () => {
    instanceUsers.delete("user_a");
    const record = await importRun();

    await undo(record.id, withDir({ yes: true }));

    expect(deletes()).toHaveLength(1);
    expect((await recordOf(record.id))?.status).toBe("undone");
  });

  // Run later, the exported key may be gone: the retry names it as a placeholder.
  test("a failed delete with an exported key suggests the retry with the key", async () => {
    failing.add("user_b");
    const record = await importRun();

    await undo(record.id, withDir({ yes: true, secretKey: undefined }), {
      env: { CLERK_SECRET_KEY: "sk_test_x" },
    });

    expect(Bun.stripANSI(captured.err)).toContain(
      `\`clerk migrate undo ${record.id} --secret-key <key> --runs-dir ${quoteArg(runsDir)}\` again to retry the users that failed`,
    );
  });

  test("a failed delete leaves the undo partial, exits 1, and a re-run continues it", async () => {
    failing.add("user_b");
    const record = await importRun();

    expect(exitCodeOf(await undo(record.id, withDir({ yes: true })))).toBe(1);
    const [partial] = await undoRuns();
    expect(partial).toMatchObject({ status: "partial", counts: { deleted: 1, failed: 1 } });
    expect((await recordOf(record.id))?.status).toBe("partial");

    failing.clear();
    requests = [];
    expect(exitCodeOf(await undo(record.id, withDir({ yes: true })))).toBe(0);

    // Only the user that failed is retried, in the same undo run.
    expect(deletes().map((request) => new URL(request.url).pathname)).toEqual(["/v1/users/user_b"]);
    const again = await undoRuns();
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ id: partial?.id, status: "complete" });
    expect((await disk(latestUserLines(runsDir, partial!.id))).get("b")?.status).toBe("deleted");
    expect((await recordOf(record.id))?.status).toBe("undone");
  });

  // `runs <undo-id>` builds the undo's retry from its record: the key this
  // attempt used, not the first one's `.env`, which may not be there.
  test("a continued undo records its own key source", async () => {
    failing.add("user_b");
    const record = await importRun();
    await undo(record.id, withDir({ yes: true }));
    const [partial] = await undoRuns();
    await disk(
      patchRun(runsDir, partial!.id, { target: { ...partial!.target, keySource: ".env" } }),
    );

    await undo(record.id, withDir({ yes: true }));

    expect((await recordOf(partial!.id))?.target.keySource).toBe("--secret-key");
  });

  test("--json --yes returns the undo run and the result", async () => {
    const record = await importRun();

    await undo(record.id, withDir({ yes: true, json: true }));

    const out = JSON.parse(captured.out);
    // The import as it is now: undone, by this undo.
    expect(out.import).toMatchObject({ id: record.id, status: "undone", undoneBy: out.run.id });
    expect(out).toMatchObject({
      run: { kind: "undo", undoes: record.id, status: "complete" },
      result: { deleted: 2, failed: 0, errors: [] },
    });
  });
});

describe("telemetry", () => {
  const send = async (runId: string, options: UndoOptions) =>
    (
      await captureTelemetryPayload(
        "migrate undo",
        async () => {
          const exit = await undo(runId, options);
          const failure = failureOf(exit);
          if (failure) throw new CommandFailure(toFailure(failure));
          const code = exitCodeOf(exit);
          if (code) process.exitCode = code;
        },
        { captureError: true },
      )
    ).payload;

  test("a finished undo ends at done, naming the import's source and instance", async () => {
    const payload = await send((await importRun()).id, withDir({ yes: true }));
    expect(payload).toMatchObject({
      outcome: "success",
      stage: "done",
      migrate_source: "clerk",
      instance_id: "ins_1",
    });
  });

  test("an undo with deletes left is coded", async () => {
    failing.add("user_a");
    const payload = await send((await importRun()).id, withDir({ yes: true }));
    expect(payload).toMatchObject({
      outcome: "error",
      stage: "done",
      error_code: "migrate_undo_incomplete",
    });
  });

  test.each([
    ["a dry run", { dryRun: true }, "migrate_dry_run"],
    ["no consent where nobody can be asked", {}, "migrate_confirm"],
  ])("%s stops at its stage", async (_label, extra, stage) => {
    const payload = await send((await importRun()).id, withDir(extra));
    expect(payload.stage).toBe(stage);
  });

  test("an unknown run stops at migrate_run_lookup", async () => {
    const payload = await send("20260101-000000-nope", withDir({ yes: true }));
    expect(payload.stage).toBe("migrate_run_lookup");
  });

  // Recorded before resolution, so a failed one still names the run's instance.
  test("a target that fails to resolve still names the run's instance", async () => {
    const record = await importRun({ target: { instanceId: "ins_recorded", env: "development" } });
    const payload = await send(record.id, withDir({ yes: true, instance: "prod" }));
    expect(payload).toMatchObject({ stage: "migrate_target", instance_id: "ins_recorded" });
  });
});
