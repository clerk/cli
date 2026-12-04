import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Cause, Exit, type FileSystem } from "effect";
import { toFailure } from "../../lib/errors.ts";
import { quoteArg } from "../../lib/json-body.ts";
import { CommandFailure } from "../../startup/failure.ts";
import { fakePlatform, notARepo } from "../../test/lib/platform.ts";
import { captureTelemetryPayload, useCaptureLog } from "../../test/lib/stubs.ts";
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
import { driveEffect, realFileSystem } from "./test-helpers.ts";

const captured = useCaptureLog();

let realFs: FileSystem.FileSystem;
let runsDir: string;

beforeAll(() => {
  realFs = realFileSystem();
});

beforeEach(() => {
  runsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-runs-")));
});

afterEach(() => {
  fs.rmSync(runsDir, { recursive: true, force: true });
});

/**
 * Runs `program` over the real disk, outside any git checkout, failing with
 * what the global handler would print.
 */
async function onDisk<A, E>(program: Parameters<typeof driveEffect<A, E>>[0]): Promise<A> {
  const exit = await driveEffect(
    program,
    fakePlatform({ fileSystem: realFs, spawn: notARepo }).layer,
  );
  if (Exit.isFailure(exit)) throw new CommandFailure(toFailure(Cause.squash(exit.cause)));
  return exit.value;
}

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

const start = async (init: StartRunInit) => opened(await onDisk(startRun(runsDir, init)));

/** Hex sha256 of a file's bytes, as the run store records it. */
const sha256File = (file: string) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const TARGET = { appLabel: "My App", env: "development", instanceId: "ins_1" };

/** The file the fixture's import read, so a continue can find it unchanged. */
const usersFile = () => path.join(runsDir, "users.json");

async function partialImport(init: Partial<StartRunInit> = {}) {
  fs.writeFileSync(usersFile(), "[]");
  const run = await start({
    kind: "import",
    target: TARGET,
    source: "clerk",
    file: { path: usersFile(), sha256: sha256File(usersFile()) },
    // What an import with none of the behaviour flags records.
    flags: {},
    ...init,
  });
  await run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
  await run.append({ sourceId: "b", status: "failed", error: "That email address is taken." });
  await run.append({ sourceId: "c", status: "failed", error: "That email address is taken." });
  await run.append({
    sourceId: "d",
    status: "skipped",
    reason: "no password (--require-password)",
    code: "no_password",
  });
  return run.finish();
}

/** A finished import of the same file and source, a second after `record`. */
async function newerImport(record: RunRecord, instanceId: string) {
  const run = await start({
    kind: "import",
    target: { ...record.target, instanceId },
    source: "clerk",
    file: record.file,
  });
  await run.update({ startedAt: new Date(Date.parse(record.startedAt) + 1000).toISOString() });
  return run.finish();
}

describe("runs", () => {
  test("names the runs folder, then lists each run", async () => {
    const record = await partialImport();

    await runs(undefined, { runsDir });

    expect(captured.err).toContain(`Runs folder: ${runsDir}`);
    expect(captured.err).toContain(record.id);
    expect(captured.err).toContain("My App (development, ins_1)");
    expect(captured.err).toContain("1 created, 2 failed, 1 skipped");
  });

  // Counts are written at the finish, which an interrupted run never reaches.
  test("counts an interrupted run from its user lines", async () => {
    const run = await start({
      kind: "import",
      target: { env: "development", instanceId: "ins_1" },
      source: "clerk",
    });
    await run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
    await run.append({ sourceId: "b", status: "created", clerkId: "user_b" });
    fs.rmSync(path.join(run.dir, "lock"));

    await runs(undefined, { runsDir });

    expect(captured.err).toContain("interrupted");
    expect(captured.err).toContain("2 created");
  });

  test("says so when there are no runs", async () => {
    await runs(undefined, { runsDir });
    expect(captured.err).toContain("No migration runs yet.");
  });

  test("--json lists the runs on stdout, with each one's state", async () => {
    const record = await partialImport();

    await runs(undefined, { runsDir, json: true });

    const parsed = JSON.parse(captured.out) as { runsDir: string; runs: { id: string }[] };
    expect(parsed).toMatchObject({ runsDir, runs: [{ id: record.id, state: "partial" }] });
  });
});

