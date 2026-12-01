import * as crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Exit, FileSystem, PlatformError } from "effect";
import { vi } from "vitest";
import { ProjectFileError, UsageError } from "../../../lib/errors.ts";
import type { MainServices } from "../../../lib/runtime.ts";
import { runCommand } from "../../../test/lib/effect.ts";
import { failureOf, fakePlatform, notARepo } from "../../../test/lib/platform.ts";
import { drive, realFileSystem } from "../test-helpers.ts";
import {
  continueRun,
  importLockFile,
  latestUserLines,
  listRuns,
  liveLockPid,
  lockFile,
  lockImport,
  newRunId,
  patchRun,
  readRun,
  resolveRunsDir,
  runState,
  startRun,
} from "./run-store.ts";
import { RUNS_DIR_ENV } from "./runs-dir.ts";

// Run IDs end in two random bytes; one test scripts them to force a collision.
// `newRunId` draws them from `node:crypto` directly, with no seam to inject.
vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, randomBytes: vi.fn(crypto.randomBytes) };
});

const realFs = realFileSystem();
let workDir: string;
let runsDir: string;

// Under the file's own temp dir (see `src/test/setup.ts`), removed after the file.
beforeEach(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-run-store-")));
  runsDir = path.join(workDir, "runs");
});

/** Runs `program` over `fileSystem`, outside any git checkout. */
const onFs = <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  fileSystem: FileSystem.FileSystem,
  env: Record<string, string> = {},
) =>
  Effect.gen(function* () {
    const exit = yield* drive(program, fakePlatform({ env, fileSystem, spawn: notARepo }).layer);
    if (Exit.isFailure(exit)) {
      return yield* Effect.die(new Error(`run-store program failed: ${String(exit.cause)}`));
    }
    return exit.value;
  });

/** Runs `program` over the real disk, outside any git checkout. */
const onDisk = <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  env: Record<string, string> = {},
) => onFs(program, realFs, env);

/** What `program` failed with, over the real disk. */
const failureOnDisk = <A, E>(program: Effect.Effect<A, E, MainServices>) =>
  drive(program, fakePlatform({ fileSystem: realFs, spawn: notARepo }).layer).pipe(
    Effect.map(failureOf),
  );

const init = { kind: "import" as const, target: { instanceId: "ins_1" }, source: "clerk" };

describe("resolveRunsDir", () => {
  it.effect("prefers --runs-dir, resolved against the cwd", () =>
    Effect.gen(function* () {
      expect(
        yield* onDisk(resolveRunsDir("flag", { cwd: workDir }), { [RUNS_DIR_ENV]: "/from/env" }),
      ).toBe(path.join(workDir, "flag"));
    }),
  );

  it.effect("falls back to CLERK_MIGRATE_DIR", () =>
    Effect.gen(function* () {
      expect(
        yield* onDisk(resolveRunsDir(undefined, { cwd: workDir }), { [RUNS_DIR_ENV]: "from-env" }),
      ).toBe(path.join(workDir, "from-env"));
    }),
  );

  it.effect("defaults to .clerk/migrate in the project, gitignored only when writing", () =>
    Effect.gen(function* () {
      expect(yield* onDisk(resolveRunsDir(undefined, { cwd: workDir }))).toBe(
        path.join(workDir, ".clerk", "migrate"),
      );
      expect(fs.existsSync(path.join(workDir, ".gitignore"))).toBe(false);

      yield* onDisk(resolveRunsDir(undefined, { cwd: workDir, write: true }));
      expect(fs.readFileSync(path.join(workDir, ".gitignore"), "utf-8")).toBe(".clerk/\n");
    }),
  );
});

