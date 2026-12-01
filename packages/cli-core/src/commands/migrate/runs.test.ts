import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { beforeEach, describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit } from "effect";
import { toFailure } from "../../lib/errors.ts";
import type { MainServices } from "../../lib/runtime.ts";
import { quoteArg } from "../../lib/json-body.ts";
import { CommandFailure } from "../../startup/failure.ts";
import { captureLog } from "../../test/lib/effect.ts";
import { fakePlatform, notARepo } from "../../test/lib/platform.ts";
import {
  continueRun,
  patchRun,
  type Run,
  type RunRecord,
  startRun,
  type StartRunInit,
  type UserLine,
} from "./lib/run-store.ts";
import { type RunsOptions, runsProgram } from "./runs.ts";
import { drive, realFileSystem, recordingTelemetry } from "./test-helpers.ts";

const realFs = realFileSystem();
let runsDir: string;

// Under the file's own temp dir (see `src/test/setup.ts`), removed after the file.
beforeEach(() => {
  runsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-runs-")));
});

/**
 * Runs `program` over the real disk, outside any git checkout, failing with
 * what the global handler would print.
 */
const onDisk = <A, E>(program: Effect.Effect<A, E, MainServices>) =>
  Effect.gen(function* () {
    const exit = yield* drive(program, fakePlatform({ fileSystem: realFs, spawn: notARepo }).layer);
    if (Exit.isFailure(exit)) {
      return yield* Effect.fail(new CommandFailure(toFailure(Cause.squash(exit.cause))));
    }
    return exit.value;
  });

/** `clerk migrate runs`, run from the runs folder. */
const runs = (id: string | undefined, options: RunsOptions) =>
  onDisk(runsProgram(id, { cwd: runsDir, ...options }));

/** A run being written, with each step run on the real disk. */
const opened = (run: Run) => ({
  dir: run.dir,
  get record() {
    return run.record();
  },
  append: (line: UserLine) => onDisk(run.append(line)),
  update: (patch: Partial<RunRecord>) => onDisk(run.update(patch)),
  finish: (options?: { notSent?: number }) => onDisk(run.finish(options)),
  release: () => onDisk(run.release),
});

const start = (init: StartRunInit) => onDisk(startRun(runsDir, init)).pipe(Effect.map(opened));

/** Hex sha256 of a file's bytes, as the run store records it. */
const sha256File = (file: string) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const TARGET = { appLabel: "My App", env: "development", instanceId: "ins_1" };

/** The file the fixture's import read, so a continue can find it unchanged. */
const usersFile = () => path.join(runsDir, "users.json");

const partialImport = Effect.fn("partialImport")(function* (init: Partial<StartRunInit> = {}) {
  fs.writeFileSync(usersFile(), "[]");
  const run = yield* start({
    kind: "import",
    target: TARGET,
    source: "clerk",
    file: { path: usersFile(), sha256: sha256File(usersFile()) },
    // What an import with none of the behaviour flags records.
    flags: {},
    ...init,
  });
  yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
  yield* run.append({ sourceId: "b", status: "failed", error: "That email address is taken." });
  yield* run.append({ sourceId: "c", status: "failed", error: "That email address is taken." });
  yield* run.append({
    sourceId: "d",
    status: "skipped",
    reason: "no password (--require-password)",
    code: "no_password",
  });
  return yield* run.finish();
});

/** A finished import of the same file and source, a second after `record`. */
const newerImport = Effect.fn("newerImport")(function* (record: RunRecord, instanceId: string) {
  const run = yield* start({
    kind: "import",
    target: { ...record.target, instanceId },
    source: "clerk",
    file: record.file,
  });
  yield* run.update({ startedAt: new Date(Date.parse(record.startedAt) + 1000).toISOString() });
  return yield* run.finish();
});