describe("runs <id>", () => {
  test("shows the counts, the error breakdown and who did not make it", async () => {
    const record = await partialImport();

    await runs(record.id, { runsDir });

    expect(captured.err).toContain("partial");
    expect(Bun.stripANSI(captured.err)).toContain("2 users: That email address is taken.");
    expect(captured.err).toContain("Failed (2)");
    expect(captured.err).toContain("Skipped (1)");
    expect(captured.err).toContain("no password (--require-password)");
    expect(captured.err).toContain(path.join(runsDir, record.id, "users.ndjson"));
  });

  test("--json returns the run, its errors, and the failed and skipped users", async () => {
    const record = await partialImport();

    await runs(record.id, { runsDir, json: true });

    const parsed = JSON.parse(captured.out) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      run: { id: record.id, state: "partial", counts: { created: 1, failed: 2, skipped: 1 } },
      errors: [{ error: "That email address is taken.", count: 2 }],
      failed: [{ sourceId: "b" }, { sourceId: "c" }],
      skipped: [{ sourceId: "d" }],
    });
  });

  // The import counted these as failed, so `runs` lists them and why: a
  // create no answer confirmed, and a user with an email left to attach.
  test("shows creates no answer confirmed, and identifiers left to attach", async () => {
    fs.writeFileSync(usersFile(), "[]");
    const run = await start({
      kind: "import",
      target: TARGET,
      source: "clerk",
      file: { path: usersFile(), sha256: sha256File(usersFile()) },
    });
    await run.append({ sourceId: "a", status: "creating" });
    await run.append({ sourceId: "a", status: "creating", error: "bad gateway (a re-run checks)" });
    await run.append({
      sourceId: "b",
      status: "created",
      clerkId: "user_b",
      error: "Not added yet: additional email b2@x.dev: Unauthorized request",
      pending: [{ kind: "email", value: "b2@x.dev", verified: true }],
    });
    const record = await run.finish();

    await runs(record.id, { runsDir, json: true });
    expect(JSON.parse(captured.out)).toMatchObject({
      run: { state: "partial", counts: { creating: 1, pending: 1 } },
      errors: [{ error: "bad gateway (a re-run checks)", count: 1 }],
      unconfirmed: [{ sourceId: "a" }],
      leftToAttach: [{ sourceId: "b" }],
    });

    captured.clear();
    await runs(record.id, { runsDir });
    const err = Bun.stripANSI(captured.err);
    expect(err).toContain("1 created, 1 left to attach, 1 not confirmed");
    expect(err).toContain("Not confirmed (Clerk may have created them; a continue checks) (1)");
    expect(err).toContain("1 user: bad gateway (a re-run checks)");
    // And why each extra is still unattached.
    expect(err).toContain("Identifiers left to attach (1)");
    expect(err).toContain("b  Not added yet: additional email b2@x.dev: Unauthorized request");
  });

  // Imported, so not failed, but without an email or phone Clerk refused once
  // the user existed: only `users.ndjson` said so before.
  test("warns about users imported without an email or phone Clerk refused", async () => {
    fs.writeFileSync(usersFile(), "[]");
    const run = await start({
      kind: "import",
      target: TARGET,
      source: "clerk",
      file: { path: usersFile(), sha256: sha256File(usersFile()) },
    });
    await run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
    await run.append({
      sourceId: "a",
      status: "created",
      clerkId: "user_a",
      error: "Failed to add unverified phone +15555550100: That phone number is taken.",
      refused: ["unverified phone: That phone number is taken."],
    });
    const record = await run.finish();

    await runs(record.id, { runsDir, json: true });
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
    await runs(record.id, { runsDir });
    const err = Bun.stripANSI(captured.err);
    expect(err).toContain(
      "1 user: imported without an email or phone Clerk refused: unverified phone: That phone number is taken.",
    );
    expect(err).toContain("Imported without an email or phone Clerk refused (1)");
  });

  // Clerk refused the first phone on the create, retried without it: the
  // import's summary warned, so `runs <id>` has to as well.
  test("warns about users imported without their phone", async () => {
    fs.writeFileSync(usersFile(), "[]");
    const run = await start({
      kind: "import",
      target: TARGET,
      source: "clerk",
      file: { path: usersFile(), sha256: sha256File(usersFile()) },
    });
    await run.append({
      sourceId: "a",
      status: "created",
      clerkId: "user_a",
      error: "Failed to add phone +31612345678: Phone numbers from this country are not supported.",
      phoneRefused: "Phone numbers from this country are not supported.",
    });
    const record = await run.finish();

    await runs(record.id, { runsDir, json: true });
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
    await runs(record.id, { runsDir });
    const err = Bun.stripANSI(captured.err);
    expect(err).toContain(
      "1 user: imported without their phone: Phone numbers from this country are not supported.",
    );
    expect(err).toContain("Imported without an email or phone Clerk refused (1)");
  });

  // Undo writes its `deleted` lines to its own run: the import's still end on
  // `created`, for users that no longer exist.
  test("warns about nothing once the run is undone in full", async () => {
    fs.writeFileSync(usersFile(), "[]");
    const run = await start({
      kind: "import",
      target: TARGET,
      source: "clerk",
      file: { path: usersFile(), sha256: sha256File(usersFile()) },
    });
    await run.append({
      sourceId: "a",
      status: "created",
      clerkId: "user_a",
      error: "Failed to add unverified phone +15555550100: That phone number is taken.",
      refused: ["unverified phone: That phone number is taken."],
    });
    const record = await run.finish();
    const undo = await start({ kind: "undo", target: TARGET, undoes: record.id });
    await undo.append({ sourceId: "a", status: "deleted", clerkId: "user_a" });
    await undo.finish();

    await runs(record.id, { runsDir, json: true });
    expect(JSON.parse(captured.out)).toMatchObject({ warnings: [], importedWithout: [] });

    captured.clear();
    await runs(record.id, { runsDir });
    const err = Bun.stripANSI(captured.err);
    expect(err).not.toContain("Warnings");
    expect(err).not.toContain("Imported without");
  });

  // A partial undo leaves the users it deleted out of the warnings and lists.
  test("warns about no user a partial undo deleted", async () => {
    fs.writeFileSync(usersFile(), "[]");
    const run = await start({
      kind: "import",
      target: TARGET,
      source: "clerk",
      file: { path: usersFile(), sha256: sha256File(usersFile()) },
    });
    for (const id of ["a", "b"]) {
      await run.append({
        sourceId: id,
        status: "created",
        clerkId: `user_${id}`,
        refused: ["unverified phone: That phone number is taken."],
        pending: [{ kind: "phone", value: "+15555550100", verified: false }],
      });
    }
    const record = await run.finish();
    const undo = await start({ kind: "undo", target: TARGET, undoes: record.id });
    await undo.append({ sourceId: "a", status: "deleted", clerkId: "user_a" });
    await undo.release();

    await runs(record.id, { runsDir, json: true });
    expect(JSON.parse(captured.out)).toMatchObject({
      warnings: [{ count: 1 }],
      importedWithout: [{ sourceId: "b" }],
      leftToAttach: [{ sourceId: "b" }],
    });

    // The count follows the list.
    captured.clear();
    await runs(record.id, { runsDir });
    expect(Bun.stripANSI(captured.err)).toMatch(/^Result +2 created, 1 left to attach$/m);
  });

  // Undo finds an in-flight user by the run's marker and deletes it, writing
  // the delete to its own run. Until it finishes, one it didn't delete may
  // still be in Clerk. Once it has, none with the marker is left.
  test("lists no unconfirmed user an undo deleted, and none once it finished", async () => {
    fs.writeFileSync(usersFile(), "[]");
    const run = await start({
      kind: "import",
      target: TARGET,
      source: "clerk",
      file: { path: usersFile(), sha256: sha256File(usersFile()) },
    });
    await run.append({ sourceId: "a", status: "creating", error: "bad gateway (a re-run checks)" });
    await run.append({ sourceId: "b", status: "creating", error: "timed out (a re-run checks)" });
    await run.append({
      sourceId: "c",
      status: "created",
      clerkId: "user_c",
      pending: [{ kind: "phone", value: "+15555550100", verified: false }],
    });
    await run.release();
    const undo = await start({ kind: "undo", target: TARGET, undoes: run.record.id });
    await undo.append({ sourceId: "a", clerkId: "user_a", status: "deleted" });
    await undo.release();

    await runs(run.record.id, { runsDir, json: true });
    expect(JSON.parse(captured.out)).toMatchObject({
      run: { counts: { created: 2, creating: 1, pending: 1 } },
      unconfirmed: [{ sourceId: "b" }],
      errors: [{ error: "timed out (a re-run checks)", count: 1 }],
    });

    captured.clear();
    await runs(run.record.id, { runsDir });
    let err = Bun.stripANSI(captured.err);
    expect(err).toMatch(/^Result +2 created, 1 left to attach, 1 not confirmed$/m);
    expect(err).not.toContain("bad gateway");
    expect(err).toContain("Not confirmed (Clerk may have created them; the undo checks) (1)");
    expect(err).not.toMatch(/^ {2}a\b/m);

    // The listing counts it the same way.
    captured.clear();
    await runs(undefined, { runsDir, json: true });
    const listed = (JSON.parse(captured.out) as { runs: RunRecord[] }).runs;
    expect(listed.find((record) => record.id === run.record.id)?.counts).toMatchObject({
      created: 2,
      creating: 1,
      pending: 1,
    });

    // The undo finishes: it deletes c, and looked b up by the marker and found nothing.
    await undo.append({ sourceId: "c", clerkId: "user_c", status: "deleted" });
    await undo.finish();
    await onDisk(patchRun(runsDir, run.record.id, { status: "undone" }));
    captured.clear();
    await runs(run.record.id, { runsDir, json: true });
    expect(JSON.parse(captured.out)).toMatchObject({
      run: { state: "undone" },
      unconfirmed: [],
      errors: [],
    });

    captured.clear();
    await runs(run.record.id, { runsDir });
    err = Bun.stripANSI(captured.err);
    expect(err).toMatch(/^Result +2 created$/m);
    expect(err).not.toContain("Not confirmed (");
    expect(err).not.toContain("timed out");

    captured.clear();
    await runs(undefined, { runsDir });
    err = Bun.stripANSI(captured.err);
    expect(err).not.toContain("not confirmed");
    expect(err).not.toContain("left to attach");
  });

  // A finished run's counts come from run.json, not its lines: the same holds.
  test("counts no unconfirmed user once an undo deleted them all", async () => {
    fs.writeFileSync(usersFile(), "[]");
    const run = await start({
      kind: "import",
      target: TARGET,
      source: "clerk",
      file: { path: usersFile(), sha256: sha256File(usersFile()) },
    });
    await run.append({ sourceId: "a", status: "creating", error: "bad gateway (a re-run checks)" });
    await run.finish();
    const undo = await start({ kind: "undo", target: TARGET, undoes: run.record.id });
    await undo.append({ sourceId: "a", clerkId: "user_a", status: "deleted" });
    await undo.finish();
    await onDisk(patchRun(runsDir, run.record.id, { status: "undone" }));

    await runs(run.record.id, { runsDir, json: true });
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
    await runs(undefined, { runsDir });
    expect(Bun.stripANSI(captured.err)).not.toContain("not confirmed");
  });

  // A stopped import's unsent users have no lines: only the count says so.
  test("shows the users a stopped import never sent, in the list and the run", async () => {
    fs.writeFileSync(usersFile(), "[]");
    const run = await start({
      kind: "import",
      target: TARGET,
      source: "clerk",
      file: { path: usersFile(), sha256: sha256File(usersFile()) },
      flags: {},
    });
    await run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
    const record = await run.finish({ notSent: 9000 });

    await runs(undefined, { runsDir });
    expect(Bun.stripANSI(captured.err)).toContain("1 created, 9000 not sent");

    captured.clear();
    await runs(record.id, { runsDir });
    expect(Bun.stripANSI(captured.err)).toContain("1 created, 9000 not sent");
  });

  // An unfinished run is counted from its lines, `pending` included.
  test("counts identifiers left to attach on a run that never finished", async () => {
    const record = await partialImport();
    const run = opened(await onDisk(continueRun(runsDir, record)));
    await run.append({
      sourceId: "e",
      status: "created",
      clerkId: "user_e",
      pending: [{ kind: "email", value: "e2@x.dev", verified: true }],
    });
    await run.release();

    await runs(record.id, { runsDir });

    expect(Bun.stripANSI(captured.err)).toContain("interrupted");
    expect(Bun.stripANSI(captured.err)).toContain("2 created, 1 left to attach");
  });

  // The record says where the key came from, and which instance to reach
  // again. One row per key source, so none is left to drop its target.
  test.each([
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
  ])("the next command keeps the import's target from %o", async (target, expected) => {
    const record = await partialImport();
    const file = path.join(runsDir, record.id, "run.json");
    fs.writeFileSync(file, JSON.stringify({ ...record, target: { ...record.target, ...target } }));

    await runs(record.id, { runsDir, json: true });

    const { next } = JSON.parse(captured.out) as { next: string[] };
    expect(next.at(-1)).toContain(`clerk migrate undo ${record.id} ${expected}`);
  });

  // The suggested undo has to look in the same runs folder.
  test("the next command keeps the runs folder", async () => {
    const record = await partialImport();

    await runs(record.id, { runsDir, json: true });

    const { next } = JSON.parse(captured.out) as { next: string[] };
    expect(next.at(-1)).toContain(
      `clerk migrate undo ${record.id} --runs-dir ${quoteArg(runsDir)}`,
    );
  });

  // A partial run is continued by importing the same file again.
  test("a partial import suggests re-running it, then undoing it", async () => {
    const record = await partialImport();

    await runs(record.id, { runsDir, json: true });

    const { next } = JSON.parse(captured.out) as { next: string[] };
    expect(next).toHaveLength(2);
    expect(next[0]).toContain(
      `clerk migrate import ${quoteArg(usersFile())} --source clerk --runs-dir ${quoteArg(runsDir)}`,
    );
    expect(next[0]).toContain("to retry the users it didn't finish");
    // Run as printed, it goes ahead rather than asking for consent.
    expect(next[0]).toContain(`--runs-dir ${quoteArg(runsDir)} --yes\``);
  });

  // An earlier build of this branch wrote none, or a string[]: a continue
  // without them would create the users --require-password held back.
  test.each([
    ["no flags", undefined],
    ["flags as a string[]", ["--require-password"]],
  ])("offers no continue for a run with %s", async (_, flags) => {
    const record = await partialImport({ flags: flags as StartRunInit["flags"] });

    await runs(record.id, { runsDir, json: true });

    const { next } = JSON.parse(captured.out) as { next: string[] };
    expect(next).toEqual([expect.stringContaining(`clerk migrate undo ${record.id}`)]);
  });

  // Left out, the continue creates the users --require-password held back.
  test("the continue repeats the flags the import ran with", async () => {
    const record = await partialImport({ flags: { requirePassword: true } });

    await runs(record.id, { runsDir, json: true });

    const { next } = JSON.parse(captured.out) as { next: string[] };
    expect(next[0]).toContain("--source clerk --require-password --runs-dir");
  });

  // The continue carries --require-password, so it would leave them out again.
  test("offers no continue when only --require-password skips are left", async () => {
    fs.writeFileSync(usersFile(), "[]");
    const run = await start({
      kind: "import",
      target: TARGET,
      source: "clerk",
      file: { path: usersFile(), sha256: sha256File(usersFile()) },
      flags: { requirePassword: true },
    });
    await run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
    await run.append({
      sourceId: "d",
      status: "skipped",
      reason: "no password (--require-password)",
      code: "no_password",
    });
    const record = await run.finish();

    await runs(record.id, { runsDir, json: true });

    const { run: shown, next } = JSON.parse(captured.out) as { run: RunRecord; next: string[] };
    expect(shown.status).toBe("partial");
    expect(next).toEqual([expect.stringContaining(`clerk migrate undo ${record.id}`)]);
  });

  // The continue reads the same file, so the checks skip them again.
  test("offers no continue when only skips for the file's own data are left", async () => {
    fs.writeFileSync(usersFile(), "[]");
    const run = await start({
      kind: "import",
      target: TARGET,
      source: "clerk",
      file: { path: usersFile(), sha256: sha256File(usersFile()) },
      flags: { allowPartial: true },
    });
    await run.append({ sourceId: "a", status: "created", clerkId: "user_a" });
    await run.append({
      sourceId: "b",
      status: "skipped",
      reason: "invalid: Invalid email",
      code: "in_file",
    });
    const record = await run.finish();

    await runs(record.id, { runsDir, json: true });

    const { next } = JSON.parse(captured.out) as { next: string[] };
    expect(next).toEqual([expect.stringContaining(`clerk migrate undo ${record.id}`)]);
  });

  // Each of these would start another run, or refuse, rather than continue it.
  describe("offers only the undo when importing the file again would not continue the run", () => {
    const onlyUndo = async (id: string) => {
      await runs(id, { runsDir, json: true });
      const { next } = JSON.parse(captured.out) as { next: string[] };
      expect(next).toEqual([expect.stringContaining(`clerk migrate undo ${id}`)]);
    };

    // In the stand-in rows, `runs` has no key, so it can't tell whether a
    // stand-in is `ins_1`: an import with that key could take the newer run.
    test.each([
      ["a newer run of the same file", "ins_1", "ins_1"],
      ["a newer run under a key's stand-in, when this one has a real ID", "ins_1", "key_abc"],
      ["a newer run under a real ID, when this one has a key's stand-in", "key_abc", "ins_1"],
    ])("%s", async (_name, instanceId, newerInstanceId) => {
      const record = await partialImport({ target: { ...TARGET, instanceId } });
      await newerImport(record, newerInstanceId);

      await onlyUndo(record.id);
    });

    test("a file changed since", async () => {
      const record = await partialImport();
      fs.writeFileSync(usersFile(), "[{}]");

      await onlyUndo(record.id);
    });

    test("an undo of it left unfinished", async () => {
      const record = await partialImport();
      await (await start({ kind: "undo", target: record.target, undoes: record.id })).release();

      await onlyUndo(record.id);
    });

    // Cut off before it marked the import undone: an import starts a new run.
    test("an undo of it that finished", async () => {
      const record = await partialImport();
      await (await start({ kind: "undo", target: record.target, undoes: record.id })).finish();

      await onlyUndo(record.id);
    });
  });

  // Dev first, then prod, from the same file: the dev run is still the one
  // an import into dev continues.
  test("a newer run on another instance keeps the continue", async () => {
    const record = await partialImport();
    await newerImport(record, "ins_2");

    await runs(record.id, { runsDir, json: true });

    const { next } = JSON.parse(captured.out) as { next: string[] };
    expect(next).toHaveLength(2);
    expect(next[0]).toContain("to retry the users it didn't finish");
  });

  // The record has the custom source's hash, not its path.
  test("a partial import from a source you wrote names the source file to pass", async () => {
    const record = await partialImport({ source: "acme", sourceHash: "abc123" });

    await runs(record.id, { runsDir, json: true });

    const { next } = JSON.parse(captured.out) as { next: string[] };
    expect(next[0]).toContain(`clerk migrate import ${quoteArg(usersFile())} --source SOURCE_FILE`);
    expect(next[0]).toContain("with SOURCE_FILE replaced by the path to the source you wrote");
  });

  test("an unknown ID is a usage error", async () => {
    await expect(runs("nope", { runsDir })).rejects.toThrow(/No run `nope`/);
  });

  test("an unknown ID lists the same runs folder", async () => {
    await expect(runs("nope", { runsDir })).rejects.toThrow(
      `clerk migrate runs --runs-dir ${quoteArg(runsDir)}`,
    );
  });
});

describe("telemetry", () => {
  test("showing one run records its source and instance", async () => {
    const record = await partialImport({ target: { ...TARGET, appId: "app_1" } });
    const { payload } = await captureTelemetryPayload("migrate runs", () =>
      runs(record.id, { runsDir }),
    );
    expect(payload).toMatchObject({
      migrate_source: "clerk",
      instance_id: "ins_1",
      app_id: "app_1",
    });
  });

  test("a run imported through a source you wrote records custom", async () => {
    const record = await partialImport({ sourceHash: "abc123" });
    const { payload } = await captureTelemetryPayload("migrate runs", () =>
      runs(record.id, { runsDir }),
    );
    expect(payload.migrate_source).toBe("custom");
  });
});
