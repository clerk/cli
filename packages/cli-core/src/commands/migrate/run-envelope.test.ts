import { describe, expect, it } from "@effect/vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Effect, Exit } from "effect";
import { EXIT_CODE } from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import type { Failure } from "../../startup/failure.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type FakePlatformOptions,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { captureLog } from "../../test/lib/effect.ts";
import { importLockFile, newRunId, type RunRecord, type UserLine } from "./lib/run-store.ts";
import { keyInstanceId } from "./lib/target.ts";
import { cleanupLines, migrateImportProgram, type MigrateRunOptions } from "./run.ts";
import {
  type DriveOptions,
  drive,
  realFileSystem,
  customSources,
  tempDir,
} from "./test-helpers.ts";

/** A real-shaped bcrypt digest: the checks reject anything that is not. */
const BCRYPT = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

const CWD = "/project";
const CONFIG_DIR = "/fake-clerk";
const BAPI_URL = "https://api.clerk.test";
const EXPORT_PATH = `${CWD}/export.json`;

/** Where runs land for the project at `CWD`. */
const RUNS_DIR = `${CWD}/.clerk/migrate`;

type Stub = {
  /** What `/v1/environment` reports; `null` makes the settings unreadable. */
  settings?: {
    attributes?: object;
    social?: object;
    sign_up?: object;
    enterprise_sso?: object;
  } | null;
  /** Users already in the instance, as `GET /v1/users` returns them. */
  existing?: {
    id: string;
    external_id?: string;
    username?: string;
    email_addresses?: { email_address: string }[];
  }[];
  /** `GET /v1/users/count`. */
  count?: number;
  /** Source IDs whose `POST /v1/users` fails with a 422. */
  failing?: Set<string>;
  /** Answers a `POST /v1/users` before the fake Clerk does, when it returns one. */
  create?: (body: Record<string, unknown>) => Response | undefined;
};

/** A fake Clerk: the instance, its settings, its users, and the writes. */
const fakeClerk =
  (stub: Stub) =>
  (request: RecordedRequest): Response => {
    const url = new URL(request.url);
    const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : null;

    if (url.pathname === "/v1/instance") {
      return jsonResponse({ object: "instance", id: "ins_1", environment_type: "development" });
    }
    if (url.pathname === "/v1/domains") {
      if (!stub.settings) return new Response("nope", { status: 500 });
      return jsonResponse({
        data: [{ is_satellite: false, frontend_api_url: "https://fapi.example.com" }],
      });
    }
    if (url.pathname.includes("/v1/dev_browser")) return jsonResponse({ token: "jwt" });
    if (url.pathname.includes("/v1/environment")) {
      return jsonResponse({ user_settings: stub.settings });
    }
    if (url.pathname === "/v1/users/count") {
      return jsonResponse({ object: "total_count", total_count: stub.count ?? 0 });
    }
    if (request.method === "GET" && url.pathname === "/v1/users") {
      // BAPI strips the `+` the lookup puts on each external_id.
      const wanted = new Set(
        [...url.searchParams.values()].map((value) => value.replace(/^\+(?!\d)/, "")),
      );
      return jsonResponse(
        (stub.existing ?? []).filter(
          (user) =>
            wanted.has(user.external_id ?? "") ||
            wanted.has(user.username ?? "") ||
            (user.email_addresses ?? []).some((email) => wanted.has(email.email_address)),
        ),
      );
    }
    if (request.method === "POST" && url.pathname === "/v1/users") {
      const answered = stub.create?.(body ?? {});
      if (answered) return answered;
      const externalId = body?.external_id as string;
      if (stub.failing?.has(externalId)) {
        return jsonResponse(
          { errors: [{ code: "form_identifier_exists", message: "That email address is taken." }] },
          422,
        );
      }
      return jsonResponse({ id: `user_${externalId}` });
    }
    return jsonResponse({ id: "ok" });
  };

const export2 = [
  {
    id: "u1",
    primary_email_address: "a@x.dev",
    password_digest: BCRYPT,
    password_hasher: "bcrypt",
  },
  { id: "u2", primary_email_address: "b@x.dev" },
];

interface SetupOptions {
  readonly stub?: Stub;
  /** The export's contents; `export2` unless given. */
  readonly exported?: unknown;
  readonly env?: Record<string, string>;
  readonly files?: Record<string, string>;
}