describe("runs", () => {
  it.effect("names the runs folder, then lists each run", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport();

      yield* runs(undefined, { runsDir });

      expect(captured.err).toContain(`Runs folder: ${runsDir}`);
      expect(captured.err).toContain(record.id);
      expect(captured.err).toContain("My App (development, ins_1)");
      expect(captured.err).toContain("1 created, 2 failed, 1 skipped");
    }),
  );

  // Counts are written at the finish, which an interrupted run never reaches.
  it.effect("counts an interrupted run from its user lines", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const run = yield* start({
        kind: "import",
        target: { env: "development", instanceId: "ins_1" },
        source: "clerk",
      });
      yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
      yield* run.append({ sourceId: "b", status: "created", clerkId: "user_b" });
      fs.rmSync(path.join(run.dir, "lock"));

      yield* runs(undefined, { runsDir });

      expect(captured.err).toContain("interrupted");
      expect(captured.err).toContain("2 created");
    }),
  );

  it.effect("says so when there are no runs", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* runs(undefined, { runsDir });
      expect(captured.err).toContain("No migration runs yet.");
    }),
  );

  it.effect("--json lists the runs on stdout, with each one's state", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport();

      yield* runs(undefined, { runsDir, json: true });

      const parsed = JSON.parse(captured.out) as { runsDir: string; runs: { id: string }[] };
      expect(parsed).toMatchObject({ runsDir, runs: [{ id: record.id, state: "partial" }] });
    }),
  );
});