describe("a run's life", () => {
  it("IDs sort by start time and read as a date", () => {
    expect(newRunId(new Date(2026, 8, 29, 14, 5, 2))).toMatch(/^20260929-140502-[0-9a-f]{4}$/);
  });

  it.effect("starts running, holding a lock", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(startRun(runsDir, init));
      expect(yield* onDisk(readRun(runsDir, run.record().id))).toMatchObject({
        status: "running",
        kind: "import",
      });
      expect(fs.readFileSync(path.join(run.dir, "lock"), "utf-8")).toBe(String(process.pid));
    }),
  );

  it.effect("finishes complete when every user made it", () =>
    Effect.gen(function* () {
      const record = yield* onDisk(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, init);
          yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
          return { dir: run.dir, record: yield* run.finish() };
        }),
      );
      expect(record.record).toMatchObject({
        status: "complete",
        counts: { total: 1, created: 1 },
      });
      expect(record.record.finishedAt).toBeDefined();
      expect(fs.existsSync(path.join(record.dir, "lock"))).toBe(false);
    }),
  );

  it.effect.each(["failed", "skipped", "creating"] as const)(
    "finishes partial when a user was %s",
    (status) =>
      Effect.gen(function* () {
        const record = yield* onDisk(
          Effect.gen(function* () {
            const run = yield* startRun(runsDir, init);
            yield* run.append({ sourceId: "a", status: "created" });
            yield* run.append({ sourceId: "b", status });
            return yield* run.finish();
          }),
        );
        expect(record.status).toBe("partial");
      }),
  );

  it.effect("finishes partial when a created user has identifiers still pending", () =>
    Effect.gen(function* () {
      const record = yield* onDisk(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, init);
          yield* run.append({
            sourceId: "a",
            status: "created",
            clerkId: "user_a",
            pending: [{ kind: "email", value: "b@x.dev", verified: true }],
          });
          return yield* run.finish();
        }),
      );
      expect(record.status).toBe("partial");
    }),
  );

  it.effect("counts each source ID by its last line", () =>
    Effect.gen(function* () {
      const { record, latest } = yield* onDisk(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, init);
          yield* run.append({ sourceId: "a", status: "failed", error: "boom" });
          yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
          const record = yield* run.finish();
          return { record, latest: yield* latestUserLines(runsDir, record.id) };
        }),
      );
      expect(record).toMatchObject({ status: "complete", counts: { total: 1, created: 1 } });
      expect(latest.get("a")?.clerkId).toBe("user_a");
    }),
  );

  it.effect("reads past a line a crash cut short", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, init);
          yield* run.append({ sourceId: "a", status: "created" });
          return run;
        }),
      );
      fs.appendFileSync(path.join(run.dir, "users.ndjson"), '{"sourceId":"b","sta');

      const latest = yield* onDisk(latestUserLines(runsDir, run.record().id));
      expect([...latest.keys()]).toEqual(["a"]);
    }),
  );

  it.effect("a continued run starts a fresh line after one a crash cut short", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, init);
          yield* run.append({ sourceId: "a", status: "created" });
          return run;
        }),
      );
      fs.appendFileSync(path.join(run.dir, "users.ndjson"), '{"sourceId":"b","sta');
      fs.rmSync(path.join(run.dir, "lock"));

      const latest = yield* onDisk(
        Effect.gen(function* () {
          const again = yield* continueRun(runsDir, run.record());
          yield* again.append({ sourceId: "c", status: "created" });
          return yield* latestUserLines(runsDir, run.record().id);
        }),
      );
      expect([...latest.keys()]).toEqual(["a", "c"]);
    }),
  );

  // A user created with no line is beyond both undo and a re-run, so the
  // create that would follow must not go out.
  it.effect("append fails when the line cannot be written", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(startRun(runsDir, init));
      fs.mkdirSync(path.join(run.dir, "users.ndjson"));

      const exit = yield* drive(
        run.append({ sourceId: "a", status: "creating" }),
        fakePlatform({ fileSystem: realFs }).layer,
      );
      expect(failureOf(exit)).toBeInstanceOf(ProjectFileError);
    }),
  );
});

/** The real disk with `writeFileString` calls recorded and `link` optionally refused. */
const recordingFs = (options: { refuseLinks?: boolean } = {}) => {
  const writes: Array<{ path: string; flag?: string }> = [];
  const fileSystem: FileSystem.FileSystem = {
    ...realFs,
    writeFileString: (target, data, writeOptions) => {
      writes.push({ path: target, flag: writeOptions?.flag });
      return realFs.writeFileString(target, data, writeOptions);
    },
    link: (from, to) =>
      options.refuseLinks
        ? Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "link",
              pathOrDescriptor: to,
            }),
          )
        : realFs.link(from, to),
  };
  return { writes, fileSystem };
};