/**
 * The fake platform an import runs on: a fake Clerk, the export at
 * `EXPORT_PATH`, and an in-memory disk outside any git checkout.
 */
function setup({ stub = {}, exported = export2, env = {}, files = {} }: SetupOptions = {}) {
  const platform = fakePlatform({
    env: { CLERK_BACKEND_API_URL: BAPI_URL, CLERK_CONFIG_DIR: CONFIG_DIR, ...env },
    files: {
      [EXPORT_PATH]: typeof exported === "string" ? exported : JSON.stringify(exported),
      ...files,
    },
    respond: fakeClerk(stub),
    spawn: notARepo,
  } satisfies FakePlatformOptions);

  const run = (options: MigrateRunOptions, driving: DriveOptions = {}) =>
    drive(migrateImportProgram({ ...options, cwd: CWD }), platform.layer, {
      mode: "agent",
      ...driving,
    });

  /** The source IDs each `POST /v1/users` carried, in order. */
  const created = () =>
    platform.requests
      .filter((r) => r.method === "POST" && new URL(r.url).pathname === "/v1/users")
      .map((r) => (JSON.parse(r.body) as { external_id: string }).external_id);

  /** The runs in `dir`, newest first. */
  const runsIn = (dir = RUNS_DIR): RunRecord[] =>
    Object.entries(platform.files)
      .filter(([file]) => file.startsWith(`${dir}/`) && file.endsWith("/run.json"))
      .map(([, contents]) => JSON.parse(contents) as RunRecord)
      .sort((a, b) => b.id.localeCompare(a.id));

  /** Each source ID's latest line in a run. */
  const latestLines = (id: string, dir = RUNS_DIR) => {
    const latest = new Map<string, UserLine>();
    for (const line of (platform.files[`${dir}/${id}/users.ndjson`] ?? "").split("\n")) {
      if (!line) continue;
      const parsed = JSON.parse(line) as UserLine;
      latest.set(parsed.sourceId, parsed);
    }
    return latest;
  };

  return { platform, run, created, runsIn, latestLines };
}

const baseOptions: MigrateRunOptions = {
  source: "clerk",
  input: "export.json",
  yes: true,
  secretKey: "sk_test_x",
};

/** A reported failure, with the fields any kind may carry readable without narrowing. */
type ReportedFailure = Failure & {
  code?: string | null;
  exitCode?: number;
  examples?: ReadonlyArray<{ command: string; description: string }>;
};

/** What a failed run reports to the global handler. */
const errorOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit)) as ReportedFailure;

type Setup = ReturnType<typeof setup>;

const sha256 = (contents: string) => createHash("sha256").update(contents).digest("hex");

/** Writes a run record into the fake disk. */
const writeRecord = (platform: Setup["platform"], record: RunRecord) => {
  platform.files[`${RUNS_DIR}/${record.id}/run.json`] = JSON.stringify(record);
};

const readRecord = (platform: Setup["platform"], id: string) => {
  const contents = platform.files[`${RUNS_DIR}/${id}/run.json`];
  return contents ? (JSON.parse(contents) as RunRecord) : undefined;
};

const patchRecord = (platform: Setup["platform"], id: string, patch: Partial<RunRecord>) =>
  writeRecord(platform, { ...readRecord(platform, id)!, ...patch });

let exportSeq = 0;

/** An export run whose envelope holds `users`, as `clerk migrate export` writes it. */
function exportRun(
  platform: Setup["platform"],
  source: string,
  rows: unknown[],
  extra: Record<string, unknown> = {},
) {
  const id = newRunId(new Date(Date.UTC(2026, 8, 1, 0, 0, exportSeq++)));
  const file = `${RUNS_DIR}/${id}/export.json`;
  const contents = JSON.stringify({
    clerkMigrate: 1,
    source,
    exportedAt: "2026-09-01T00:00:00.000Z",
    runId: id,
    users: rows,
    ...extra,
  });
  platform.files[file] = contents;
  const record = {
    id,
    kind: "export",
    status: "complete",
    startedAt: "2026-09-01T00:00:00.000Z",
    finishedAt: "2026-09-01T00:00:01.000Z",
    target: { platform: source },
    source,
    file: { path: file, sha256: sha256(contents) },
    counts: { total: rows.length },
  } as unknown as RunRecord;
  writeRecord(platform, record);
  return { record, file };
}

