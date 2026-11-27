import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { _setConfigDir } from "../../startup/config.ts";
import { EXIT_CODE } from "../../startup/errors.ts";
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
import { createHash } from "node:crypto";
import { keyInstanceId } from "./lib/target.ts";
import { importLockFile, startRun, type RunRecord, type UserLine } from "./lib/run-store.ts";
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
    private_metadata?: Record<string, unknown>;
  }[];
  /** `GET /v1/users/count`. */
  count?: number;
  /** Source IDs whose `POST /v1/users` fails with a 422. */
  failing?: Set<string>;
  /** Source IDs whose `POST /v1/users` gets a 503: Clerk may or may not hold them. */
  unanswered?: Set<string>;
  /** `GET /v1/instance` fails, so the target falls back to the key's stand-in ID. */
  instanceDown?: boolean;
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
      if (stub.instanceDown) return new Response("down", { status: 503 });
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
      if (stub.unanswered?.has(externalId)) return new Response("unavailable", { status: 503 });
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
  const current = { stub };
  const platform = fakePlatform({
    env: { CLERK_BACKEND_API_URL: BAPI_URL, ...env },
    files: {
      [EXPORT_PATH]: typeof exported === "string" ? exported : JSON.stringify(exported),
      ...files,
    },
    respond: (request) => fakeClerk(current.stub)(request),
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

  /** Swaps what the fake Clerk answers, and forgets the requests so far. */
  const stubClerk = (next: Stub = {}) => {
    current.stub = next;
    platform.requests.length = 0;
  };

  /** Runs a run-store effect on this platform's disk. */
  const disk = async <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const exit = await driveEffect(effect as never, platform.layer);
    if (Exit.isFailure(exit)) throw new Error(String(exit.cause));
    return exit.value as A;
  };

  /** Leaves run `id` unfinished, as a stopped process does. */
  const interrupt = (id: string, patch: Record<string, unknown> = {}) => {
    const file = `${RUNS_DIR}/${id}/run.json`;
    const record = JSON.parse(platform.files[file]!) as RunRecord;
    delete record.finishedAt;
    platform.files[file] = JSON.stringify({ ...record, ...patch });
  };

  const appendLine = (id: string, line: object) => {
    const file = `${RUNS_DIR}/${id}/users.ndjson`;
    platform.files[file] = `${platform.files[file] ?? ""}${JSON.stringify(line)}\n`;
  };

  const recordOf = (id: string) => runsIn().find((record) => record.id === id);

  /** The export's lock for `instanceId`. */
  const lockFor = (instanceId: string) =>
    importLockFile({
      sha256: createHash("sha256").update(platform.files[EXPORT_PATH]!).digest("hex"),
      instanceId,
    });

  return {
    platform,
    run,
    created,
    runsIn,
    latestLines,
    stubClerk,
    disk,
    interrupt,
    appendLine,
    recordOf,
    lockFor,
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

describe("migrate import", () => {
  const captured = useCaptureLog();

  describe("re-running", () => {
    test("adopts a reserved create that got no answer as reserved", async () => {
      const w = setup({
        exported: [
          { id: "u1", primary_email_address: "a@x.dev" },
          { id: "u2", primary_email_address: "b@x.dev", unverified_email_addresses: "c@x.dev" },
        ],
        stub: { unanswered: new Set(["u2"]) },
      });
      await w.run({ ...baseOptions, reserveUnverified: true });
      const [first] = w.runsIn();
      expect(w.latestLines(first!.id).get("u2")).toMatchObject({
        status: "creating",
        reserved: true,
      });

      w.stubClerk({
        existing: [
          { id: "user_found", external_id: "u2", private_metadata: { clerkMigrateRun: first!.id } },
        ],
      });
      await w.run({ ...baseOptions, reserveUnverified: true });

      expect(w.created()).toEqual([]);
      expect(w.platform.requests.filter((r) => r.url.endsWith("/v1/email_addresses"))).toEqual([]);
      expect(w.latestLines(first!.id).get("u2")).toMatchObject({
        status: "created",
        clerkId: "user_found",
      });
    });

    // Created reserved by the run that stopped: its unverified email exists
    // reserved, and meets the requirement, though this run has no flag.
    test("an adopted user created reserved meets a required email without the flag", async () => {
      const settings = {
        attributes: { email_address: { enabled: true, required: true } },
        enterprise_sso: { enabled: true },
      };
      const w = setup({
        exported: [
          { id: "u1", primary_email_address: "a@x.dev" },
          { id: "u2", unverified_email_addresses: "c@x.dev" },
        ],
        stub: { settings, failing: new Set(["u2"]) },
      });
      await w.run({ ...baseOptions, reserveUnverified: true });
      const [first] = w.runsIn();
      w.appendLine(first!.id, { sourceId: "u2", status: "creating", reserved: true });
      w.interrupt(first!.id);

      w.stubClerk({
        settings,
        existing: [
          { id: "user_found", external_id: "u2", private_metadata: { clerkMigrateRun: first!.id } },
        ],
      });
      await w.run(baseOptions);

      expect(w.latestLines(first!.id).get("u2")).toMatchObject({
        status: "created",
        clerkId: "user_found",
      });
    });

    // A reject would stop a create; an adopted user needs none. Rejected, it
    // stayed `creating` and the run could never finish.
    test("an adopted user a check would reject still finishes the run", async () => {
      const w = setup({ stub: { failing: new Set(["u2"]) } });
      await w.run(baseOptions);
      const [first] = w.runsIn();
      w.appendLine(first!.id, { sourceId: "u2", status: "creating" });
      w.interrupt(first!.id);

      w.stubClerk({
        // Legal consent turned on since: u2 has no acceptance on record.
        settings: {
          attributes: { email_address: { enabled: true } },
          sign_up: { legal_consent_enabled: true },
          enterprise_sso: { enabled: true },
        },
        existing: [
          { id: "user_found", external_id: "u2", private_metadata: { clerkMigrateRun: first!.id } },
        ],
      });
      await w.run(baseOptions);

      expect(w.latestLines(first!.id).get("u2")).toMatchObject({
        status: "created",
        clerkId: "user_found",
      });
      expect(w.recordOf(first!.id)?.status).toBe("complete");
    });

    // Same source ID, but no marker from this run: an app or another tool's
    // user, so it is never adopted.
    test("an interrupted run does not adopt a match without its marker", async () => {
      const w = setup({ stub: { failing: new Set(["u2"]) } });
      await w.run(baseOptions);
      const [first] = w.runsIn();
      w.appendLine(first!.id, { sourceId: "u2", status: "creating" });
      w.interrupt(first!.id);

      w.stubClerk({ existing: [{ id: "user_theirs", external_id: "u2", private_metadata: {} }] });
      await w.run({ ...baseOptions, allowPartial: true });

      expect(w.created()).toEqual([]);
      expect(captured.err).not.toContain("whose create was cut off");
      expect(w.latestLines(first!.id).get("u2")).toMatchObject({
        status: "skipped",
        reason: "already in the instance, with this source ID",
      });
    });

    test("an interrupted run creates a user whose in-flight create never landed", async () => {
      const w = setup({ stub: { failing: new Set(["u2"]) } });
      await w.run(baseOptions);
      const [first] = w.runsIn();
      w.appendLine(first!.id, { sourceId: "u2", status: "creating" });
      w.interrupt(first!.id);

      w.stubClerk();
      await w.run(baseOptions);

      expect(w.created()).toEqual(["u2"]);
    });

    test("a continued run with nothing left to do is finished", async () => {
      const w = setup();
      await w.run(baseOptions);
      const [first] = w.runsIn();
      w.interrupt(first!.id);
      w.stubClerk();

      await w.run(baseOptions);

      expect(w.created()).toEqual([]);
      expect(captured.err).toContain("No users left to import");
      expect(w.recordOf(first!.id)).toMatchObject({ status: "complete" });
      expect(w.recordOf(first!.id)?.finishedAt).toBeDefined();
    });

    // `runs <id>`'s undo is built from the key the settling attempt used.
    test("a continued run with nothing left to do records its own key source", async () => {
      const w = setup();
      await w.run(baseOptions);
      const [first] = w.runsIn();
      w.interrupt(first!.id, { target: { ...first!.target, keySource: ".env" } });

      await w.run(baseOptions);

      expect(w.recordOf(first!.id)?.target.keySource).toBe("--secret-key");
    });

    // Automation reads the status from the JSON, not run.json.
    test("--json reports a continued run with nothing left as finished", async () => {
      const w = setup();
      await w.run(baseOptions);
      const [first] = w.runsIn();
      // A crash leaves the record as it was while running.
      w.interrupt(first!.id, { status: "running" });
      w.stubClerk();
      captured.clear();

      await w.run({ ...baseOptions, json: true });

      expect(JSON.parse(captured.out)).toMatchObject({
        nothingToImport: true,
        run: { id: first!.id, status: "complete", finishedAt: expect.any(String) },
      });
    });

    // "Interrupted, so undo it and start over": the undo marks the run undone
    // but leaves it with no finish time.
    test("an interrupted run that was then undone is imported again as a new run", async () => {
      const w = setup();
      await w.run(baseOptions);
      const [first] = w.runsIn();
      w.interrupt(first!.id, { status: "undone" });
      w.stubClerk();

      await w.run(baseOptions);

      expect(w.created()).toEqual(["u1", "u2"]);
      expect(w.runsIn().filter((record) => record.kind === "import")).toHaveLength(2);
    });

    test("a run with an undo that did not finish refuses with exit 2", async () => {
      const w = setup();
      await w.run(baseOptions);
      const [first] = w.runsIn();
      await w.disk(
        Effect.gen(function* () {
          const undoRun = yield* startRun(RUNS_DIR, {
            kind: "undo",
            target: { instanceId: "ins_1" },
            undoes: first!.id,
          });
          yield* undoRun.append({ sourceId: "u1", status: "deleted", clerkId: "user_u1" });
          yield* undoRun.append({ sourceId: "u2", status: "failed", clerkId: "user_u2" });
          yield* undoRun.finish();
        }),
      );
      w.stubClerk();

      const error = errorOf(await w.run(baseOptions));

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      // With the key it was given, or it reaches whatever key it finds next.
      expect(error.message).toContain(`clerk migrate undo ${first!.id} --secret-key <key>`);
      expect(w.created()).toEqual([]);
    });

    test("an undone run is imported again as a new run", async () => {
      const w = setup();
      await w.run(baseOptions);
      const [first] = w.runsIn();
      const file = `${RUNS_DIR}/${first!.id}/run.json`;
      w.platform.files[file] = JSON.stringify({ ...first!, status: "undone" });
      w.stubClerk();

      await w.run(baseOptions);

      expect(w.created()).toEqual(["u1", "u2"]);
      expect(w.runsIn()).toHaveLength(2);
    });

    test("a run another live process holds refuses with exit 2", async () => {
      const w = setup({ stub: { failing: new Set(["u2"]) } });
      await w.run(baseOptions);
      const [first] = w.runsIn();
      w.interrupt(first!.id);
      // PID 1 is always alive, and never this test.
      w.platform.files[`${RUNS_DIR}/${first!.id}/lock`] = "1";

      expect(exitCodeOf(await w.run(baseOptions))).toBe(EXIT_CODE.USAGE);
      // A new run would send the same external IDs alongside it.
      expect(exitCodeOf(await w.run({ ...baseOptions, newRun: true }))).toBe(EXIT_CODE.USAGE);
    });

    // The scan of runs alone has a gap: a second process can pass it before
    // either has written a run. The import's own lock closes it.
    test("refuses while another process holds this import's lock, with no run yet", async () => {
      const w = setup();
      // Keyed by the key, so it holds whether or not `GET /v1/instance` answers.
      // PID 1 is always alive, and never this test.
      w.platform.files[w.lockFor(keyInstanceId(baseOptions.secretKey!))] = "1";

      expect(errorOf(await w.run(baseOptions)).message).toMatch(
        /importing this file into this instance right now/,
      );
      expect(w.created()).toHaveLength(0);
      expect(w.runsIn()).toHaveLength(0);
    });

    // A different --runs-dir is a different record of the same job.
    test("refuses while another process holds this import's lock under another runs folder", async () => {
      const w = setup();
      w.platform.files[w.lockFor(keyInstanceId(baseOptions.secretKey!))] = "1";

      expect(
        errorOf(await w.run({ ...baseOptions, runsDir: `${CWD}/other-runs` })).message,
      ).toMatch(/importing this file into this instance right now/);
      expect(w.created()).toHaveLength(0);
    });

    // A second key for the same instance has its own stand-in ID.
    test("refuses while another key's process holds this instance's lock", async () => {
      const w = setup();
      w.platform.files[w.lockFor("ins_1")] = "1";

      expect(errorOf(await w.run(baseOptions)).message).toMatch(
        /importing this file into this instance right now/,
      );
      expect(w.created()).toHaveLength(0);
      // The key's own lock, taken first, is let go when the second is refused.
      expect(w.platform.files[w.lockFor(keyInstanceId(baseOptions.secretKey!))]).toBeUndefined();
    });

    test("lets go of the import's locks when the run ends", async () => {
      const w = setup();
      await w.run(baseOptions);
      expect(w.platform.files[w.lockFor(keyInstanceId(baseOptions.secretKey!))]).toBeUndefined();
      expect(w.platform.files[w.lockFor("ins_1")]).toBeUndefined();
    });

    // An edited file is a different job.
    // Rate limiting right after a large import is when this lookup fails, and
    // that is when someone re-runs after an interruption.
    test("refuses to start over when Clerk can't name the instance a run of this file was in", async () => {
      const w = setup({ stub: { failing: new Set(["u2"]) } });
      await w.run(baseOptions);

      w.stubClerk({ instanceDown: true });
      expect(errorOf(await w.run(baseOptions)).message).toMatch(/did not confirm which instance/);
      expect(w.created()).toEqual([]);
      expect(w.runsIn()).toHaveLength(1);

      await w.run({ ...baseOptions, newRun: true, allowPartial: true });
      expect(w.runsIn()).toHaveLength(2);
    });

    // An undone run holds no users, so it cannot be the instance's: the
    // import starts over rather than asking for --new-run.
    test("starts over when the only run of this file Clerk can't place was undone", async () => {
      const w = setup();
      await w.run(baseOptions);
      const [first] = w.runsIn();
      await w.disk(
        Effect.gen(function* () {
          const undoRun = yield* startRun(RUNS_DIR, {
            kind: "undo",
            target: { instanceId: "ins_1" },
            undoes: first!.id,
          });
          yield* undoRun.append({ sourceId: "u1", status: "deleted", clerkId: "user_u1" });
          yield* undoRun.append({ sourceId: "u2", status: "deleted", clerkId: "user_u2" });
          yield* undoRun.finish();
        }),
      );

      w.stubClerk({ instanceDown: true });
      await w.run(baseOptions);

      expect(w.created()).toEqual(["u1", "u2"]);
      expect(w.runsIn().filter((record) => record.kind === "import")).toHaveLength(2);
    });

    const fixedExport = JSON.stringify([
      export2[0],
      { ...export2[1], primary_email_address: "fixed@x.dev" },
    ]);

    // Fixing the row a partial run skipped changes the file, so its run meets
    // the users the first one created: the refusal says which run that was.
    test("a changed file's refusal names the earlier run that created the users it rejects", async () => {
      const w = setup({ stub: { failing: new Set(["u2"]) } });
      await w.run(baseOptions);
      const [first] = w.runsIn();
      w.platform.files[EXPORT_PATH] = fixedExport;
      w.stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

      const error = errorOf(await w.run(baseOptions));

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain(
        `1 of them was created by run ${first!.id}, from an earlier version of this file.`,
      );
      expect(error.examples?.map((example) => example.command)).toContain(
        `clerk migrate undo ${first!.id} --secret-key <key>`,
      );
      expect(w.created()).toEqual([]);
    });

    // A dry run predicts the real refusal, the earlier run's undo and all.
    test("a changed file's refused dry run names the earlier run and its undo", async () => {
      const w = setup({ stub: { failing: new Set(["u2"]) } });
      await w.run(baseOptions);
      const [first] = w.runsIn();
      w.platform.files[EXPORT_PATH] = fixedExport;
      w.stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });
      captured.clear();

      const exit = await w.run({ ...baseOptions, dryRun: true });

      const err = Bun.stripANSI(captured.err);
      expect(err).toContain(
        `The import would refuse: 1 user would be rejected. 1 of them was created by run ${first!.id}, from an earlier version of this file.`,
      );
      expect(err).toContain(`clerk migrate undo ${first!.id} --secret-key <key>`);
      expect(exitCodeOf(exit)).toBe(2);
      expect(w.created()).toEqual([]);
    });

    test("a changed file is a new run", async () => {
      const w = setup();
      await w.run(baseOptions);
      w.platform.files[EXPORT_PATH] = JSON.stringify([
        ...export2,
        { id: "u3", primary_email_address: "c@x.dev" },
      ]);
      w.stubClerk();

      await w.run(baseOptions);

      expect(w.runsIn()).toHaveLength(2);
    });
  });
});