describe("locks and interruptions", () => {
  // A PID no process can have.
  const DEAD_PID = "2147483646";

  it.effect("a run whose process died is interrupted", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(startRun(runsDir, init));
      fs.writeFileSync(path.join(run.dir, "lock"), DEAD_PID);
      expect(yield* onDisk(liveLockPid(runsDir, run.record().id))).toBeUndefined();
      expect(yield* onDisk(runState(runsDir, run.record()))).toBe("interrupted");
    }),
  );

  it.effect("a run with no lock and no finish time is interrupted", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(startRun(runsDir, init));
      fs.rmSync(path.join(run.dir, "lock"));
      expect(yield* onDisk(runState(runsDir, run.record()))).toBe("interrupted");
    }),
  );

  // Undo marks an interrupted import undone, but leaves it with no finish time.
  it.effect("an interrupted run that was undone reads as undone", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(startRun(runsDir, init));
      fs.rmSync(path.join(run.dir, "lock"));
      expect(yield* onDisk(runState(runsDir, { ...run.record(), status: "undone" }))).toBe(
        "undone",
      );
    }),
  );

  it.effect("continuing takes the lock from a dead process and reopens the run", () =>
    Effect.gen(function* () {
      const { again, finished } = yield* onDisk(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, init);
          yield* run.append({ sourceId: "a", status: "created" });
          yield* run.finish();

          const stored = yield* readRun(runsDir, run.record().id);
          const again = yield* continueRun(runsDir, stored!);
          const reopened = again.record();
          yield* again.append({ sourceId: "b", status: "created" });
          return { again: reopened, finished: yield* again.finish() };
        }),
      );
      expect(again).toMatchObject({ status: "running" });
      expect(again.finishedAt).toBeUndefined();
      expect(finished.counts.total).toBe(2);
    }),
  );

  // In a container the CLI often gets the same PID every run, so a killed
  // run's lock can hold this process's own PID.
  it.effect("a lock holding this process's own PID is stale", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(startRun(runsDir, init));
      expect(yield* onDisk(liveLockPid(runsDir, run.record().id))).toBeUndefined();
      expect(yield* onDisk(runState(runsDir, run.record()))).toBe("interrupted");
      yield* onDisk(continueRun(runsDir, run.record()));
    }),
  );

  // A predictable name in a shared /tmp could be a planted symlink, and a
  // crashed run's leftover under the same PID would read as a held lock.
  // Import locks live in `os.tmpdir()`, which `src/test/setup.ts` points at the
  // file's own temp dir, so another suite running at once never shares one.
  it.effect("the lock's temporary file has a random name and is created exclusively", () =>
    Effect.gen(function* () {
      const identity = { sha256: "b".repeat(64), instanceId: "ins_tmp" };
      const { writes, fileSystem } = recordingFs();
      yield* onFs(Effect.flatten(lockImport(identity)), fileSystem);
      const tmp = writes.find((call) => call.path.endsWith(".tmp"));
      expect(tmp?.flag).toBe("wx");
      expect(tmp?.path).toMatch(new RegExp(`\\.${process.pid}\\.[0-9a-f]{16}\\.tmp$`));
    }),
  );

  // A lock created empty and written after reads as stale to a second
  // process in between, which would remove it and import beside the first.
  it.effect("a lock is linked into place with its PID already written", () =>
    Effect.gen(function* () {
      const identity = { sha256: "a".repeat(64), instanceId: "ins_lock" };
      const { writes, fileSystem } = recordingFs();
      const held = yield* onFs(
        Effect.gen(function* () {
          const release = yield* lockImport(identity);
          const held = fs.readFileSync(importLockFile(identity), "utf-8");
          yield* release;
          return held;
        }),
        fileSystem,
      );
      expect(held).toBe(String(process.pid));
      expect(writes.every((call) => call.path.endsWith(".tmp"))).toBe(true);
      expect(fs.existsSync(importLockFile(identity))).toBe(false);
    }),
  );

  it.effect("a filesystem without hard links gets the lock written exclusively", () =>
    Effect.gen(function* () {
      const identity = { sha256: "b".repeat(64), instanceId: "ins_nolink" };
      const { writes, fileSystem } = recordingFs({ refuseLinks: true });
      const held = yield* onFs(
        Effect.gen(function* () {
          const release = yield* lockImport(identity);
          const held = fs.readFileSync(importLockFile(identity), "utf-8");
          yield* release;
          return held;
        }),
        fileSystem,
      );
      expect(writes.find((call) => call.path.endsWith(".lock"))?.flag).toBe("wx");
      expect(held).toBe(String(process.pid));
      expect(importLockFile(identity).startsWith(`${os.tmpdir()}${path.sep}`)).toBe(true);
    }),
  );

  it.effect("reads as running while another live process holds the lock", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(startRun(runsDir, init));
      // PID 1 is always alive, and never this test.
      fs.writeFileSync(path.join(run.dir, "lock"), "1");
      expect(yield* onDisk(liveLockPid(runsDir, run.record().id))).toBe(1);
      expect(yield* onDisk(runState(runsDir, run.record()))).toBe("running");
    }),
  );

  // Two runs in the same second share an ID one time in 65,536.
  it.effect("a run ID that is already taken gets a new one, not a shared folder", () =>
    Effect.gen(function* () {
      // Only the two-byte ID suffixes are scripted: building the service graph
      // may draw random bytes of its own.
      const { randomBytes: original } = yield* Effect.promise(async () =>
        vi.importActual<typeof import("node:crypto")>("node:crypto"),
      );
      const suffixes = [
        [0xab, 0xcd],
        [0xab, 0xcd],
        [0x12, 0x34],
      ];
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.mocked(crypto.randomBytes).mockImplementation(((size: number) => {
            const suffix = size === 2 ? suffixes.shift() : undefined;
            return suffix ? Buffer.from(suffix) : original(size);
          }) as never),
        ),
        (bytes) => Effect.sync(() => bytes.mockRestore()),
      );
      // Not driven: the test clock stands still, so both runs start in the
      // same second and their IDs would collide.
      const exit = yield* runCommand(
        Effect.all([startRun(runsDir, init), startRun(runsDir, init)]),
        fakePlatform({ fileSystem: realFs, spawn: notARepo }).layer,
      );
      if (Exit.isFailure(exit)) throw new Error(`run-store program failed: ${String(exit.cause)}`);
      const [first, second] = exit.value;
      expect(first.record().id).toMatch(/-abcd$/);
      expect(second.record().id).toMatch(/-1234$/);
    }),
  );

  // Windows ignores POSIX modes.
  it.effect.skipIf(process.platform === "win32")("run folders are owner-only", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(startRun(runsDir, init));
      expect(fs.statSync(run.dir).mode & 0o777).toBe(0o700);
    }),
  );

  // Users never sent have no line to count, so the caller says how many.
  it.effect("a finish with users never sent is partial", () =>
    Effect.gen(function* () {
      const { sent, stopped, saved } = yield* onDisk(
        Effect.gen(function* () {
          const sentRun = yield* startRun(runsDir, init);
          yield* sentRun.append({ sourceId: "a", status: "created", clerkId: "user_a" });
          const sent = yield* sentRun.finish();

          const stoppedRun = yield* startRun(runsDir, init);
          yield* stoppedRun.append({ sourceId: "a", status: "created", clerkId: "user_a" });
          const stopped = yield* stoppedRun.finish({ notSent: 2 });
          return { sent, stopped, saved: yield* readRun(runsDir, stopped.id) };
        }),
      );

      expect(sent.status).toBe("complete");
      expect(stopped.status).toBe("partial");
      // Saved, so a later reader can tell how many were never sent.
      expect(saved?.counts).toEqual({ total: 1, created: 1, notSent: 2 });
    }),
  );

  it.effect("release leaves the run unfinished and unlocked", () =>
    Effect.gen(function* () {
      const { dir, record } = yield* onDisk(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, init);
          yield* run.release;
          return { dir: run.dir, record: yield* readRun(runsDir, run.record().id) };
        }),
      );
      expect(record?.finishedAt).toBeUndefined();
      expect(fs.existsSync(path.join(dir, "lock"))).toBe(false);
    }),
  );

  it.effect.skipIf(process.platform === "win32")("run files are owner-only", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, init);
          yield* run.append({ sourceId: "u1", status: "creating" });
          return run;
        }),
      );
      for (const file of ["run.json", "users.ndjson", "lock"]) {
        expect(fs.statSync(path.join(run.dir, file)).mode & 0o777).toBe(0o600);
      }
    }),
  );

  it.effect("refuses a run another live process holds, with exit 2", () =>
    Effect.gen(function* () {
      const run = yield* onDisk(startRun(runsDir, init));
      // PID 1 is always alive, and never this test.
      fs.writeFileSync(path.join(run.dir, "lock"), "1");

      const failure = yield* failureOnDisk(continueRun(runsDir, run.record()));
      expect(failure).toBeInstanceOf(UsageError);
      expect((failure as UsageError).message).toMatch(
        new RegExp(
          `in use by another process \\(PID 1\\).*delete ${path.join(run.dir, "lock")}`,
          "s",
        ),
      );
    }),
  );
});

