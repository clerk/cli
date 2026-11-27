import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Exit } from "effect";
import { _setConfigDir } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import type { Failure } from "../../startup/failure.ts";
import { _resetMode } from "../../startup/mode.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type FakePlatformOptions,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { newRunId, type RunRecord, type UserLine } from "./lib/run-store.ts";
import { migrateImportProgram, type MigrateRunOptions } from "./run.ts";
import { type DriveOptions, driveEffect } from "./test-helpers.ts";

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
    env: { CLERK_BACKEND_API_URL: BAPI_URL, ...env },
    files: {
      [EXPORT_PATH]: typeof exported === "string" ? exported : JSON.stringify(exported),
      ...files,
    },
    respond: fakeClerk(stub),
    spawn: notARepo,
  } satisfies FakePlatformOptions);

  const run = (options: MigrateRunOptions, drive: DriveOptions = {}) =>
    driveEffect(migrateImportProgram({ ...options, cwd: CWD }), platform.layer, {
      mode: "agent",
      ...drive,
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

/** The exit code a run that succeeded leaves the process with. */
const exitCodeOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isFailure(exit)) return errorOf(exit).exitCode;
  return (exit.value as { exitCode?: number } | undefined)?.exitCode ?? 0;
};

beforeEach(() => {
  _setConfigDir(CONFIG_DIR);
});

afterEach(() => {
  _setConfigDir(undefined);
  _resetMode();
});

/** A `POST /v1/users` for these source IDs gets a 503: Clerk may or may not hold them. */
const unanswered = (ids: ReadonlyArray<string>) => (body: Record<string, unknown>) =>
  ids.includes(body.external_id as string)
    ? new Response("unavailable", { status: 503 })
    : undefined;

type Setup = ReturnType<typeof setup>;

const sha256 = (contents: string) => createHash("sha256").update(contents).digest("hex");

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
  platform.files[`${RUNS_DIR}/${id}/run.json`] = JSON.stringify(record);
  return { record, file };
}

const { source: _source, input: _input, ...noSource } = baseOptions;

/** The bodies of each `POST /v1/users`, in order. */
const createBodies = (platform: Setup["platform"]) =>
  platform.requests
    .filter((r) => r.method === "POST" && new URL(r.url).pathname === "/v1/users")
    .map((r) => JSON.parse(r.body) as { password_hasher?: string; password_digest: string });

const firebaseRows = [{ localId: "f1", email: "f@x.dev", passwordHash: "HASH", salt: "SALT" }];

const firebaseEnvelope = (signer: string, rounds = 8) => ({
  firebase: {
    base64_signer_key: signer,
    base64_salt_separator: "Bw==",
    rounds,
    mem_cost: 14,
  },
});

describe("run", () => {
  useCaptureLog();

  describe("export envelopes", () => {
    test("refuses a run ID that is not an export", async () => {
      const { run, runsIn } = setup();
      await run(baseOptions);
      const [imported] = runsIn();

      const exit = await run({ ...noSource, input: imported!.id });

      expect(errorOf(exit).message).toMatch(/is an import run, which has no file to import/);
    });

    test("refuses a run ID with no run behind it", async () => {
      const { run, platform } = setup();

      const exit = await run({ ...noSource, input: "20260101-000000-abcd" });

      expect(errorOf(exit).message).toMatch(/No run `20260101-000000-abcd`/);
      expect(platform.requests).toHaveLength(0);
    });

    test("reads Firebase's hash parameters from the envelope", async () => {
      const { run, platform } = setup();
      const { record } = exportRun(platform, "firebase", firebaseRows, firebaseEnvelope("SIGNER"));

      await run({ ...noSource, input: record.id });

      expect(createBodies(platform)[0]).toMatchObject({
        password_hasher: "scrypt_firebase",
        password_digest: "HASH$SALT$SIGNER$Bw==$8$14",
      });
    });

    // Each goes into every digest: a bad one would cost every password.
    test("refuses Firebase hash parameters Clerk would reject, from the envelope or the flags", async () => {
      const { run, platform } = setup();
      const { record } = exportRun(
        platform,
        "firebase",
        firebaseRows,
        firebaseEnvelope("SIGNER", 0),
      );

      const fromFile = await run({ ...noSource, input: record.id });
      expect(errorOf(fromFile).message).toMatch(
        /from the export file won't work: rounds must be a whole number from 1 to 16/,
      );
      const fromFlags = await run({
        ...noSource,
        input: record.id,
        firebaseSignerKey: "SIGNER",
        firebaseSaltSeparator: "Bw==",
        firebaseRounds: 8,
        firebaseMemCost: 17,
      });
      expect(errorOf(fromFlags).message).toMatch(
        /from the --firebase-\* flags won't work: memory cost/,
      );
      expect(createBodies(platform)).toHaveLength(0);
    });

    test("lets the --firebase-* flags override the envelope", async () => {
      const { run, platform } = setup();
      const { record } = exportRun(platform, "firebase", firebaseRows, firebaseEnvelope("OLD"));

      await run({
        ...noSource,
        input: record.id,
        firebaseSignerKey: "NEW",
        firebaseSaltSeparator: "Bw==",
        firebaseRounds: 8,
        firebaseMemCost: 14,
      });

      expect(createBodies(platform)[0]!.password_digest).toContain("$NEW$");
    });

    // Variables left over from another project would hash every password wrongly.
    test("keeps the envelope's parameters over the CLERK_FIREBASE_* variables", async () => {
      const { run, platform } = setup({
        env: {
          CLERK_FIREBASE_SIGNER_KEY: "STALE",
          CLERK_FIREBASE_SALT_SEPARATOR: "Bw==",
          CLERK_FIREBASE_ROUNDS: "8",
          CLERK_FIREBASE_MEM_COST: "14",
        },
      });
      const { record } = exportRun(platform, "firebase", firebaseRows, firebaseEnvelope("FILE"));

      await run({ ...noSource, input: record.id });

      expect(createBodies(platform)[0]!.password_digest).toContain("$FILE$");
    });

    test("does not complete a partial flag set from the variables when the envelope has parameters", async () => {
      const { run, platform } = setup({
        env: {
          CLERK_FIREBASE_SALT_SEPARATOR: "Bw==",
          CLERK_FIREBASE_ROUNDS: "8",
          CLERK_FIREBASE_MEM_COST: "14",
        },
      });
      const { record } = exportRun(platform, "firebase", firebaseRows, firebaseEnvelope("FILE"));

      const exit = await run({ ...noSource, input: record.id, firebaseSignerKey: "NEW" });

      expect(errorOf(exit).message).toMatch(/must be supplied together/);
      expect(createBodies(platform)).toHaveLength(0);
    });
  });
});

