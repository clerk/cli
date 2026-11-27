import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Exit } from "effect";
import { toFailure } from "../../../lib/errors.ts";
import { quoteArg } from "../../../lib/json-body.ts";
import type { MainServices } from "../../../lib/runtime.ts";
import {
  failureOf,
  fakePlatform,
  notARepo,
  type FakePlatformOptions,
} from "../../../test/lib/platform.ts";
import { captureTelemetryPayload, useCaptureLog } from "../../../test/lib/stubs.ts";
import { readEnvelope as envelopeOf } from "../lib/export-file.ts";
import type { RunRecord, UserLine } from "../lib/run-store.ts";
import { driveEffect, realFileSystem } from "../test-helpers.ts";
import { finishExport, formatImportCommand, startExportRun } from "./shared.ts";

const captured = useCaptureLog();

let runsDir: string;

beforeEach(() => {
  runsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-export-shared-")));
});

afterEach(() => {
  fs.rmSync(runsDir, { recursive: true, force: true });
});

/** Runs `program` on the real disk, with paths resolved in the temp dir. */
async function onDisk<A, E>(
  program: Effect.Effect<A, E, MainServices>,
  options: FakePlatformOptions = {},
) {
  return driveEffect(
    program,
    fakePlatform({ fileSystem: realFileSystem(), spawn: notARepo, ...options }).layer,
    { mode: "agent" },
  );
}

/** `program`'s value, failing the test when it failed. */
async function succeeds<A, E>(program: Effect.Effect<A, E, MainServices>): Promise<A> {
  const exit = await onDisk(program);
  if (Exit.isFailure(exit)) throw new Error(toFailure(failureOf(exit)).message);
  return exit.value;
}

const readEnvelope = (file: string) => envelopeOf(file, fs.readFileSync(file, "utf-8"));

const readRun = (dir: string, id: string): RunRecord | undefined => {
  const file = path.join(dir, id, "run.json");
  return fs.existsSync(file)
    ? (JSON.parse(fs.readFileSync(file, "utf-8")) as RunRecord)
    : undefined;
};

const latestUserLines = (dir: string, id: string) => {
  const latest = new Map<string, UserLine>();
  for (const line of fs.readFileSync(path.join(dir, id, "users.ndjson"), "utf-8").split("\n")) {
    if (!line) continue;
    const parsed = JSON.parse(line) as UserLine;
    latest.set(parsed.sourceId, parsed);
  }
  return latest;
};

const users = [{ id: "u1", email: "a@x.dev" }];
const coverage = [{ label: "have an email address", count: 1 }];

