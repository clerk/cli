/**
 * An export run's file checked again after the import's last read of it.
 *
 * A provider read that overwrites the export, as a concurrent export to a
 * shared `--output` path would between the user load and the provider read:
 * the platform filesystem rewrites the file once the import has read it
 * enough times to have loaded its users.
 */

import fs from "node:fs";
import path from "node:path";
import { expect, it } from "@effect/vitest";
import { Effect, Exit, type FileSystem } from "effect";
import { toFailure } from "../../lib/errors.ts";
import { liveSafeFiles } from "../../lib/safe-files.ts";
import { captureLog } from "../../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { sha256File, startRun } from "./lib/run-store.ts";
import { migrateImportProgram, type MigrateRunOptions } from "./run.ts";
import { drive, realFileSystem, tempDir } from "./test-helpers.ts";

/** Reads of an export run's file up to the provider read: two envelope reads, the users, the providers. */
const READS_BEFORE_PROVIDERS_FROM_RUN = 4;
/** Reads of a path import's file up to the provider read: the envelope, the users, the providers. */
const READS_BEFORE_PROVIDERS_FROM_PATH = 3;

const real = realFileSystem();

/**
 * An import in a temp dir on the real disk, whose filesystem rewrites the
 * file `overwriteAfter` names with no users after its `afterRead`th read.
 */
const setup = Effect.gen(function* () {
  yield* captureLog;
  const workDir = yield* tempDir("clerk-migrate-recheck-");
  const configDir = yield* tempDir("clerk-migrate-recheck-config-");
  const creates: string[] = [];
  /** Reads of each path so far. */
  const reads = new Map<string, number>();
  const state: { overwrite?: { file: string; afterRead: number } } = {};

  const rewriting: FileSystem.FileSystem = {
    ...real,
    readFileString: (file, encoding) =>
      Effect.tap(real.readFileString(file, encoding), (text) =>
        Effect.sync(() => {
          const count = (reads.get(file) ?? 0) + 1;
          reads.set(file, count);
          if (state.overwrite?.file !== file || count !== state.overwrite.afterRead) return;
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
      env: { CLERK_BACKEND_API_URL: "https://api.clerk.test", CLERK_CONFIG_DIR: configDir },
      fileSystem: rewriting,
      safeFiles: liveSafeFiles,
      respond,
      spawn: notARepo,
    });

  const run = (options: MigrateRunOptions) =>
    drive(migrateImportProgram({ ...options, cwd: workDir }), platform().layer, {
      mode: "agent",
    });

  const overwriteAfter = (file: string, afterRead: number) => {
    state.overwrite = { file, afterRead };
  };

  return { workDir, creates, platform, run, overwriteAfter };
});

const messageOf = <A, E>(exit: Exit.Exit<A, E>) => {
  expect(Exit.isFailure(exit)).toBe(true);
  return toFailure(failureOf(exit)).message;
};

it.effect("refuses an export overwritten between the user load and the provider read", () =>
  Effect.gen(function* () {
    const { workDir, creates, platform, run, overwriteAfter } = yield* setup;
    const started = yield* drive(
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
    overwriteAfter(file, READS_BEFORE_PROVIDERS_FROM_RUN);

    const exit = yield* run({ input: id, yes: true, secretKey: "sk_test_x" });
    expect(messageOf(exit)).toMatch(/has changed since it was exported/);
    expect(creates).toEqual([]);
  }),
);

// A path import reads the envelope and the users separately, so a file
// rewritten between them would mix two revisions.
it.effect("refuses a path import whose file is rewritten mid-import", () =>
  Effect.gen(function* () {
    const { workDir, creates, run, overwriteAfter } = yield* setup;
    const file = path.join(workDir, "supabase-users.json");
    fs.writeFileSync(
      file,
      JSON.stringify([{ id: "s2", email: "b@x.dev", email_confirmed_at: "2024-01-01" }]),
    );
    overwriteAfter(file, READS_BEFORE_PROVIDERS_FROM_PATH);

    const exit = yield* run({ input: file, source: "supabase", yes: true, secretKey: "sk_test_x" });
    expect(messageOf(exit)).toMatch(/changed while it was being imported/);
    expect(creates).toEqual([]);
  }),
);