describe("run", () => {
  const captured = useCaptureLog();

  test("after failures with an exported key, the retry and undo name the key", async () => {
    const { run, runsIn } = setup({
      stub: { failing: new Set(["u2"]) },
      env: { CLERK_SECRET_KEY: "sk_test_x" },
    });

    await run({ source: "clerk", input: "export.json", yes: true });

    const [record] = runsIn();
    const err = Bun.stripANSI(captured.err);
    expect(err).toContain("--source clerk --secret-key <key> --yes` to retry them");
    expect(err).toContain(`\`clerk migrate undo ${record!.id} --secret-key <key>\``);
  });

  // `runs` reads only a runs folder; the retry is the same import, which
  // continues this run, so it drops --new-run.
  test("after failures, names the runs listing and the import that retries them", async () => {
    const { run, runsIn } = setup({ stub: { failing: new Set(["u2"]) } });
    const dir = `${CWD}/runs`;

    await run({ ...baseOptions, runsDir: dir, newRun: true });

    const [record] = runsIn(dir);
    const err = Bun.stripANSI(captured.err);
    expect(err).toContain(`\`clerk migrate runs ${record!.id} --runs-dir ${dir}\``);
    expect(err).toContain(
      `\`clerk migrate import export.json --source clerk --secret-key <key> --runs-dir ${dir} --yes\` to retry them`,
    );
    expect(err).not.toContain("--new-run");
  });
});

describe("migrate import", () => {
  const captured = useCaptureLog();

  test("names the run folder once", async () => {
    const { run, runsIn } = setup();

    await run(baseOptions);

    const [record] = runsIn();
    expect(record).toBeDefined();
    const line = `Run ${record!.id}: ${RUNS_DIR}/${record!.id}`;
    expect(captured.err).toContain(line);
    expect(captured.err.split(line)).toHaveLength(2);
  });

  // Clerk may hold a user whose create got no answer, so it isn't a failure:
  // it reads as `runs <id>` reads it, and a continue checks.
  test("counts a create with no answer as not confirmed, not failed", async () => {
    const { run } = setup({ stub: { create: unanswered(["u2"]) } });

    const exit = await run(baseOptions);

    const err = Bun.stripANSI(captured.err);
    expect(err).toContain("Imported: 1");
    expect(err).toContain("Failed: 0");
    expect(err).toContain("Not confirmed: 1");
    expect(exitCodeOf(exit)).toBe(1);
    // The run is partial, so the next step is the continue that checks.
    expect(err).toContain("to retry them, in the same run");
  });

  test("puts a create with no answer under result.unconfirmed in --json", async () => {
    const { run } = setup({ stub: { create: unanswered(["u2"]) } });

    await run({ ...baseOptions, json: true });

    expect(JSON.parse(captured.out).result).toMatchObject({
      created: 1,
      failed: 0,
      unconfirmed: 1,
    });
  });
});