// A continue plans from what it read before its consent prompt; an undo or
// another continue can write to the run while that prompt waits.
describe("continueRun against a plan", () => {
  const stopped = () =>
    onDisk(
      Effect.gen(function* () {
        const run = yield* startRun(runsDir, init);
        yield* run.append({ sourceId: "a", status: "created" });
        return yield* run.finish();
      }),
    );

  it.effect("continues a run nothing touched", () =>
    Effect.gen(function* () {
      const record = yield* stopped();
      yield* onDisk(Effect.flatMap(continueRun(runsDir, record, 1), (run) => run.finish()));
    }),
  );

  it.effect("refuses a run an undo marked while it waited, and lets go of the lock", () =>
    Effect.gen(function* () {
      const record = yield* stopped();
      yield* onDisk(
        patchRun(runsDir, record.id, { status: "undone", undoneBy: "20260101-000000-abcd" }),
      );

      const failure = yield* failureOnDisk(continueRun(runsDir, record, 1));
      expect((failure as UsageError).message).toMatch(/changed while this import was waiting/);
      expect(fs.existsSync(lockFile(runsDir, record.id))).toBe(false);
      expect((yield* onDisk(readRun(runsDir, record.id)))?.status).toBe("undone");
    }),
  );

  it.effect("refuses a run another continue wrote to while it waited", () =>
    Effect.gen(function* () {
      const record = yield* stopped();
      fs.appendFileSync(
        path.join(runsDir, record.id, "users.ndjson"),
        `${JSON.stringify({ sourceId: "b", status: "created", clerkId: "user_b" })}\n`,
      );

      const failure = yield* failureOnDisk(continueRun(runsDir, record, 1));
      expect((failure as UsageError).message).toMatch(/changed while this import was waiting/);
    }),
  );
});

