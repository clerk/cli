/**
 * An export run's file checked again after the import's last read of it.
 *
 * A provider read that overwrites the export, as a concurrent export to a
 * shared `--output` path would between the user load and the provider read:
 * the platform filesystem rewrites the file once the import has read it
 * enough times to have loaded its users.
 */

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Exit, type FileSystem } from "effect";
import { toFailure } from "../../lib/errors.ts";
import { liveSafeFiles } from "../../lib/safe-files.ts";
import { _setConfigDir } from "../../startup/config.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { sha256File, startRun } from "./lib/run-store.ts";
import { migrateImportProgram, type MigrateRunOptions } from "./run.ts";
import { driveEffect, inTmpdir, realFileSystem } from "./test-helpers.ts";

useCaptureLog();

let workDir: string;
let configDir: string;
const creates: string[] = [];

/** Reads of each path so far, and the read after which a path is rewritten. */
/** Reads of an export run's file up to the provider read: two envelope reads, the users, the providers. */
const READS_BEFORE_PROVIDERS_FROM_RUN = 4;
/** Reads of a path import's file up to the provider read: the envelope, the users, the providers. */
const READS_BEFORE_PROVIDERS_FROM_PATH = 3;

const reads = new Map<string, number>();
let overwrite: { file: string; afterRead: number } | undefined;

/** The real disk, rewriting `overwrite.file` with no users after its `afterRead`th read. */
const real = realFileSystem();
const rewriting: FileSystem.FileSystem = {
  ...real,
  readFileString: (file, encoding) =>
    Effect.tap(real.readFileString(file, encoding), (text) =>
      Effect.sync(() => {
        const count = (reads.get(file) ?? 0) + 1;
        reads.set(file, count);
        if (overwrite?.file !== file || count !== overwrite.afterRead) return;
        const parsed = JSON.parse(text) as unknown;
        const next = Array.isArray(parsed) ? [] : { ...(parsed as object), users: [] };
        fs.writeFileSync(file, JSON.stringify(next));
      }),
    ),
};

const respond = (request: RecordedRequest): Response => {
  const url = new URL(request.url);
  if (url.pathname === "/v1/instance") {
    return jsonResponse({ object: "instance", id: "ins_1", environment_type: "development" });
  }
  if (url.pathname === "/v1/users/count") return jsonResponse({ total_count: 0 });
  if (url.pathname === "/v1/users" && request.method === "POST") {
    creates.push(url.pathname);
    return jsonResponse({ id: "user_created" });
  }
  if (url.pathname === "/v1/users") return jsonResponse([]);
  return new Response("unavailable", { status: 503 });
};

const platform = () =>
  fakePlatform({
    env: { CLERK_BACKEND_API_URL: "https://api.clerk.test" },
    fileSystem: rewriting,
    safeFiles: liveSafeFiles,
    respond,
    spawn: notARepo,
  });

const run = async (options: MigrateRunOptions) =>
  inTmpdir(workDir, async () =>
    driveEffect(migrateImportProgram({ ...options, cwd: workDir }), platform().layer, {
      mode: "agent",
    }),
  );

const messageOf = <A, E>(exit: Exit.Exit<A, E>) => {
  expect(Exit.isFailure(exit)).toBe(true);
  return toFailure(failureOf(exit)).message;
};

beforeAll(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-recheck-")));
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-recheck-config-"));
  _setConfigDir(configDir);
});

beforeEach(() => {
  reads.clear();
  creates.length = 0;
  overwrite = undefined;
});

afterAll(() => {
  _setConfigDir(undefined);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(configDir, { recursive: true, force: true });
});

test("refuses an export overwritten between the user load and the provider read", async () => {
  const started = await driveEffect(
    Effect.gen(function* () {
      const exportRun = yield* startRun(path.join(workDir, ".clerk", "migrate"), {
        kind: "export",
        target: { platform: "supabase" },
        source: "supabase",
      });
      const file = path.join(exportRun.dir, "export.json");
      fs.writeFileSync(
        file,
        JSON.stringify({
          clerkMigrate: 1,
          source: "supabase",
          exportedAt: "2026-09-01T00:00:00.000Z",
          runId: exportRun.record().id,
          users: [{ id: "s1", email: "a@x.dev", email_confirmed_at: "2024-01-01" }],
        }),
      );
      yield* exportRun.update({ file: { path: file, sha256: yield* sha256File(file) } });
      yield* exportRun.finish();
      return { id: exportRun.record().id, file };
    }),
    platform().layer,
  );
  if (!Exit.isSuccess(started)) throw new Error("could not start the export run");
  const { id, file } = started.value;
  // The run-ID check, the envelope, the users, then the provider read.
  overwrite = { file, afterRead: READS_BEFORE_PROVIDERS_FROM_RUN };

  const exit = await run({ input: id, yes: true, secretKey: "sk_test_x" });
  expect(messageOf(exit)).toMatch(/has changed since it was exported/);
  expect(creates).toEqual([]);
});

// A path import reads the envelope and the users separately, so a file
// rewritten between them would mix two revisions.
test("refuses a path import whose file is rewritten mid-import", async () => {
  const file = path.join(workDir, "supabase-users.json");
  fs.writeFileSync(
    file,
    JSON.stringify([{ id: "s2", email: "b@x.dev", email_confirmed_at: "2024-01-01" }]),
  );
  overwrite = { file, afterRead: READS_BEFORE_PROVIDERS_FROM_PATH };

  const exit = await run({ input: file, source: "supabase", yes: true, secretKey: "sk_test_x" });
  expect(messageOf(exit)).toMatch(/changed while it was being imported/);
  expect(creates).toEqual([]);
});