describe("runs <id>", () => {
  it.effect("shows the counts, the error breakdown and who did not make it", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport();

      yield* runs(record.id, { runsDir });

      expect(captured.err).toContain("partial");
      expect(stripVTControlCharacters(captured.err)).toContain(
        "2 users: That email address is taken.",
      );
      expect(captured.err).toContain("Failed (2)");
      expect(captured.err).toContain("Skipped (1)");
      expect(captured.err).toContain("no password (--require-password)");
      expect(captured.err).toContain(path.join(runsDir, record.id, "users.ndjson"));
    }),
  );

  it.effect("--json returns the run, its errors, and the failed and skipped users", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport();

      yield* runs(record.id, { runsDir, json: true });

      const parsed = JSON.parse(captured.out) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        run: { id: record.id, state: "partial", counts: { created: 1, failed: 2, skipped: 1 } },
        errors: [{ error: "That email address is taken.", count: 2 }],
        failed: [{ sourceId: "b" }, { sourceId: "c" }],
        skipped: [{ sourceId: "d" }],
      });
    }),
  );

  // The import counted these as failed, so `runs` lists them and why: a
  // create no answer confirmed, and a user with an email left to attach.
  it.effect("shows creates no answer confirmed, and identifiers left to attach", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      fs.writeFileSync(usersFile(), "[]");
      const run = yield* start({
        kind: "import",
        target: TARGET,
        source: "clerk",
        file: { path: usersFile(), sha256: sha256File(usersFile()) },
      });
      yield* run.append({ sourceId: "a", status: "creating" });
      yield* run.append({
        sourceId: "a",
        status: "creating",
        error: "bad gateway (a re-run checks)",
      });
      yield* run.append({
        sourceId: "b",
        status: "created",
        clerkId: "user_b",
        error: "Not added yet: additional email b2@x.dev: Unauthorized request",
        pending: [{ kind: "email", value: "b2@x.dev", verified: true }],
      });
      const record = yield* run.finish();

      yield* runs(record.id, { runsDir, json: true });
      expect(JSON.parse(captured.out)).toMatchObject({
        run: { state: "partial", counts: { creating: 1, pending: 1 } },
        errors: [{ error: "bad gateway (a re-run checks)", count: 1 }],
        unconfirmed: [{ sourceId: "a" }],
        leftToAttach: [{ sourceId: "b" }],
      });

      captured.clear();
      yield* runs(record.id, { runsDir });
      const err = stripVTControlCharacters(captured.err);
      expect(err).toContain("1 created, 1 left to attach, 1 not confirmed");
      expect(err).toContain("Not confirmed (Clerk may have created them; a continue checks) (1)");
      expect(err).toContain("1 user: bad gateway (a re-run checks)");
      // And why each extra is still unattached.
      expect(err).toContain("Identifiers left to attach (1)");
      expect(err).toContain("b  Not added yet: additional email b2@x.dev: Unauthorized request");
    }),
  );

  // Imported, so not failed, but without an email or phone Clerk refused once
  // the user existed: only `users.ndjson` said so before.
  it.effect("warns about users imported without an email or phone Clerk refused", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      fs.writeFileSync(usersFile(), "[]");
      const run = yield* start({
        kind: "import",
        target: TARGET,
        source: "clerk",
        file: { path: usersFile(), sha256: sha256File(usersFile()) },
      });
      yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
      yield* run.append({
        sourceId: "a",
        status: "created",
        clerkId: "user_a",
        error: "Failed to add unverified phone +15555550100: That phone number is taken.",
        refused: ["unverified phone: That phone number is taken."],
      });
      const record = yield* run.finish();

      yield* runs(record.id, { runsDir, json: true });
      expect(JSON.parse(captured.out)).toMatchObject({
        run: { state: "complete", counts: { created: 1 } },
        errors: [],
        warnings: [
          {
            warning:
              "imported without an email or phone Clerk refused: unverified phone: That phone number is taken.",
            count: 1,
          },
        ],
        importedWithout: [{ sourceId: "a" }],
      });

      captured.clear();
      yield* runs(record.id, { runsDir });
      const err = stripVTControlCharacters(captured.err);
      expect(err).toContain(
        "1 user: imported without an email or phone Clerk refused: unverified phone: That phone number is taken.",
      );
      expect(err).toContain("Imported without an email or phone Clerk refused (1)");
    }),
  );

  // Clerk refused the first phone on the create, retried without it: the
  // import's summary warned, so `runs <id>` has to as well.
  it.effect("warns about users imported without their phone", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      fs.writeFileSync(usersFile(), "[]");
      const run = yield* start({
        kind: "import",
        target: TARGET,
        source: "clerk",
        file: { path: usersFile(), sha256: sha256File(usersFile()) },
      });
      yield* run.append({
        sourceId: "a",
        status: "created",
        clerkId: "user_a",
        error:
          "Failed to add phone +31612345678: Phone numbers from this country are not supported.",
        phoneRefused: "Phone numbers from this country are not supported.",
      });
      const record = yield* run.finish();
      yield* runs(record.id, { runsDir, json: true });
      expect(JSON.parse(captured.out)).toMatchObject({
        warnings: [
          {
            warning:
              "imported without their phone: Phone numbers from this country are not supported.",
            count: 1,
          },
        ],
        importedWithout: [{ sourceId: "a" }],
      });

      captured.clear();
      yield* runs(record.id, { runsDir });
      const err = stripVTControlCharacters(captured.err);
      expect(err).toContain(
        "1 user: imported without their phone: Phone numbers from this country are not supported.",
      );
      expect(err).toContain("Imported without an email or phone Clerk refused (1)");
    }),
  );

  // Undo writes its `deleted` lines to its own run: the import's still end on
  // `created`, for users that no longer exist.
  it.effect("warns about nothing once the run is undone in full", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      fs.writeFileSync(usersFile(), "[]");
      const run = yield* start({
        kind: "import",
        target: TARGET,
        source: "clerk",
        file: { path: usersFile(), sha256: sha256File(usersFile()) },
      });
      yield* run.append({
        sourceId: "a",
        status: "created",
        clerkId: "user_a",
        error: "Failed to add unverified phone +15555550100: That phone number is taken.",
        refused: ["unverified phone: That phone number is taken."],
      });
      const record = yield* run.finish();
      const undo = yield* start({ kind: "undo", target: TARGET, undoes: record.id });
      yield* undo.append({ sourceId: "a", status: "deleted", clerkId: "user_a" });
      yield* undo.finish();

      yield* runs(record.id, { runsDir, json: true });
      expect(JSON.parse(captured.out)).toMatchObject({ warnings: [], importedWithout: [] });

      captured.clear();
      yield* runs(record.id, { runsDir });
      const err = stripVTControlCharacters(captured.err);
      expect(err).not.toContain("Warnings");
      expect(err).not.toContain("Imported without");
    }),
  );

  // A partial undo leaves the users it deleted out of the warnings and lists.
  it.effect("warns about no user a partial undo deleted", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      fs.writeFileSync(usersFile(), "[]");
      const run = yield* start({
        kind: "import",
        target: TARGET,
        source: "clerk",
        file: { path: usersFile(), sha256: sha256File(usersFile()) },
      });
      for (const id of ["a", "b"]) {
        yield* run.append({
          sourceId: id,
          status: "created",
          clerkId: `user_${id}`,
          refused: ["unverified phone: That phone number is taken."],
          pending: [{ kind: "phone", value: "+15555550100", verified: false }],
        });
      }
      const record = yield* run.finish();
      const undo = yield* start({ kind: "undo", target: TARGET, undoes: record.id });
      yield* undo.append({ sourceId: "a", status: "deleted", clerkId: "user_a" });
      yield* undo.release();

      yield* runs(record.id, { runsDir, json: true });
      expect(JSON.parse(captured.out)).toMatchObject({
        warnings: [{ count: 1 }],
        importedWithout: [{ sourceId: "b" }],
        leftToAttach: [{ sourceId: "b" }],
      });

      // The count follows the list.
      captured.clear();
      yield* runs(record.id, { runsDir });
      expect(stripVTControlCharacters(captured.err)).toMatch(
        /^Result +2 created, 1 left to attach$/m,
      );
    }),
  );

  // Undo finds an in-flight user by the run's marker and deletes it, writing
  // the delete to its own run. Until it finishes, one it didn't delete may
  // still be in Clerk. Once it has, none with the marker is left.
  it.effect("lists no unconfirmed user an undo deleted, and none once it finished", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      fs.writeFileSync(usersFile(), "[]");
      const run = yield* start({
        kind: "import",
        target: TARGET,
        source: "clerk",
        file: { path: usersFile(), sha256: sha256File(usersFile()) },
      });
      yield* run.append({
        sourceId: "a",
        status: "creating",
        error: "bad gateway (a re-run checks)",
      });
      yield* run.append({
        sourceId: "b",
        status: "creating",
        error: "timed out (a re-run checks)",
      });
      yield* run.append({
        sourceId: "c",
        status: "created",
        clerkId: "user_c",
        pending: [{ kind: "phone", value: "+15555550100", verified: false }],
      });
      yield* run.release();
      const undo = yield* start({ kind: "undo", target: TARGET, undoes: run.record.id });
      yield* undo.append({ sourceId: "a", clerkId: "user_a", status: "deleted" });
      yield* undo.release();

      yield* runs(run.record.id, { runsDir, json: true });
      expect(JSON.parse(captured.out)).toMatchObject({
        run: { counts: { created: 2, creating: 1, pending: 1 } },
        unconfirmed: [{ sourceId: "b" }],
        errors: [{ error: "timed out (a re-run checks)", count: 1 }],
      });

      captured.clear();
      yield* runs(run.record.id, { runsDir });
      let err = stripVTControlCharacters(captured.err);
      expect(err).toMatch(/^Result +2 created, 1 left to attach, 1 not confirmed$/m);
      expect(err).not.toContain("bad gateway");
      expect(err).toContain("Not confirmed (Clerk may have created them; the undo checks) (1)");
      expect(err).not.toMatch(/^ {2}a\b/m);

      // The listing counts it the same way.
      captured.clear();
      yield* runs(undefined, { runsDir, json: true });
      const listed = (JSON.parse(captured.out) as { runs: RunRecord[] }).runs;
      expect(listed.find((record) => record.id === run.record.id)?.counts).toMatchObject({
        created: 2,
        creating: 1,
        pending: 1,
      });

      // The undo finishes: it deletes c, and looked b up by the marker and found nothing.
      yield* undo.append({ sourceId: "c", clerkId: "user_c", status: "deleted" });
      yield* undo.finish();
      yield* onDisk(patchRun(runsDir, run.record.id, { status: "undone" }));
      captured.clear();
      yield* runs(run.record.id, { runsDir, json: true });
      expect(JSON.parse(captured.out)).toMatchObject({
        run: { state: "undone" },
        unconfirmed: [],
        errors: [],
      });

      captured.clear();
      yield* runs(run.record.id, { runsDir });
      err = stripVTControlCharacters(captured.err);
      expect(err).toMatch(/^Result +2 created$/m);
      expect(err).not.toContain("Not confirmed (");
      expect(err).not.toContain("timed out");

      captured.clear();
      yield* runs(undefined, { runsDir });
      err = stripVTControlCharacters(captured.err);
      expect(err).not.toContain("not confirmed");
      expect(err).not.toContain("left to attach");
    }),
  );

  // A finished run's counts come from run.json, not its lines: the same holds.
  it.effect("counts no unconfirmed user once an undo deleted them all", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      fs.writeFileSync(usersFile(), "[]");
      const run = yield* start({
        kind: "import",
        target: TARGET,
        source: "clerk",
        file: { path: usersFile(), sha256: sha256File(usersFile()) },
      });
      yield* run.append({
        sourceId: "a",
        status: "creating",
        error: "bad gateway (a re-run checks)",
      });
      yield* run.finish();
      const undo = yield* start({ kind: "undo", target: TARGET, undoes: run.record.id });
      yield* undo.append({ sourceId: "a", clerkId: "user_a", status: "deleted" });
      yield* undo.finish();
      yield* onDisk(patchRun(runsDir, run.record.id, { status: "undone" }));

      yield* runs(run.record.id, { runsDir, json: true });
      const view = JSON.parse(captured.out) as {
        run: RunRecord;
        unconfirmed: unknown[];
        errors: unknown[];
      };
      expect(view.run.counts).toMatchObject({ created: 1 });
      expect(view.run.counts).not.toHaveProperty("creating");
      expect(view.unconfirmed).toEqual([]);
      expect(view.errors).toEqual([]);

      captured.clear();
      yield* runs(undefined, { runsDir });
      expect(stripVTControlCharacters(captured.err)).not.toContain("not confirmed");
    }),
  );

  // A stopped import's unsent users have no lines: only the count says so.
  it.effect("shows the users a stopped import never sent, in the list and the run", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      fs.writeFileSync(usersFile(), "[]");
      const run = yield* start({
        kind: "import",
        target: TARGET,
        source: "clerk",
        file: { path: usersFile(), sha256: sha256File(usersFile()) },
        flags: {},
      });
      yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
      const record = yield* run.finish({ notSent: 9000 });

      yield* runs(undefined, { runsDir });
      expect(stripVTControlCharacters(captured.err)).toContain("1 created, 9000 not sent");

      captured.clear();
      yield* runs(record.id, { runsDir });
      expect(stripVTControlCharacters(captured.err)).toContain("1 created, 9000 not sent");
    }),
  );

  // An unfinished run is counted from its lines, `pending` included.
  it.effect("counts identifiers left to attach on a run that never finished", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport();
      const run = opened(yield* onDisk(continueRun(runsDir, record)));
      yield* run.append({
        sourceId: "e",
        status: "created",
        clerkId: "user_e",
        pending: [{ kind: "email", value: "e2@x.dev", verified: true }],
      });
      yield* run.release();

      yield* runs(record.id, { runsDir });

      expect(stripVTControlCharacters(captured.err)).toContain("interrupted");
      expect(stripVTControlCharacters(captured.err)).toContain("2 created, 1 left to attach");
    }),
  );

  // The record says where the key came from, and which instance to reach
  // again. One row per key source, so none is left to drop its target.
  it.effect.each([
    [{ keySource: "--secret-key" }, "--secret-key <key>"],
    [{ keySource: "--app", appId: "app_1" }, "--app app_1 --instance ins_1"],
    // Left out, a profile resolves development, and only from its own directory.
    [{ keySource: "linked profile", appId: "app_1" }, "--app app_1 --instance ins_1"],
    // Maybe no longer exported, and `--instance` is refused next to a `.env`.
    [{ keySource: "CLERK_SECRET_KEY env var" }, "--secret-key <key>"],
    // A framework's own variable, exported the same way: without it, `.env`'s
    // key would be read instead.
    [{ keySource: "NUXT_CLERK_SECRET_KEY env var" }, "--secret-key <key>"],
    // Both refuse `--instance`, and the file names the key.
    [{ keySource: ".env" }, "--runs-dir"],
    [{ keySource: "accountless app (.clerk/.tmp/keyless.json)" }, "--runs-dir"],
    // No `--instance` resolves a stand-in, and a bare `--app` resolves development: the key.
    [
      { keySource: "--app", appId: "app_1", instanceId: "key_abc" },
      "--secret-key <key> --runs-dir",
    ],
    [
      { keySource: "linked profile", appId: "app_1", instanceId: "key_abc" },
      "--secret-key <key> --runs-dir",
    ],
  ] as const)("the next command keeps the import's target from %o", ([target, expected]) =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport();
      const file = path.join(runsDir, record.id, "run.json");
      fs.writeFileSync(
        file,
        JSON.stringify({ ...record, target: { ...record.target, ...target } }),
      );

      yield* runs(record.id, { runsDir, json: true });

      const { next } = JSON.parse(captured.out) as { next: string[] };
      expect(next.at(-1)).toContain(`clerk migrate undo ${record.id} ${expected}`);
    }),
  );

  // The suggested undo has to look in the same runs folder.
  it.effect("the next command keeps the runs folder", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport();

      yield* runs(record.id, { runsDir, json: true });

      const { next } = JSON.parse(captured.out) as { next: string[] };
      expect(next.at(-1)).toContain(
        `clerk migrate undo ${record.id} --runs-dir ${quoteArg(runsDir)}`,
      );
    }),
  );

  // A partial run is continued by importing the same file again.
  it.effect("a partial import suggests re-running it, then undoing it", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport();

      yield* runs(record.id, { runsDir, json: true });

      const { next } = JSON.parse(captured.out) as { next: string[] };
      expect(next).toHaveLength(2);
      expect(next[0]).toContain(
        `clerk migrate import ${quoteArg(usersFile())} --source clerk --runs-dir ${quoteArg(runsDir)}`,
      );
      expect(next[0]).toContain("to retry the users it didn't finish");
      // Run as printed, it goes ahead rather than asking for consent.
      expect(next[0]).toContain(`--runs-dir ${quoteArg(runsDir)} --yes\``);
    }),
  );

  // An earlier build of this branch wrote none, or a string[]: a continue
  // without them would create the users --require-password held back.
  it.effect.each([
    ["no flags", undefined],
    ["flags as a string[]", ["--require-password"]],
  ] as const)("offers no continue for a run with %s", ([, flags]) =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport({ flags: flags as StartRunInit["flags"] });

      yield* runs(record.id, { runsDir, json: true });

      const { next } = JSON.parse(captured.out) as { next: string[] };
      expect(next).toEqual([expect.stringContaining(`clerk migrate undo ${record.id}`)]);
    }),
  );

  // Left out, the continue creates the users --require-password held back.
  it.effect("the continue repeats the flags the import ran with", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport({ flags: { requirePassword: true } });

      yield* runs(record.id, { runsDir, json: true });

      const { next } = JSON.parse(captured.out) as { next: string[] };
      expect(next[0]).toContain("--source clerk --require-password --runs-dir");
    }),
  );

  // The continue carries --require-password, so it would leave them out again.
  it.effect("offers no continue when only --require-password skips are left", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      fs.writeFileSync(usersFile(), "[]");
      const run = yield* start({
        kind: "import",
        target: TARGET,
        source: "clerk",
        file: { path: usersFile(), sha256: sha256File(usersFile()) },
        flags: { requirePassword: true },
      });
      yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
      yield* run.append({
        sourceId: "d",
        status: "skipped",
        reason: "no password (--require-password)",
        code: "no_password",
      });
      const record = yield* run.finish();

      yield* runs(record.id, { runsDir, json: true });

      const { run: shown, next } = JSON.parse(captured.out) as { run: RunRecord; next: string[] };
      expect(shown.status).toBe("partial");
      expect(next).toEqual([expect.stringContaining(`clerk migrate undo ${record.id}`)]);
    }),
  );

  // The continue reads the same file, so the checks skip them again.
  it.effect("offers no continue when only skips for the file's own data are left", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      fs.writeFileSync(usersFile(), "[]");
      const run = yield* start({
        kind: "import",
        target: TARGET,
        source: "clerk",
        file: { path: usersFile(), sha256: sha256File(usersFile()) },
        flags: { allowPartial: true },
      });
      yield* run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
      yield* run.append({
        sourceId: "b",
        status: "skipped",
        reason: "invalid: Invalid email",
        code: "in_file",
      });
      const record = yield* run.finish();

      yield* runs(record.id, { runsDir, json: true });

      const { next } = JSON.parse(captured.out) as { next: string[] };
      expect(next).toEqual([expect.stringContaining(`clerk migrate undo ${record.id}`)]);
    }),
  );

  // Each of these would start another run, or refuse, rather than continue it.
  describe("offers only the undo when importing the file again would not continue the run", () => {
    const onlyUndo = (id: string) =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* runs(id, { runsDir, json: true });
        const { next } = JSON.parse(captured.out) as { next: string[] };
        expect(next).toEqual([expect.stringContaining(`clerk migrate undo ${id}`)]);
      });

    // In the stand-in rows, `runs` has no key, so it can't tell whether a
    // stand-in is `ins_1`: an import with that key could take the newer run.
    it.effect.each([
      ["a newer run of the same file", "ins_1", "ins_1"],
      ["a newer run under a key's stand-in, when this one has a real ID", "ins_1", "key_abc"],
      ["a newer run under a real ID, when this one has a key's stand-in", "key_abc", "ins_1"],
    ] as const)("%s", ([_name, instanceId, newerInstanceId]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const record = yield* partialImport({ target: { ...TARGET, instanceId } });
        yield* newerImport(record, newerInstanceId);

        yield* onlyUndo(record.id);
      }),
    );

    it.effect("a file changed since", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const record = yield* partialImport();
        fs.writeFileSync(usersFile(), "[{}]");

        yield* onlyUndo(record.id);
      }),
    );

    it.effect("an undo of it left unfinished", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const record = yield* partialImport();
        yield* (yield* start({ kind: "undo", target: record.target, undoes: record.id })).release();

        yield* onlyUndo(record.id);
      }),
    );

    // Cut off before it marked the import undone: an import starts a new run.
    it.effect("an undo of it that finished", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const record = yield* partialImport();
        yield* (yield* start({ kind: "undo", target: record.target, undoes: record.id })).finish();

        yield* onlyUndo(record.id);
      }),
    );
  });

  // Dev first, then prod, from the same file: the dev run is still the one
  // an import into dev continues.
  it.effect("a newer run on another instance keeps the continue", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport();
      yield* newerImport(record, "ins_2");

      yield* runs(record.id, { runsDir, json: true });

      const { next } = JSON.parse(captured.out) as { next: string[] };
      expect(next).toHaveLength(2);
      expect(next[0]).toContain("to retry the users it didn't finish");
    }),
  );

  // The record has the custom source's hash, not its path.
  it.effect("a partial import from a source you wrote names the source file to pass", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const record = yield* partialImport({ source: "acme", sourceHash: "abc123" });

      yield* runs(record.id, { runsDir, json: true });

      const { next } = JSON.parse(captured.out) as { next: string[] };
      expect(next[0]).toContain(
        `clerk migrate import ${quoteArg(usersFile())} --source SOURCE_FILE`,
      );
      expect(next[0]).toContain("with SOURCE_FILE replaced by the path to the source you wrote");
    }),
  );

  it.effect("an unknown ID is a usage error", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const error = yield* Effect.flip(runs("nope", { runsDir }));
      expect(error.message).toMatch(/No run `nope`/);
    }),
  );

  it.effect("an unknown ID lists the same runs folder", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const error = yield* Effect.flip(runs("nope", { runsDir }));
      expect(error.message).toContain(`clerk migrate runs --runs-dir ${quoteArg(runsDir)}`);
    }),
  );
});

describe("telemetry", () => {
  /** `clerk migrate runs <id>`, with what it reports to telemetry recorded. */
  const shown = (id: string) =>
    Effect.gen(function* () {
      const telemetry = recordingTelemetry();
      yield* onDisk(
        runsProgram(id, { cwd: runsDir, runsDir }).pipe(Effect.provide(telemetry.layer)),
      );
      return telemetry;
    });

  it.effect("showing one run records its source and instance", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* partialImport({ target: { ...TARGET, appId: "app_1" } });
      const { sources, targets } = yield* shown(record.id);
      expect(sources.at(-1)).toBe("clerk");
      expect(targets.at(-1)).toMatchObject({ appId: "app_1", instanceId: "ins_1" });
    }),
  );

  it.effect("a run imported through a source you wrote records custom", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const record = yield* partialImport({ sourceHash: "abc123" });
      const { sources } = yield* shown(record.id);
      expect(sources.at(-1)).toBe("custom");
    }),
  );
});
