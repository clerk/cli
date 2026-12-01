import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { vi } from "vitest";
import * as crypto from "node:crypto";

// Run IDs end in two random bytes; one test scripts them to force a collision.
vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, randomBytes: vi.fn(crypto.randomBytes) };
});
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Exit, FileSystem, PlatformError } from "effect";
import { _setConfigDir } from "../../../startup/config.ts";
import { ProjectFileError, UsageError } from "../../../lib/errors.ts";
import { _resetMode } from "../../../startup/mode.ts";
import { runCommandEffect } from "../../../test/lib/command.ts";
import { failureOf, fakePlatform, notARepo } from "../../../test/lib/platform.ts";
import { driveEffect, inTmpdir } from "../test-helpers.ts";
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

let realFs: FileSystem.FileSystem;
let workDir: string;
let configDir: string;
let runsDir: string;

beforeAll(async () => {
  realFs = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* FileSystem.FileSystem;
    }).pipe(Effect.provide(BunFileSystem.layer)),
  );
});

beforeEach(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-run-store-")));
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "clerk-run-store-config-"));
  _setConfigDir(configDir);
  runsDir = path.join(workDir, "runs");
});

afterEach(() => {
  _setConfigDir(undefined);
  _resetMode();
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(configDir, { recursive: true, force: true });
});

/** Runs `program` over the real disk, outside any git checkout. */
const onDisk = <A, E>(
  program: Parameters<typeof driveEffect<A, E>>[0],
  env: Record<string, string> = {},
) =>
  driveEffect(program, fakePlatform({ env, fileSystem: realFs, spawn: notARepo }).layer).then(
    (exit) => {
      if (Exit.isFailure(exit)) throw new Error(`run-store program failed: ${String(exit.cause)}`);
      return exit.value;
    },
  );

const init = { kind: "import" as const, target: { instanceId: "ins_1" }, source: "clerk" };

describe("resolveRunsDir", () => {
  test("prefers --runs-dir, resolved against the cwd", async () => {
    expect(
      await onDisk(resolveRunsDir("flag", { cwd: workDir }), { [RUNS_DIR_ENV]: "/from/env" }),
    ).toBe(path.join(workDir, "flag"));
  });

  test("falls back to CLERK_MIGRATE_DIR", async () => {
    expect(
      await onDisk(resolveRunsDir(undefined, { cwd: workDir }), { [RUNS_DIR_ENV]: "from-env" }),
    ).toBe(path.join(workDir, "from-env"));
  });

  test("defaults to .clerk/migrate in the project, gitignored only when writing", async () => {
    expect(await onDisk(resolveRunsDir(undefined, { cwd: workDir }))).toBe(
      path.join(workDir, ".clerk", "migrate"),
    );
    expect(fs.existsSync(path.join(workDir, ".gitignore"))).toBe(false);

    await onDisk(resolveRunsDir(undefined, { cwd: workDir, write: true }));
    expect(fs.readFileSync(path.join(workDir, ".gitignore"), "utf-8")).toBe(".clerk/\n");
  });
});