/** Moves a file within the fake disk. */
const moveFile = (platform: Setup["platform"], from: string, to: string) => {
  platform.files[to] = platform.files[from]!;
  delete platform.files[from];
};

const { source: _source, input: _input, ...noSource } = baseOptions;

/** The `POST /v1/users` writes, and the lookups, that reached the fake Clerk. */
const usersRequests = (platform: Setup["platform"]) =>
  platform.requests.filter((r) => new URL(r.url).pathname === "/v1/users");

const importsIn = (runsIn: Setup["runsIn"]) => runsIn().filter((r) => r.kind === "import");

/**
 * An import on the real disk in a temp dir: a source you wrote is `import()`ed,
 * so it has to be a real file.
 */
const onDisk = Effect.gen(function* () {
  const realFs = realFileSystem();
  const workDir = yield* tempDir("clerk-migrate-envelope-");
  const configDir = yield* tempDir("clerk-migrate-envelope-config-");
  yield* customSources;
  const runsDir = path.join(workDir, ".clerk", "migrate");
  let stub: Stub = {};
  const requests: RecordedRequest[] = [];

  const run = (options: MigrateRunOptions) =>
    Effect.gen(function* () {
      const platform = fakePlatform({
        env: { CLERK_BACKEND_API_URL: BAPI_URL, CLERK_CONFIG_DIR: configDir },
        fileSystem: realFs,
        respond: fakeClerk(stub),
        spawn: notARepo,
      });
      const exit = yield* drive(
        migrateImportProgram({ ...options, cwd: workDir }),
        platform.layer,
        { mode: "agent" },
      );
      requests.push(...platform.requests);
      return exit;
    });

  const stubClerk = (next: Stub = {}) => {
    stub = next;
  };

  const listRuns = (): RunRecord[] =>
    fs.existsSync(runsDir)
      ? fs
          .readdirSync(runsDir)
          .filter((id) => fs.existsSync(path.join(runsDir, id, "run.json")))
          .map(
            (id) =>
              JSON.parse(fs.readFileSync(path.join(runsDir, id, "run.json"), "utf8")) as RunRecord,
          )
          .sort((a, b) => b.id.localeCompare(a.id))
      : [];

  /** The bodies each `POST /v1/users` carried, in order. */
  const createdBodies = () =>
    requests
      .filter((r) => r.method === "POST" && new URL(r.url).pathname === "/v1/users")
      .map((r) => JSON.parse(r.body) as Record<string, unknown>);

  /** An export run whose envelope holds `users`, as `clerk migrate export` writes it. */
  const exportRun = (source: string, rows: unknown[], extra: Record<string, unknown> = {}) => {
    const id = newRunId(new Date(Date.UTC(2026, 8, 1, 0, 0, exportSeq++)));
    const file = path.join(runsDir, id, "export.json");
    const contents = JSON.stringify({
      clerkMigrate: 1,
      source,
      exportedAt: "2026-09-01T00:00:00.000Z",
      runId: id,
      users: rows,
      ...extra,
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    const record = {
      id,
      kind: "export",
      status: "complete",
      startedAt: "2026-09-01T00:00:00.000Z",
      finishedAt: "2026-09-01T00:00:01.000Z",
      target: { platform: source },
      source,
      file: { path: file, sha256: sha256(contents) },
      counts: { total: rows.length },
    } as unknown as RunRecord;
    fs.writeFileSync(path.join(runsDir, id, "run.json"), JSON.stringify(record));
    return { record, file, contents };
  };

  /** Writes a source you wrote into the temp dir, at a fresh path. */
  const writeSource = (name: string, contents: string) => {
    const file = `./${name}-${Date.now()}-${Math.random().toString(36).slice(2)}.ts`;
    fs.writeFileSync(path.join(workDir, file), contents);
    return file;
  };

  /** A source of your own, for an Auth0 export, that also brings `nickname` across. */
  const ownAuth0Source = () =>
    writeSource(
      "own-auth0",
      `export default {
        key: "myauth0",
        label: "My Auth0",
        transformer: { user_id: "userId", email: "email", nickname: "firstName" },
        carries: {
          passwords: { level: "no", note: "None." },
          mfa: { level: "no", note: "None." },
          metadata: { level: "no", note: "None." },
        },
      };`,
    );

  return {
    workDir,
    run,
    stubClerk,
    listRuns,
    createdBodies,
    exportRun,
    writeSource,
    ownAuth0Source,
  };
});

describe("run", () => {
  // A complete import leaves the export's user data behind; say how to remove it.
  it.effect("names the folders a complete import no longer needs", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, runsIn } = setup();
      yield* run(baseOptions);
      const [record] = runsIn();
      expect(captured.err).toContain(`rm -rf ${RUNS_DIR}/${record!.id}`);
    }),
  );

  // Pasted unquoted, `rm -rf …/app copy/…` deletes `…/app`.
  it.effect("quotes the cleanup paths", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const spaced = `${CWD}/app copy`;
      const { run, runsIn } = setup();
      yield* run({ ...baseOptions, runsDir: spaced });

      const [record] = runsIn(spaced);
      expect(captured.err).toContain(`rm -rf '${spaced}/${record!.id}'`);
    }),
  );

  describe("export envelopes", () => {
    it.effect("refuses a file whose source this CLI does not know, before any request", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform } = setup();
        const { record } = exportRun(platform, "okta", export2);

        const exit = yield* run({ ...noSource, input: record.id });

        expect(errorOf(exit).message).toMatch(
          /exported from "okta", which this version of the CLI does not know\. Valid sources: /,
        );
        expect(platform.requests).toHaveLength(0);
      }),
    );

    it.effect("an export run that never wrote its file says so", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform } = setup();
        const { record, file } = exportRun(platform, "clerk", export2);
        delete platform.files[file];
        const { file: _file, finishedAt: _finished, ...unfinished } = record;
        writeRecord(platform, { ...unfinished, status: "running" } as RunRecord);

        const exit = yield* run({ ...noSource, input: record.id });

        expect(errorOf(exit).message).toMatch(
          /never wrote its file: it was interrupted, or the write failed/,
        );
      }),
    );

    // The run ID stands for the file that run wrote: a later export or an edit
    // at the same path must not import under the old run's name.
    it.effect("refuses an export file that changed since its run wrote it", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform } = setup();
        const { record, file } = exportRun(platform, "clerk", export2);
        const envelope = JSON.parse(platform.files[file]!);
        platform.files[file] = JSON.stringify({ ...envelope, users: [envelope.users[0]] });

        const exit = yield* run({ ...noSource, input: record.id });

        expect(errorOf(exit).message).toMatch(/has changed since it was exported/);
        expect(usersRequests(platform)).toHaveLength(0);
      }),
    );

    // A shared --output path can be overwritten after the run-ID check, while
    // the import is still naming its target.
    it.effect("refuses an export file overwritten after the run ID was checked", () =>
      Effect.gen(function* () {
        yield* captureLog;
        let overwritten = false;
        const { platform } = setup();
        const served = fakeClerk({});
        const { record, file } = exportRun(platform, "clerk", export2);
        const overwriting = fakePlatform({
          env: { CLERK_BACKEND_API_URL: BAPI_URL },
          files: platform.files,
          respond: (request) => {
            if (!overwritten && new URL(request.url).pathname === "/v1/instance") {
              overwritten = true;
              const envelope = JSON.parse(overwriting.files[file]!);
              overwriting.files[file] = JSON.stringify({ ...envelope, users: [envelope.users[0]] });
            }
            return served(request);
          },
          spawn: notARepo,
        });

        const exit = yield* drive(
          migrateImportProgram({ ...noSource, input: record.id, cwd: CWD }),
          overwriting.layer,
          { mode: "agent" },
        );

        expect(errorOf(exit).message).toMatch(/has changed since it was exported/);
        expect(overwritten).toBe(true);
        expect(usersRequests(overwriting)).toHaveLength(0);
      }),
    );

    it.effect("refuses an export file another run's export overwrote", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform } = setup();
        const { record, file } = exportRun(platform, "clerk", export2);
        const envelope = JSON.parse(platform.files[file]!);
        platform.files[file] = JSON.stringify({ ...envelope, runId: "20260101-000000-abcd" });
        patchRecord(platform, record.id, {
          file: { path: file, sha256: sha256(platform.files[file]!) },
        });

        const exit = yield* run({ ...noSource, input: record.id });

        expect(errorOf(exit).message).toMatch(/has changed since it was exported/);
      }),
    );

    it.effect("refuses an export run whose file is gone", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform } = setup();
        const { record, file } = exportRun(platform, "clerk", export2);
        delete platform.files[file];

        const exit = yield* run({ ...noSource, input: record.id });

        expect(errorOf(exit).message).toMatch(/is gone/);
      }),
    );

    it.effect("warns that a truncated export run is not every user", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, platform, created } = setup();
        const { record } = exportRun(platform, "clerk", export2);
        patchRecord(platform, record.id, { truncated: true });

        yield* run({ ...noSource, input: record.id });

        expect(captured.err).toContain(`Export run ${record.id} did not get every user`);
        expect(created()).toHaveLength(2);
      }),
    );

    // An agent reads stdout: the warning has to be in the JSON, not only stderr.
    it.effect("carries a truncated export run's warning in --json", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, platform } = setup();
        const { record } = exportRun(platform, "clerk", export2);
        patchRecord(platform, record.id, { truncated: true });

        yield* run({ ...noSource, input: record.id, dryRun: true, json: true });

        expect(JSON.parse(captured.out).checks.warnings).toContainEqual(
          expect.stringContaining(`Export run ${record.id} did not get every user`),
        );
      }),
    );

    it.effect("names an --output export file outside the run folder for deletion too", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, platform } = setup();
        const { record, file } = exportRun(platform, "clerk", export2);
        const outside = `${CWD}/users-${record.id}.json`;
        moveFile(platform, file, outside);
        patchRecord(platform, record.id, {
          file: { path: outside, sha256: sha256(platform.files[outside]!) },
        });

        yield* run({ ...noSource, input: record.id });

        expect(captured.err).toContain(`rm ${outside}`);
      }),
    );

    // Started from a copy, continued by the export's ID: the run kept the
    // copy's path, but the export's own file outside its folder must go too.
    it.effect("names the export's own file, and the copy the import read, when they differ", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const failing = new Set(["u2"]);
        const { run, platform } = setup({ stub: { failing } });
        const { record, file } = exportRun(platform, "clerk", export2);
        const exported = `${CWD}/users-${record.id}.json`;
        moveFile(platform, file, exported);
        patchRecord(platform, record.id, {
          file: { path: exported, sha256: sha256(platform.files[exported]!) },
        });
        const copy = `${CWD}/copy.json`;
        platform.files[copy] = platform.files[exported]!;
        yield* run({ ...noSource, input: copy });

        failing.clear();
        captured.clear();
        yield* run({ ...noSource, input: record.id });

        expect(captured.err).toContain(`rm -rf ${RUNS_DIR}/${record.id}`);
        expect(captured.err).toContain(`rm ${exported}`);
        expect(captured.err).toContain("The file this import read holds the same data:");
        expect(captured.err).toContain(`rm ${copy}`);
      }),
    );

    it.effect("names one file once when the import read the export's own", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, platform } = setup();
        const { record, file } = exportRun(platform, "clerk", export2);
        const exported = `${CWD}/users-${record.id}.json`;
        moveFile(platform, file, exported);
        patchRecord(platform, record.id, {
          file: { path: exported, sha256: sha256(platform.files[exported]!) },
        });

        yield* run({ ...noSource, input: record.id });

        expect(captured.err.split(`rm ${exported}`)).toHaveLength(2);
        expect(captured.err).not.toContain("The file this import read");
      }),
    );

    it.effect("names no file inside the export's folder, which the folder's rm covers", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, platform } = setup();
        const { record } = exportRun(platform, "clerk", export2);

        yield* run({ ...noSource, input: record.id });

        expect(captured.err).not.toMatch(/\n\s*rm (?!-rf)/);
      }),
    );

    // The copy is still named, but not as the export.
    it.effect("names the copy on its own when the export's record is gone", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const failing = new Set(["u2"]);
        const { run, platform, runsIn } = setup({ stub: { failing } });
        const { record, file } = exportRun(platform, "clerk", export2);
        const copy = `${CWD}/copy.json`;
        platform.files[copy] = platform.files[file]!;
        yield* run({ ...noSource, input: copy });
        failing.clear();
        yield* run({ ...noSource, input: record.id });
        delete platform.files[`${RUNS_DIR}/${record.id}/run.json`];
        const imported = importsIn(runsIn)[0];
        captured.clear();

        // The cleanup reads the export's record as it prints, so print it again.
        expect(imported?.fromExport).toBe(record.id);
        const exit = yield* drive(cleanupLines(RUNS_DIR, imported!), platform.layer, {
          mode: "agent",
        });
        if (!Exit.isSuccess(exit)) throw new Error("cleanupLines failed");
        const lines = exit.value.join("\n");
        expect(lines).toContain("The file this import read holds the same data:");
        expect(lines).toContain(`rm ${copy}`);
      }),
    );

    it.effect("imports by export run ID, with the source the envelope names", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, platform, created, runsIn } = setup();
        const { record } = exportRun(platform, "clerk", export2);

        yield* run({ ...noSource, input: record.id });

        expect(created()).toHaveLength(2);
        expect(importsIn(runsIn)[0]).toMatchObject({ source: "clerk", fromExport: record.id });
        // The export holds password hashes and PII, so the cleanup names it too.
        expect(captured.err).toContain(`The export in run ${record.id} holds your users' data`);
      }),
    );

    // Started by path, continued by run ID: the run still names its export.
    it.effect("a continue by export run ID links the run to the export", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const failing = new Set(["u2"]);
        const { run, platform, runsIn } = setup({ stub: { failing } });
        const { record, file } = exportRun(platform, "clerk", export2);
        yield* run({ ...noSource, input: file });
        expect(importsIn(runsIn)[0]?.fromExport).toBeUndefined();

        failing.clear();
        yield* run({ ...noSource, input: record.id });

        const imported = importsIn(runsIn);
        expect(imported).toHaveLength(1);
        expect(imported[0]).toMatchObject({ fromExport: record.id });
        expect(captured.err).toContain(`The export in run ${record.id} holds your users' data`);
      }),
    );

    // Stopped after its last create, the run has nothing left, but the
    // continue by export run ID still links it and names the export.
    it.effect("a continue by export run ID with nothing left links the run to the export", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, platform, runsIn } = setup();
        const { record, file } = exportRun(platform, "clerk", export2);
        yield* run({ ...noSource, input: file });
        const imported = importsIn(runsIn)[0]!;
        // A crash after the last create writes no finish time.
        const { finishedAt: _finished, ...crashed } = readRecord(platform, imported.id)!;
        writeRecord(platform, { ...crashed, status: "running" });
        captured.clear();

        yield* run({ ...noSource, input: record.id });

        expect(captured.err).toContain("No users left to import.");
        expect(readRecord(platform, imported.id)).toMatchObject({
          status: "complete",
          fromExport: record.id,
        });
        expect(captured.err).toContain(`The export in run ${record.id} holds your users' data`);
      }),
    );

    // Finished by path, the run is complete: re-run by export run ID, it is
    // already imported, but still links the export and names it for cleanup.
    it.effect("a complete run re-run by export run ID links the run to the export", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, platform, runsIn } = setup();
        const { record, file } = exportRun(platform, "clerk", export2);
        yield* run({ ...noSource, input: file });
        const imported = importsIn(runsIn)[0]!;
        expect(imported).toMatchObject({ status: "complete" });
        expect(imported.fromExport).toBeUndefined();
        captured.clear();

        yield* run({ ...noSource, input: record.id });

        expect(captured.err).toContain(`Already imported in run ${imported.id}`);
        expect(readRecord(platform, imported.id)?.fromExport).toBe(record.id);
        expect(captured.err).toContain(`The export in run ${record.id} holds your users' data`);
      }),
    );

    it.effect("imports an envelope file with no source named", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform, created } = setup();
        const { file } = exportRun(platform, "clerk", export2);

        yield* run({ ...noSource, input: file });

        expect(created()).toHaveLength(2);
      }),
    );

    it.effect("refuses a source that contradicts the envelope", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform } = setup();
        const { record } = exportRun(platform, "clerk", export2);

        const exit = yield* run({ ...noSource, source: "auth0", input: record.id });

        expect(errorOf(exit).message).toMatch(/exported from clerk, but --source names auth0/);
        expect(usersRequests(platform)).toHaveLength(0);
      }),
    );

    /** Records which instance an export run read, as `export clerk` does. */
    const exportedFrom = (platform: Setup["platform"], id: string, instanceId: string) => {
      const record = readRecord(platform, id)!;
      writeRecord(platform, { ...record, target: { ...record.target, instanceId } });
    };

    // Every user is already there; each would come back a duplicate.
    it.effect("refuses to import an export into the instance it came from", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform } = setup();
        const { record } = exportRun(platform, "clerk", export2);
        exportedFrom(platform, record.id, "ins_1");

        const exit = yield* run({ ...noSource, input: record.id });

        expect(errorOf(exit).message).toMatch(/exported this instance's own users/);
        expect(usersRequests(platform)).toHaveLength(0);
      }),
    );

    it.effect("imports an export of another instance", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform, created } = setup();
        const { record } = exportRun(platform, "clerk", export2);
        exportedFrom(platform, record.id, "ins_other");

        yield* run({ ...noSource, input: record.id });

        expect(created()).toHaveLength(2);
      }),
    );

    it.effect("says how to map the users differently when a built-in source contradicts it", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform } = setup();
        const { record } = exportRun(platform, "clerk", export2);

        const exit = yield* run({ ...noSource, source: "auth0", input: record.id });

        expect(errorOf(exit).message).toMatch(/pass the path to a source you wrote/);
      }),
    );

    const auth0Rows = [{ user_id: "auth0|a1", email: "a@x.dev", nickname: "Ada" }];

    // The built-in mapping leaves `nickname` out; the customer's source brings it.
    it.effect("a source you wrote replaces the envelope's, reading its users", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, exportRun, ownAuth0Source, createdBodies } = yield* onDisk;
        const { record } = exportRun("auth0", auth0Rows);
        const own = ownAuth0Source();

        yield* run({ ...noSource, source: own, input: record.id });

        const created = createdBodies();
        expect(created).toHaveLength(1);
        expect(created[0]).toMatchObject({ external_id: "auth0|a1", first_name: "Ada" });
        expect(captured.err).toContain("in place of the built-in");
      }),
    );

    it.effect(
      "an import through a source you wrote keeps its export run, and records what it replaced",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { run, exportRun, ownAuth0Source, listRuns } = yield* onDisk;
          const { record } = exportRun("auth0", auth0Rows);

          yield* run({ ...noSource, source: ownAuth0Source(), input: record.id });

          const imported = listRuns().find((r) => r.kind === "import");
          expect(imported).toMatchObject({
            source: "myauth0",
            fromExport: record.id,
            envelopeSource: "auth0",
          });
        }),
    );

    // A re-run without it would map the rest with the built-in source.
    // Import with the built-in, notice a field is missing, write a source, re-run:
    // the first run's users are the same people, whichever source maps them.
    it.effect(
      "refuses a source you wrote while the built-in's run of the same export holds its users",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { run, exportRun, ownAuth0Source, listRuns, createdBodies } = yield* onDisk;
          const { record } = exportRun("auth0", auth0Rows);
          yield* run({ ...noSource, input: record.id });
          const [first] = listRuns().filter((r) => r.kind === "import");
          const before = createdBodies().length;

          const exit = yield* run({ ...noSource, source: ownAuth0Source(), input: record.id });
          const error = errorOf(exit);

          expect(error.exitCode).toBe(EXIT_CODE.USAGE);
          expect(error.message).toContain(
            `Run ${first!.id} imported this file into this instance with the \`auth0\` source`,
          );
          expect(createdBodies()).toHaveLength(before);

          yield* run({ ...noSource, source: ownAuth0Source(), input: record.id, newRun: true });
          expect(listRuns().filter((r) => r.kind === "import")).toHaveLength(2);
        }),
    );

    // One lock for the file and instance, whichever source each import uses.
    it.effect("a source you wrote takes the same import lock as the built-in", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, exportRun, ownAuth0Source } = yield* onDisk;
        const { record, contents } = exportRun("auth0", auth0Rows);
        // Where the run looks for it: this test file's own temp dir.
        const lock = importLockFile({
          sha256: sha256(contents),
          instanceId: keyInstanceId(baseOptions.secretKey!),
        });
        yield* Effect.acquireRelease(
          Effect.sync(() => fs.writeFileSync(lock, "1")),
          () => Effect.sync(() => fs.rmSync(lock, { force: true })),
        );

        const exit = yield* run({ ...noSource, source: ownAuth0Source(), input: record.id });
        expect(errorOf(exit).message).toMatch(/importing this file into this instance right now/);
      }),
    );

    // A Firebase export's digests need the project's parameters, whatever maps it.
    it.effect("a source you wrote over a Firebase export gets its hash parameters", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, exportRun, writeSource, createdBodies, listRuns } = yield* onDisk;
        const { record } = exportRun(
          "firebase",
          [{ localId: "f1", email: "f@x.dev", passwordHash: "HASH", passwordSalt: "SALT" }],
          {
            firebase: {
              base64_signer_key: "SIGNER",
              base64_salt_separator: "Bw==",
              rounds: 8,
              mem_cost: 14,
            },
          },
        );
        const own = writeSource(
          "own-firebase",
          `export default {
            key: "myfirebase",
            label: "My Firebase",
            transformer: { localId: "userId", email: "email", passwordHash: "passwordHash", passwordSalt: "salt" },
            carries: {
              passwords: { level: "yes", note: "scrypt." },
              mfa: { level: "no", note: "None." },
              metadata: { level: "no", note: "None." },
            },
            defaults: { passwordHasher: "scrypt_firebase" },
            postTransform: (user, context) => {
              const c = context.firebaseHashConfig;
              if (!c) throw new Error("no hash parameters");
              user.password = [user.passwordHash, user.salt, c.base64_signer_key, c.base64_salt_separator, c.rounds, c.mem_cost].join("$");
              delete user.passwordHash;
              delete user.salt;
            },
          };`,
        );

        yield* run({ ...noSource, source: own, input: record.id });

        expect(createdBodies()[0]).toMatchObject({
          password_hasher: "scrypt_firebase",
          password_digest: "HASH$SALT$SIGNER$Bw==$8$14",
        });
        const imported = listRuns().find((r) => r.kind === "import");
        expect(imported?.firebaseHash).toMatch(/^[0-9a-f]{64}$/);
      }),
    );

    // The provider rows come from the raw file, whatever maps it.
    it.effect("a source you wrote over a Supabase export still checks its providers", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, stubClerk, exportRun, writeSource } = yield* onDisk;
        stubClerk({
          settings: {
            attributes: { email_address: { enabled: true } },
            social: { oauth_google: { enabled: true } },
            enterprise_sso: { enabled: true },
          },
        });
        const { record } = exportRun("supabase", [
          {
            id: "sb1",
            email: "a@x.dev",
            email_confirmed_at: "2024-01-01 00:00:00+00",
            raw_app_meta_data: '{"providers":["discord"]}',
          },
        ]);
        const own = writeSource(
          "own-supabase",
          `export default {
            key: "mysupabase",
            label: "My Supabase",
            transformer: { id: "userId", email: "email" },
            carries: {
              passwords: { level: "no", note: "None." },
              mfa: { level: "no", note: "None." },
              metadata: { level: "no", note: "None." },
            },
          };`,
        );

        yield* run({ ...noSource, source: own, input: record.id, dryRun: true });

        expect(captured.err).toContain("only signs in with Discord, which is not enabled in Clerk");
      }),
    );

    // Without its own `socialProviders`, a source you wrote counts the export's.
    it.effect("a source you wrote over an Auth0 export still counts its social providers", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, stubClerk, exportRun, ownAuth0Source } = yield* onDisk;
        stubClerk({
          settings: {
            attributes: { email_address: { enabled: true } },
            enterprise_sso: { enabled: true },
          },
        });
        const { record } = exportRun("auth0", [
          { user_id: "google-oauth2|g1", email: "g@x.dev", email_verified: true },
        ]);

        yield* run({ ...noSource, source: ownAuth0Source(), input: record.id, dryRun: true });

        expect(captured.err).toContain(
          "1 user signed in with Google, which is not enabled in Clerk",
        );
      }),
    );

    // A file from a newer CLI names a platform this one doesn't know; yours maps it.
    it.effect("a source you wrote maps an export from a platform this CLI doesn't know", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, exportRun, ownAuth0Source, createdBodies } = yield* onDisk;
        const { record } = exportRun("okta", auth0Rows);

        yield* run({ ...noSource, source: ownAuth0Source(), input: record.id });

        expect(createdBodies()).toHaveLength(1);
      }),
    );

    it.effect("the printed command keeps a source you wrote in place of the envelope's", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, exportRun, ownAuth0Source } = yield* onDisk;
        const { record } = exportRun("auth0", auth0Rows);
        const own = ownAuth0Source();

        const exit = yield* run({ ...noSource, source: own, input: record.id, yes: false });

        expect(errorOf(exit).examples?.[0]?.command).toContain(
          `clerk migrate import ${record.id} --source ${own}`,
        );
      }),
    );
  });
});
