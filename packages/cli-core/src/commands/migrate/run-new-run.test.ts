import { describe, expect, it } from "@effect/vitest";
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
import { startRun, type RunRecord, type UserLine } from "./lib/run-store.ts";
import { migrateImportProgram, type MigrateRunOptions } from "./run.ts";
import { drive, type DriveOptions } from "./test-helpers.ts";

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
  /** `max_allowed_users` on `GET /v1/instance`; left out when undefined, as an older API does. */
  maxAllowedUsers?: number | null;
  /** Answers any request before the fake Clerk does, when it returns one. */
  respond?: (request: RecordedRequest, pathname: string) => Response | undefined;
};

/** A fake Clerk: the instance, its settings, its users, and the writes. */
const fakeClerk =
  (stub: Stub) =>
  (request: RecordedRequest): Response => {
    const url = new URL(request.url);
    const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : null;
    const answered = stub.respond?.(request, url.pathname);
    if (answered) return answered;

    if (url.pathname === "/v1/instance") {
      return jsonResponse({
        object: "instance",
        id: "ins_1",
        environment_type: "development",
        ...(stub.maxAllowedUsers === undefined ? {} : { max_allowed_users: stub.maxAllowedUsers }),
      });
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
}

/**
 * The fake platform an import runs on: a fake Clerk whose stub a test can
 * swap between runs, the export at `EXPORT_PATH`, and an in-memory disk
 * outside any git checkout.
 */
function setup({ stub = {}, exported = export2 }: SetupOptions = {}) {
  let current = stub;
  const platform = fakePlatform({
    env: { CLERK_BACKEND_API_URL: BAPI_URL, CLERK_CONFIG_DIR: CONFIG_DIR },
    files: { [EXPORT_PATH]: JSON.stringify(exported) },
    respond: (request) => fakeClerk(current)(request),
    spawn: notARepo,
  } satisfies FakePlatformOptions);

  /** Answers the requests after this with a fresh fake Clerk. */
  const stubClerk = (next: Stub) => {
    current = next;
  };

  const run = (options: MigrateRunOptions, driveOptions: DriveOptions = {}) =>
    drive(migrateImportProgram({ ...options, cwd: CWD }), platform.layer, {
      mode: "agent",
      ...driveOptions,
    });

  /** Where `created` starts counting from. */
  let since = 0;
  const clearRequests = () => {
    since = platform.requests.length;
  };

  /** The source IDs each `POST /v1/users` carried since the last clear, in order. */
  const created = () =>
    platform.requests
      .slice(since)
      .filter((r) => r.method === "POST" && new URL(r.url).pathname === "/v1/users")
      .map((r) => (JSON.parse(r.body) as { external_id: string }).external_id);

  /** The runs, newest first. */
  const runsIn = (): RunRecord[] =>
    Object.entries(platform.files)
      .filter(([file]) => file.startsWith(`${RUNS_DIR}/`) && file.endsWith("/run.json"))
      .map(([, contents]) => JSON.parse(contents) as RunRecord)
      .sort((a, b) => b.id.localeCompare(a.id));

  const readRun = (id: string) => runsIn().find((record) => record.id === id);

  /** Each source ID's latest line in a run. */
  const latestLines = (id: string) => {
    const latest = new Map<string, UserLine>();
    for (const line of (platform.files[`${RUNS_DIR}/${id}/users.ndjson`] ?? "").split("\n")) {
      if (!line) continue;
      const parsed = JSON.parse(line) as UserLine;
      latest.set(parsed.sourceId, parsed);
    }
    return latest;
  };

  return {
    platform,
    run,
    stubClerk,
    clearRequests,
    created,
    runsIn,
    readRun,
    latestLines,
  };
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

/** The export with one user whose email the checks reject. */
const withBadEmail = [...export2, { id: "u3", primary_email_address: "not-an-email" }];

describe("migrate import", () => {
  // The README's way to import them: the same import without the flag.
  it.effect("the same import without --require-password continues the run and creates them", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, runsIn, readRun, created, clearRequests } = setup();
      yield* run({ ...baseOptions, requirePassword: true });
      const [first] = runsIn();
      clearRequests();

      yield* run(baseOptions);

      expect(created()).toEqual(["u2"]);
      expect(runsIn()).toHaveLength(1);
      expect(readRun(first!.id)?.status).toBe("complete");
    }),
  );

  // --new-run refuses the users the run created; it names the same file as such.
  it.effect("--new-run on the same file names it as this file, not an earlier version", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, runsIn, stubClerk } = setup();
      yield* run({ ...baseOptions, requirePassword: true });
      const [first] = runsIn();
      captured.clear();
      stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

      const exit = yield* run({ ...baseOptions, newRun: true });
      const error = errorOf(exit);

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain(`created by run ${first!.id}, from this file.`);
      // Dropping --new-run continues that run, so the refusal offers it first.
      expect(error.message).toContain(`Drop --new-run to continue run ${first!.id}.`);
      expect(error.examples?.[0]?.command).not.toContain("--new-run");
      expect(error.examples?.[0]?.description).toBe(`Continue run ${first!.id}`);
    }),
  );

  // A complete run has nothing to continue: without --new-run it is already imported.
  it.effect("--new-run on the same file doesn't offer to continue a complete run", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, stubClerk } = setup();
      yield* run(baseOptions);
      captured.clear();
      stubClerk({
        existing: [
          { id: "user_u1", external_id: "u1" },
          { id: "user_u2", external_id: "u2" },
        ],
      });

      const error = errorOf(yield* run({ ...baseOptions, newRun: true }));

      expect(error.message).toContain("from this file.");
      expect(error.message).not.toContain("Drop --new-run");
    }),
  );

  // findResume continues the newest run of the file, so the refusal offers the
  // continue only when that is the run that created the users.
  it.effect("--new-run doesn't offer to continue a run a newer one would take over", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, runsIn, stubClerk, platform } = setup({ stub: { failing: new Set(["u2"]) } });
      yield* run(baseOptions);
      // Every run starts at the test clock's zero: date the first one earlier so
      // the second reads as the newer, as it would in real time.
      const [older] = runsIn();
      platform.files[`${RUNS_DIR}/${older!.id}/run.json`] = JSON.stringify({
        ...older,
        startedAt: "1969-12-31T00:00:00.000Z",
      });
      stubClerk({ failing: new Set(["u2"]), existing: [{ id: "user_u1", external_id: "u1" }] });
      yield* run({ ...baseOptions, newRun: true, allowPartial: true });
      expect(runsIn()).toHaveLength(2);
      captured.clear();

      const error = errorOf(yield* run({ ...baseOptions, newRun: true }));

      expect(error.message).toContain("from this file.");
      expect(error.message).not.toContain("Drop --new-run");
    }),
  );

  // Without --new-run the import refuses over the unfinished undo.
  it.effect("--new-run doesn't offer to continue a run with an unfinished undo", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, runsIn, stubClerk, platform } = setup();
      yield* run({ ...baseOptions, requirePassword: true });
      const [first] = runsIn();
      yield* Effect.gen(function* () {
        const undoRun = yield* startRun(RUNS_DIR, {
          kind: "undo",
          target: { instanceId: "ins_1" },
          undoes: first!.id,
        });
        yield* undoRun.append({ sourceId: "u1", status: "failed", clerkId: "user_u1" });
        yield* undoRun.finish();
      }).pipe(Effect.provide(platform.layer));
      stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

      const error = errorOf(yield* run({ ...baseOptions, newRun: true }));

      expect(error.message).toContain(`created by run ${first!.id}, from this file.`);
      expect(error.message).not.toContain("Drop --new-run");
    }),
  );

  // Stopped before finish(), a run has no lines for the users it never sent.
  it.effect("--new-run --require-password offers to continue an interrupted run", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const both = export2.map((user) => ({
        ...user,
        password_digest: BCRYPT,
        password_hasher: "bcrypt",
      }));
      const { run, runsIn, readRun, stubClerk, platform } = setup({ exported: both });
      yield* run(baseOptions);
      const [first] = runsIn();
      // As a Ctrl-C after u1 leaves it: no finish time, the opening counts, one line.
      const record = readRun(first!.id)!;
      delete record.finishedAt;
      platform.files[`${RUNS_DIR}/${first!.id}/run.json`] = JSON.stringify({
        ...record,
        status: "running",
        counts: { total: 0 },
      });
      platform.files[`${RUNS_DIR}/${first!.id}/users.ndjson`] =
        `${JSON.stringify({ sourceId: "u1", clerkId: "user_u1", status: "created" })}\n`;
      stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

      const error = errorOf(yield* run({ ...baseOptions, newRun: true, requirePassword: true }));

      expect(error.message).toContain(`Drop --new-run to continue run ${first!.id}.`);
    }),
  );

  // The same file rejects it again, so a continue would only loop.
  it.effect(
    "a run left partial only by the file's own bad data offers no retry, nor a continue",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, runsIn, latestLines, stubClerk } = setup({ exported: withBadEmail });
        yield* run({ ...baseOptions, allowPartial: true });
        const [first] = runsIn();
        expect(first).toMatchObject({ status: "partial" });
        expect(latestLines(first!.id).get("u3")).toMatchObject({
          status: "skipped",
          code: "in_file",
        });
        expect(Bun.stripANSI(captured.err)).not.toContain("to retry them");

        captured.clear();
        stubClerk({
          existing: [
            { id: "user_u1", external_id: "u1" },
            { id: "user_u2", external_id: "u2" },
          ],
        });
        const error = errorOf(yield* run({ ...baseOptions, newRun: true }));
        expect(error.message).not.toContain("Drop --new-run");
      }),
  );

  // Without the flag that got the earlier run past its checks, its continue
  // would refuse the same users again.
  it.effect("--new-run's continue carries the --allow-partial the earlier run needed", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, runsIn, stubClerk } = setup({
        exported: withBadEmail,
        stub: { failing: new Set(["u2"]) },
      });
      yield* run({ ...baseOptions, allowPartial: true });
      const [first] = runsIn();
      captured.clear();
      stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

      const error = errorOf(yield* run({ ...baseOptions, newRun: true }));

      expect(error.message).toContain(`Drop --new-run to continue run ${first!.id}.`);
      expect(error.examples?.[0]?.command).toContain("--allow-partial");
      expect(error.examples?.[0]?.command).not.toContain("--new-run");
    }),
  );

  // --allow-partial would start a run that imports nobody.
  it.effect("--new-run with every user rejected offers the undo, not --allow-partial", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, runsIn, stubClerk } = setup({ exported: withBadEmail });
      yield* run({ ...baseOptions, allowPartial: true });
      const [first] = runsIn();
      captured.clear();
      stubClerk({
        existing: [
          { id: "user_u1", external_id: "u1" },
          { id: "user_u2", external_id: "u2" },
        ],
      });

      const error = errorOf(yield* run({ ...baseOptions, newRun: true }));

      expect(error.message).toContain(`Undo run ${first!.id} first (`);
      expect(error.message).not.toContain("import the rest into a new run");
      expect(error.examples?.map((example) => example.description)).toEqual([
        `Undo run ${first!.id} first`,
      ]);
    }),
  );

  it.effect("a refusal of a file where no user passes doesn't offer --allow-partial", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup({ exported: [{ id: "u3", primary_email_address: "not-an-email" }] });

      const error = errorOf(yield* run(baseOptions));

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain(
        "with every user rejected, --allow-partial would import nobody",
      );
      expect(error.examples ?? []).toEqual([]);
    }),
  );

  // A continue of a run that kept them unverified refuses the flag.
  it.effect("--new-run's continue keeps the earlier run's reservation mode", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, runsIn, stubClerk } = setup({ stub: { failing: new Set(["u2"]) } });
      yield* run(baseOptions);
      const [first] = runsIn();
      expect(first?.reserveUnverified).toBe(false);
      captured.clear();
      stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

      const error = errorOf(yield* run({ ...baseOptions, newRun: true, reserveUnverified: true }));

      expect(error.message).toContain(`Drop --new-run to continue run ${first!.id}.`);
      expect(error.examples?.[0]?.command).not.toContain("--reserve-unverified");
    }),
  );

  // The continue would carry --require-password and leave the same users out.
  it.effect("--new-run --require-password doesn't offer a continue that imports nobody", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, stubClerk } = setup();
      yield* run({ ...baseOptions, requirePassword: true });
      stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

      const error = errorOf(yield* run({ ...baseOptions, newRun: true, requirePassword: true }));

      expect(error.message).toContain("from this file.");
      expect(error.message).not.toContain("Drop --new-run");
    }),
  );
});