describe("a run's life", () => {
  test("IDs sort by start time and read as a date", () => {
    expect(newRunId(new Date(2026, 8, 29, 14, 5, 2))).toMatch(/^20260929-140502-[0-9a-f]{4}$/);
  });

  test("starts running, holding a lock", async () => {
    const run = await onDisk(startRun(runsDir, init));
    expect(await onDisk(readRun(runsDir, run.record().id))).toMatchObject({
      status: "running",
      kind: "import",
    });
    expect(fs.readFileSync(path.join(run.dir, "lock"), "utf-8")).toBe(String(process.pid));
  });

  test("finishes complete when every user made it", async () => {
    const record = await onDisk(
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
  });

  test.each([["failed"], ["skipped"], ["creating"]] as const)(
    "finishes partial when a user was %s",
    async (status) => {
      const record = await onDisk(
        Effect.gen(function* () {
          const run = yield* startRun(runsDir, init);
          yield* run.append({ sourceId: "a", status: "created" });
          yield* run.append({ sourceId: "b", status });
          return yield* run.finish();
        }),
      );
      expect(record.status).toBe("partial");
    },
  );

  test("finishes partial when a created user has identifiers still pending", async () => {
    const record = await onDisk(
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
  });

  test("counts each source ID by its last line", async () => {
    const { record, latest } = await onDisk(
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
  });

  test("reads past a line a crash cut short", async () => {
    const run = await onDisk(
      Effect.gen(function* () {
        const run = yield* startRun(runsDir, init);
        yield* run.append({ sourceId: "a", status: "created" });
        return run;
      }),
    );
    fs.appendFileSync(path.join(run.dir, "users.ndjson"), '{"sourceId":"b","sta');

    const latest = await onDisk(latestUserLines(runsDir, run.record().id));
    expect([...latest.keys()]).toEqual(["a"]);
  });

  test("a continued run starts a fresh line after one a crash cut short", async () => {
    const run = await onDisk(
      Effect.gen(function* () {
        const run = yield* startRun(runsDir, init);
        yield* run.append({ sourceId: "a", status: "created" });
        return run;
      }),
    );
    fs.appendFileSync(path.join(run.dir, "users.ndjson"), '{"sourceId":"b","sta');
    fs.rmSync(path.join(run.dir, "lock"));

    const latest = await onDisk(
      Effect.gen(function* () {
        const again = yield* continueRun(runsDir, run.record());
        yield* again.append({ sourceId: "c", status: "created" });
        return yield* latestUserLines(runsDir, run.record().id);
      }),
    );
    expect([...latest.keys()]).toEqual(["a", "c"]);
  });

  // A user created with no line is beyond both undo and a re-run, so the
  // create that would follow must not go out.
  test("append fails when the line cannot be written", async () => {
    const run = await onDisk(startRun(runsDir, init));
    fs.mkdirSync(path.join(run.dir, "users.ndjson"));

    const exit = await driveEffect(
      run.append({ sourceId: "a", status: "creating" }),
      fakePlatform({ fileSystem: realFs }).layer,
    );
    expect(failureOf(exit)).toBeInstanceOf(ProjectFileError);
  });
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

/** Runs `program` over `fileSystem`, outside any git checkout. */
const onFs = <A, E>(
  program: Parameters<typeof driveEffect<A, E>>[0],
  fileSystem: FileSystem.FileSystem,
) =>
  driveEffect(program, fakePlatform({ fileSystem, spawn: notARepo }).layer).then((exit) => {
    if (Exit.isFailure(exit)) throw new Error(`run-store program failed: ${String(exit.cause)}`);
    return exit.value;
  });

/** What `program` failed with, over the real disk. */
const failureOnDisk = async <A, E>(program: Parameters<typeof driveEffect<A, E>>[0]) =>
  failureOf(
    await driveEffect(program, fakePlatform({ fileSystem: realFs, spawn: notARepo }).layer),
  );

describe("locks and interruptions", () => {
  // A PID no process can have.
  const DEAD_PID = "2147483646";

  test("a run whose process died is interrupted", async () => {
    const run = await onDisk(startRun(runsDir, init));
    fs.writeFileSync(path.join(run.dir, "lock"), DEAD_PID);
    expect(await onDisk(liveLockPid(runsDir, run.record().id))).toBeUndefined();
    expect(await onDisk(runState(runsDir, run.record()))).toBe("interrupted");
  });

  test("a run with no lock and no finish time is interrupted", async () => {
    const run = await onDisk(startRun(runsDir, init));
    fs.rmSync(path.join(run.dir, "lock"));
    expect(await onDisk(runState(runsDir, run.record()))).toBe("interrupted");
  });

  // Undo marks an interrupted import undone, but leaves it with no finish time.
  test("an interrupted run that was undone reads as undone", async () => {
    const run = await onDisk(startRun(runsDir, init));
    fs.rmSync(path.join(run.dir, "lock"));
    expect(await onDisk(runState(runsDir, { ...run.record(), status: "undone" }))).toBe("undone");
  });

  test("continuing takes the lock from a dead process and reopens the run", async () => {
    const { again, finished } = await onDisk(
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
  });

  // In a container the CLI often gets the same PID every run, so a killed
  // run's lock can hold this process's own PID.
  test("a lock holding this process's own PID is stale", async () => {
    const run = await onDisk(startRun(runsDir, init));
    expect(await onDisk(liveLockPid(runsDir, run.record().id))).toBeUndefined();
    expect(await onDisk(runState(runsDir, run.record()))).toBe("interrupted");
    await onDisk(continueRun(runsDir, run.record()));
  });

  // A predictable name in a shared /tmp could be a planted symlink, and a
  // crashed run's leftover under the same PID would read as a held lock.
  // Import locks live in `os.tmpdir()`; each test below keeps its own in the
  // test's temp dir, so another suite running at once never shares one.
  test("the lock's temporary file has a random name and is created exclusively", () =>
    inTmpdir(workDir, async () => {
      const identity = { sha256: "b".repeat(64), instanceId: "ins_tmp" };
      const { writes, fileSystem } = recordingFs();
      await onFs(Effect.flatten(lockImport(identity)), fileSystem);
      const tmp = writes.find((call) => call.path.endsWith(".tmp"));
      expect(tmp?.flag).toBe("wx");
      expect(tmp?.path).toMatch(new RegExp(`\\.${process.pid}\\.[0-9a-f]{16}\\.tmp$`));
    }));

  // A lock created empty and written after reads as stale to a second
  // process in between, which would remove it and import beside the first.
  test("a lock is linked into place with its PID already written", () =>
    inTmpdir(workDir, async () => {
      const identity = { sha256: "a".repeat(64), instanceId: "ins_lock" };
      const { writes, fileSystem } = recordingFs();
      const held = await onFs(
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
    }));

  test("a filesystem without hard links gets the lock written exclusively", () =>
    inTmpdir(workDir, async () => {
      const identity = { sha256: "b".repeat(64), instanceId: "ins_nolink" };
      const { writes, fileSystem } = recordingFs({ refuseLinks: true });
      const held = await onFs(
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
      expect(importLockFile(identity).startsWith(`${workDir}${path.sep}`)).toBe(true);
    }));

  test("reads as running while another live process holds the lock", async () => {
    const run = await onDisk(startRun(runsDir, init));
    // PID 1 is always alive, and never this test.
    fs.writeFileSync(path.join(run.dir, "lock"), "1");
    expect(await onDisk(liveLockPid(runsDir, run.record().id))).toBe(1);
    expect(await onDisk(runState(runsDir, run.record()))).toBe("running");
  });

  // Two runs in the same second share an ID one time in 65,536.
  test("a run ID that is already taken gets a new one, not a shared folder", async () => {
    // Only the two-byte ID suffixes are scripted: building the service graph
    // may draw random bytes of its own.
    const { randomBytes: original } =
      await vi.importActual<typeof import("node:crypto")>("node:crypto");
    const suffixes = [
      [0xab, 0xcd],
      [0xab, 0xcd],
      [0x12, 0x34],
    ];
    const bytes = vi.mocked(crypto.randomBytes).mockImplementation(((size: number) => {
      const suffix = size === 2 ? suffixes.shift() : undefined;
      return suffix ? Buffer.from(suffix) : original(size);
    }) as never);
    try {
      // Not driven: a test clock stepping while the disk works can roll the
      // second run into a new second, so its ID would never collide.
      const exit = await runCommandEffect(
        Effect.all([startRun(runsDir, init), startRun(runsDir, init)]),
        fakePlatform({ fileSystem: realFs, spawn: notARepo }).layer,
        "human",
      );
      if (Exit.isFailure(exit)) throw new Error(`run-store program failed: ${String(exit.cause)}`);
      const [first, second] = exit.value;
      expect(first.record().id).toEndWith("-abcd");
      expect(second.record().id).toEndWith("-1234");
    } finally {
      bytes.mockRestore();
    }
  });

  // Windows ignores POSIX modes.
  test.skipIf(process.platform === "win32")("run folders are owner-only", async () => {
    const run = await onDisk(startRun(runsDir, init));
    expect(fs.statSync(run.dir).mode & 0o777).toBe(0o700);
  });

  // Users never sent have no line to count, so the caller says how many.
  test("a finish with users never sent is partial", async () => {
    const { sent, stopped, saved } = await onDisk(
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
  });

  test("release leaves the run unfinished and unlocked", async () => {
    const { dir, record } = await onDisk(
      Effect.gen(function* () {
        const run = yield* startRun(runsDir, init);
        yield* run.release;
        return { dir: run.dir, record: yield* readRun(runsDir, run.record().id) };
      }),
    );
    expect(record?.finishedAt).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "lock"))).toBe(false);
  });

  test.skipIf(process.platform === "win32")("run files are owner-only", async () => {
    const run = await onDisk(
      Effect.gen(function* () {
        const run = yield* startRun(runsDir, init);
        yield* run.append({ sourceId: "u1", status: "creating" });
        return run;
      }),
    );
    for (const file of ["run.json", "users.ndjson", "lock"]) {
      expect(fs.statSync(path.join(run.dir, file)).mode & 0o777).toBe(0o600);
    }
  });

  test("refuses a run another live process holds, with exit 2", async () => {
    const run = await onDisk(startRun(runsDir, init));
    // PID 1 is always alive, and never this test.
    fs.writeFileSync(path.join(run.dir, "lock"), "1");

    const failure = await failureOnDisk(continueRun(runsDir, run.record()));
    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toMatch(
      new RegExp(
        `in use by another process \\(PID 1\\).*delete ${path.join(run.dir, "lock")}`,
        "s",
      ),
    );
  });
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

  test("continues a run nothing touched", async () => {
    const record = await stopped();
    await onDisk(Effect.flatMap(continueRun(runsDir, record, 1), (run) => run.finish()));
  });

  test("refuses a run an undo marked while it waited, and lets go of the lock", async () => {
    const record = await stopped();
    await onDisk(
      patchRun(runsDir, record.id, { status: "undone", undoneBy: "20260101-000000-abcd" }),
    );

    const failure = await failureOnDisk(continueRun(runsDir, record, 1));
    expect((failure as UsageError).message).toMatch(/changed while this import was waiting/);
    expect(fs.existsSync(lockFile(runsDir, record.id))).toBe(false);
    expect((await onDisk(readRun(runsDir, record.id)))?.status).toBe("undone");
  });

  test("refuses a run another continue wrote to while it waited", async () => {
    const record = await stopped();
    fs.appendFileSync(
      path.join(runsDir, record.id, "users.ndjson"),
      `${JSON.stringify({ sourceId: "b", status: "created", clerkId: "user_b" })}\n`,
    );

    const failure = await failureOnDisk(continueRun(runsDir, record, 1));
    expect((failure as UsageError).message).toMatch(/changed while this import was waiting/);
  });
});

describe("continueRun and an unfinished undo", () => {
  // The caller checked before taking the lock; an undo can start, and stop
  // part-way, after that.
  test("refuses an import with an undo that did not finish, and leaves its record", async () => {
    const record = await onDisk(
      Effect.gen(function* () {
        const run = yield* startRun(runsDir, init);
        yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
        const record = yield* run.finish();
        const undo = yield* startRun(runsDir, { ...init, kind: "undo", undoes: record.id });
        yield* undo.release;
        return record;
      }),
    );

    const failure = await failureOnDisk(continueRun(runsDir, record));
    expect((failure as UsageError).message).toMatch(/has an undo that did not finish/);
    expect(await onDisk(readRun(runsDir, record.id))).toMatchObject({
      status: record.status,
      finishedAt: record.finishedAt,
    });
    expect(fs.existsSync(lockFile(runsDir, record.id))).toBe(false);
  });
});

describe("listRuns", () => {
  test("lists newest first and ignores folders that are not runs", async () => {
    const [first, second] = await onDisk(
      Effect.gen(function* () {
        const first = yield* startRun(runsDir, init);
        yield* first.update({ startedAt: "2026-01-01T00:00:00.000Z" });
        const second = yield* startRun(runsDir, { ...init, kind: "export" });
        yield* second.update({ startedAt: "2026-02-01T00:00:00.000Z" });
        return [first, second];
      }),
    );
    fs.mkdirSync(path.join(runsDir, "not-a-run"));

    expect((await onDisk(listRuns(runsDir))).map((record) => record.id)).toEqual([
      second.record().id,
      first.record().id,
    ]);
  });

  test("is empty when the folder does not exist", async () => {
    expect(await onDisk(listRuns(path.join(workDir, "nowhere")))).toEqual([]);
  });
});