describe("continueRun and an unfinished undo", () => {
  // The caller checked before taking the lock; an undo can start, and stop
  // part-way, after that.
  it.effect("refuses an import with an undo that did not finish, and leaves its record", () =>
    Effect.gen(function* () {
      const record = yield* onDisk(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, init);
          yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
          const record = yield* run.finish();
          const undo = yield* startRun(runsDir, { ...init, kind: "undo", undoes: record.id });
          yield* undo.release;
          return record;
        }),
      );

      const failure = yield* failureOnDisk(continueRun(runsDir, record));
      expect((failure as UsageError).message).toMatch(/has an undo that did not finish/);
      expect(yield* onDisk(readRun(runsDir, record.id))).toMatchObject({
        status: record.status,
        finishedAt: record.finishedAt,
      });
      expect(fs.existsSync(lockFile(runsDir, record.id))).toBe(false);
    }),
  );
});

describe("listRuns", () => {
  it.effect("lists newest first and ignores folders that are not runs", () =>
    Effect.gen(function* () {
      const [first, second] = yield* onDisk(
        Effect.gen(function* () {
          const first = yield* startRun(runsDir, init);
          yield* first.update({ startedAt: "2026-01-01T00:00:00.000Z" });
          const second = yield* startRun(runsDir, { ...init, kind: "export" });
          yield* second.update({ startedAt: "2026-02-01T00:00:00.000Z" });
          return [first, second] as const;
        }),
      );
      fs.mkdirSync(path.join(runsDir, "not-a-run"));

      expect((yield* onDisk(listRuns(runsDir))).map((record) => record.id)).toEqual([
        second.record().id,
        first.record().id,
      ]);
    }),
  );

  it.effect("is empty when the folder does not exist", () =>
    Effect.gen(function* () {
      expect(yield* onDisk(listRuns(path.join(workDir, "nowhere")))).toEqual([]);
    }),
  );
});