describe("finishExport", () => {
  test("writes the envelope into the run folder by default", async () => {
    const { record, outputPath } = await succeeds(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "supabase" });
        yield* run.append({ sourceId: "u1", status: "exported" });
        return yield* finishExport({ run, options: {}, users, coverage });
      }),
    );

    expect(outputPath).toBe(path.join(runsDir, record.id, "export.json"));
    expect(readEnvelope(outputPath)).toMatchObject({
      clerkMigrate: 1,
      source: "supabase",
      runId: record.id,
      users,
    });
    expect(readRun(runsDir, record.id)).toMatchObject({
      kind: "export",
      status: "complete",
      file: { path: outputPath },
    });
    expect(latestUserLines(runsDir, record.id).get("u1")?.status).toBe("exported");
  });

  // Exit code and --json are gone by the time someone imports the run.
  test("records a truncated export, and finishes it partial", async () => {
    const { record } = await succeeds(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "auth0" });
        yield* run.append({ sourceId: "u1", status: "exported" });
        return yield* finishExport({ run, options: {}, users, coverage, truncated: true });
      }),
    );

    expect(readRun(runsDir, record.id)).toMatchObject({ status: "partial", truncated: true });
  });

  // Padding and color codes belong to the terminal, not to --json.
  test("carries a section's items into --json as plain values", async () => {
    const sections = [{ title: "OAuth providers", items: [{ label: "GoogleOAuth", count: 2 }] }];
    await succeeds(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "workos" });
        return yield* finishExport({ run, options: { json: true }, users, coverage, sections });
      }),
    );

    expect(JSON.parse(captured.out).sections).toEqual(sections);
    expect(captured.out).not.toContain("\x1b");
  });

  // The file holds password hashes and PII, so no other local account reads it.
  test("writes the file owner-only, in an owner-only run folder", async () => {
    const { outputPath } = await succeeds(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "supabase" });
        return yield* finishExport({ run, options: {}, users, coverage });
      }),
    );

    expect(fs.statSync(outputPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(outputPath)).mode & 0o777).toBe(0o700);
  });

  test("tightens an existing --output file to owner-only", async () => {
    const output = path.join(runsDir, "existing.json");
    fs.writeFileSync(output, "", { mode: 0o644 });

    const { outputPath } = await succeeds(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "supabase" });
        return yield* finishExport({ run, options: { output }, users, coverage });
      }),
    );

    expect(fs.statSync(outputPath).mode & 0o777).toBe(0o600);
  });

  // Written to a new file and renamed into place: a failed write leaves an
  // existing export as it was, and no half-written file behind.
  test("a failed write keeps an existing --output whole", async () => {
    const output = path.join(runsDir, "existing-before.json");
    fs.writeFileSync(output, "old", { mode: 0o600 });
    // The temporary file cannot be created, the way a full disk would refuse it.
    fs.mkdirSync(`${output}.${process.pid}.tmp`);

    const exit = await onDisk(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "supabase" });
        return yield* finishExport({ run, options: { output }, users, coverage });
      }),
    );

    expect(toFailure(failureOf(exit)).message).toContain(`Could not write the export to ${output}`);
    expect(fs.readFileSync(output, "utf-8")).toBe("old");
    expect(
      fs
        .readdirSync(runsDir)
        .filter((name) => name.endsWith(".tmp") && fs.statSync(path.join(runsDir, name)).isFile()),
    ).toEqual([]);
  });

  // The run is left behind with every user's line but no file.
  test("a write that fails says where, and leaves no run behind", async () => {
    const output = path.join(runsDir, "a-directory.json");
    fs.mkdirSync(output);
    let runDir = "";
    let runId = "";

    const exit = await onDisk(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "supabase" });
        runDir = run.dir;
        runId = run.record().id;
        return yield* finishExport({ run, options: { output }, users, coverage });
      }),
    );

    expect(toFailure(failureOf(exit)).message).toMatch(
      new RegExp(`Could not write the export to ${output}: .*\\n.*with another --output`),
    );
    expect(fs.existsSync(runDir)).toBe(false);
    expect(readRun(runsDir, runId)).toBeUndefined();
  });

  // Import looks the run ID up in the runs folder it is given.
  test("the printed commands keep --runs-dir", async () => {
    const { record } = await succeeds(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "supabase" });
        return yield* finishExport({ run, options: { runsDir }, users, coverage });
      }),
    );

    expect(captured.err).toContain(
      `clerk migrate import ${record.id} --runs-dir ${quoteArg(runsDir)}`,
    );
    expect(captured.err).toContain(
      `clerk migrate runs ${record.id} --runs-dir ${quoteArg(runsDir)}`,
    );
  });

  test("--json's next keeps --runs-dir, and counts the users skipped", async () => {
    const { record } = await succeeds(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "supabase" });
        yield* run.append({ sourceId: "bad", status: "skipped", error: "no id" });
        return yield* finishExport({ run, options: { runsDir, json: true }, users, coverage });
      }),
    );

    expect(JSON.parse(captured.out)).toMatchObject({
      next: `clerk migrate import ${record.id} --runs-dir ${quoteArg(runsDir)}`,
      skipped: 1,
    });
  });

  test("--output writes somewhere else, and the run still records where", async () => {
    const { record, outputPath } = await succeeds(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "auth0" });
        return yield* finishExport({
          run,
          options: { output: "mine/users.json", cwd: runsDir },
          users,
          coverage,
        });
      }),
    );

    expect(outputPath).toBe(path.join(runsDir, "mine", "users.json"));
    expect(readRun(runsDir, record.id)?.file?.path).toBe(outputPath);
  });

  test("carries Firebase's hash parameters to the import", async () => {
    const firebase = {
      base64_signer_key: "k",
      base64_salt_separator: "s",
      rounds: 8,
      mem_cost: 14,
    };
    const { outputPath } = await succeeds(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "firebase" });
        return yield* finishExport({ run, options: {}, users, coverage, firebase });
      }),
    );

    expect(readEnvelope(outputPath)?.firebase).toEqual(firebase);
  });

  /** An Auth0 export, truncated or not. */
  const auth0Export = (truncated: boolean) =>
    Effect.gen(function* () {
      const run = yield* startExportRun({ runsDir }, { platform: "auth0" });
      return yield* finishExport({ run, options: {}, users, coverage, truncated });
    });

  // `truncated: true` alone is easy for an agent to miss.
  test("a truncated export exits 1, with its file still written", async () => {
    const result = await succeeds(auth0Export(true));

    expect(result.exitCode).toBe(1);
    expect(fs.existsSync(result.outputPath)).toBe(true);
  });

  /** Runs an export in a telemetry context, settling the exit code its adapter would. */
  const exportUnderTelemetry = async (truncated: boolean) =>
    captureTelemetryPayload("migrate export auth0", async () => {
      const result = await succeeds(auth0Export(truncated));
      if (result.exitCode) process.exitCode = result.exitCode;
    });

  test("a finished export ends at done", async () => {
    const { payload } = await exportUnderTelemetry(false);
    expect(payload).toMatchObject({ outcome: "success", stage: "done" });
  });

  test("a truncated export is coded", async () => {
    const { payload } = await exportUnderTelemetry(true);
    expect(payload).toMatchObject({
      outcome: "error",
      stage: "done",
      error_code: "migrate_export_truncated",
    });
  });

  test("starting the export run records migrate_export_write", async () => {
    const { payload } = await captureTelemetryPayload("migrate export auth0", async () => {
      await succeeds(startExportRun({ runsDir }, { platform: "auth0" }));
    });
    expect(payload.stage).toBe("migrate_export_write");
  });

  test("prints the import command by run ID", async () => {
    const { record } = await succeeds(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "clerk" });
        return yield* finishExport({ run, options: {}, users, coverage });
      }),
    );

    expect(captured.err).toContain(`clerk migrate import ${record.id}`);
  });

  test("--json returns the result on stdout instead", async () => {
    const { record, outputPath } = await succeeds(
      Effect.gen(function* () {
        const run = yield* startExportRun({ runsDir }, { platform: "clerk" });
        return yield* finishExport({ run, options: { json: true }, users, coverage });
      }),
    );

    expect(JSON.parse(captured.out)).toMatchObject({
      run: { id: record.id, kind: "export" },
      output: outputPath,
      users: 1,
      next: `clerk migrate import ${record.id}`,
    });
    expect(captured.err).not.toContain("Field coverage");
  });
});

describe("formatImportCommand", () => {
  const render = () => Bun.stripANSI(formatImportCommand("20260929-141502-a1b2").join("\n"));

  test("names the export run, which carries its own source", () => {
    expect(render()).toContain("clerk migrate import 20260929-141502-a1b2");
  });

  // The instance comes from the resolved key, so there is no flag whose
  // absence means development — the note says what actually decides.
  test("says how to reach production", () => {
    expect(render()).toContain("--instance prod");
  });
});
