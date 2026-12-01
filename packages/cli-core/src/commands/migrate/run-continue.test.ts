import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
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
import { captureLog, type CapturedOutput } from "../../test/lib/effect.ts";
import type { RunRecord, UserLine } from "./lib/run-store.ts";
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
    private_metadata?: Record<string, unknown>;
  }[];
  /** `GET /v1/users/count`. */
  count?: number;
  /** Source IDs whose `POST /v1/users` fails with a 422. */
  failing?: Set<string>;
  /** Answers any request before the fake Clerk does, when it returns one. */
  override?: (request: RecordedRequest) => Response | undefined;
  /** Answers a `POST /v1/users` before the fake Clerk does, when it returns one. */
  create?: (body: Record<string, unknown>) => Response | undefined;
};

/** A fake Clerk: the instance, its settings, its users, and the writes. */
const fakeClerk =
  (stub: Stub) =>
  (request: RecordedRequest): Response => {
    const overridden = stub.override?.(request);
    if (overridden) return overridden;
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
function setup({
  stub: initial = {},
  exported = export2,
  env = {},
  files = {},
}: SetupOptions = {}) {
  // Swapped between runs, as `stubClerk` swapped the fake Clerk on main.
  const stub: Stub = { ...initial };
  const platform = fakePlatform({
    env: { CLERK_BACKEND_API_URL: BAPI_URL, CLERK_CONFIG_DIR: CONFIG_DIR, ...env },
    files: {
      [EXPORT_PATH]: typeof exported === "string" ? exported : JSON.stringify(exported),
      ...files,
    },
    respond: fakeClerk(stub),
    spawn: notARepo,
  } satisfies FakePlatformOptions);

  const run = (options: MigrateRunOptions, driveOptions: DriveOptions = {}) =>
    drive(migrateImportProgram({ ...options, cwd: CWD }), platform.layer, {
      mode: "agent",
      ...driveOptions,
    });

  /** Swaps the fake Clerk's answers for the next run. */
  const stubClerk = (next: Stub = {}) => {
    for (const key of Object.keys(stub)) delete stub[key as keyof Stub];
    Object.assign(stub, next);
  };

  /** Where `requests()` starts: the requests before it are left out. */
  let since = 0;
  const clearRequests = () => {
    since = platform.requests.length;
  };
  const requests = () => platform.requests.slice(since);

  /** The source IDs each `POST /v1/users` carried, in order. */
  const created = () =>
    requests()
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

  const runFile = (id: string) => `${RUNS_DIR}/${id}/run.json`;
  const readRunRecord = (id: string) => JSON.parse(platform.files[runFile(id)]!) as RunRecord;
  const writeRunRecord = (id: string, record: unknown) => {
    platform.files[runFile(id)] = JSON.stringify(record);
  };
  const appendUserLine = (id: string, line: Record<string, unknown>) => {
    const file = `${RUNS_DIR}/${id}/users.ndjson`;
    platform.files[file] = `${platform.files[file] ?? ""}${JSON.stringify(line)}\n`;
  };
  const writeExport = (users: unknown) => {
    platform.files[EXPORT_PATH] = JSON.stringify(users);
  };

  return {
    platform,
    run,
    created,
    requests,
    clearRequests,
    stubClerk,
    runsIn,
    latestLines,
    readRunRecord,
    writeRunRecord,
    appendUserLine,
    writeExport,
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

/** Answers every `POST /v1/email_addresses` with `response`. */
const emailsAnswer =
  (response: () => Response) =>
  (request: RecordedRequest): Response | undefined =>
    new URL(request.url).pathname === "/v1/email_addresses" ? response() : undefined;

const emailsDown = emailsAnswer(() => new Response("boom", { status: 503 }));

const bodyOf = (request: RecordedRequest) => JSON.parse(request.body) as Record<string, unknown>;

describe("migrate import", () => {
  describe("continuing an earlier run", () => {
    it.effect("a complete run is not imported again", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const t = setup();
        yield* t.run(baseOptions);
        t.clearRequests();

        yield* t.run(baseOptions);

        expect(t.created()).toHaveLength(0);
        expect(captured.err).toContain("Already imported in run");
        expect(t.runsIn()).toHaveLength(1);
      }),
    );

    it.effect("--new-run imports it again as a new run", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const t = setup();
        yield* t.run(baseOptions);
        t.clearRequests();

        yield* t.run({ ...baseOptions, newRun: true });

        expect(t.created()).toEqual(["u1", "u2"]);
        expect(t.runsIn()).toHaveLength(2);
      }),
    );

    it.effect("a dry run says what it would start or continue", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const t = setup({ stub: { failing: new Set(["u2"]) } });
        yield* t.run({ ...baseOptions, dryRun: true });
        expect(captured.err).toContain("Would start a new run.");
        expect(captured.err).not.toContain("Starting a new run.");

        yield* t.run(baseOptions);
        const [first] = t.runsIn();
        captured.clear();
        yield* t.run({ ...baseOptions, dryRun: true });
        expect(captured.err).toContain(`Would continue run ${first!.id}, which finished partial`);
        expect(captured.err).not.toContain("Continuing run");
      }),
    );

    // The steps are run later: they need the key this attempt used, not the
    // first one's `.env`, which may not be there.
    it.effect("a continue records its own key source, which its next steps carry", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const t = setup({ stub: { failing: new Set(["u2"]) } });
        yield* t.run(baseOptions);
        const [first] = t.runsIn();
        t.writeRunRecord(first!.id, { ...first!, target: { ...first!.target, keySource: ".env" } });

        captured.clear();
        yield* t.run(baseOptions);

        expect(t.readRunRecord(first!.id).target.keySource).toBe("--secret-key");
        expect(Bun.stripANSI(captured.err)).toContain("--secret-key <key> --yes` to retry them");
      }),
    );

    // The run stays under the first attempt's stand-in, which no `--instance`
    // resolves, and a bare `--app` resolves development: the key reaches it.
    it.effect("a stand-in run continued with --app carries the key, not a bare --app", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const PLAPI_URL = "https://plapi.test";
        const application = (request: RecordedRequest) =>
          new URL(request.url).origin === PLAPI_URL
            ? jsonResponse({
                application_id: "app_1",
                name: "My App",
                instances: [
                  {
                    instance_id: "ins_dev",
                    environment_type: "development",
                    publishable_key: "pk_test_x",
                    secret_key: "sk_test_dev",
                  },
                  {
                    instance_id: "ins_1",
                    environment_type: "production",
                    publishable_key: "pk_live_x",
                    secret_key: "sk_live_x",
                  },
                ],
              })
            : undefined;
        const instanceDown = (request: RecordedRequest) =>
          new URL(request.url).pathname === "/v1/instance"
            ? new Response("nope", { status: 500 })
            : application(request);
        const t = setup({
          stub: { failing: new Set(["u2"]), override: instanceDown },
          env: { CLERK_PLATFORM_API_KEY: "ak_x", CLERK_PLATFORM_API_URL: PLAPI_URL },
        });
        yield* t.run({ ...baseOptions, secretKey: "sk_live_x" });
        const [first] = t.runsIn();

        captured.clear();
        t.stubClerk({ failing: new Set(["u2"]), override: application });
        yield* t.run({
          source: "clerk",
          input: "export.json",
          yes: true,
          app: "app_1",
          instance: "prod",
        });

        expect(t.runsIn()).toHaveLength(1);
        expect(t.readRunRecord(first!.id).target.keySource).toBe("--app");
        const err = Bun.stripANSI(captured.err);
        expect(err).toContain("--secret-key <key> --yes` to retry them");
        expect(err).not.toContain("--app app_1");
      }),
    );

    // Created, but its second email never attached: the run is partial, and
    // the import says so and offers the continue that attaches it.
    it.effect("an attach with no answer is reported, with the continue", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const t = setup({
          exported: [
            { id: "u1", primary_email_address: "a@x.dev", unverified_email_addresses: "b@x.dev" },
          ],
          stub: { override: emailsDown },
        });

        yield* t.run(baseOptions);

        expect(t.runsIn()[0]).toMatchObject({ status: "partial", counts: { pending: 1 } });
        const err = Bun.stripANSI(captured.err);
        expect(err).toContain("Identifiers left to attach: 1 user");
        expect(err).toContain("--secret-key <key> --yes` to retry them");

        // Without --yes, the consent names the attach, not just "0 users".
        t.stubClerk();
        const exit = yield* t.run({ ...baseOptions, yes: false });
        expect(errorOf(exit).message).toContain(
          "will create 0 users, attach identifiers to 1 user.",
        );

        // The --json refusal counts them too, as it counts --require-password's.
        captured.clear();
        yield* t.run({ ...baseOptions, yes: false, json: true });
        expect(JSON.parse(captured.out)).toMatchObject({ consent: "required", attachOnly: 1 });
      }),
    );

    // u1 created with its second email left to attach, u2 refused: the
    // continue creates one user and only attaches to the other.
    const partialRun = (captured: CapturedOutput) =>
      Effect.gen(function* () {
        const t = setup({
          exported: [
            { id: "u1", primary_email_address: "a@x.dev", unverified_email_addresses: "b@x.dev" },
            { id: "u2", primary_email_address: "c@x.dev" },
          ],
          stub: { failing: new Set(["u2"]), override: emailsDown },
        });
        yield* t.run(baseOptions);
        captured.clear();
        t.stubClerk();
        return t;
      });

    it.effect("a continue counts a user it only attaches to apart from the ones it creates", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const t = yield* partialRun(captured);

        yield* t.run(baseOptions);

        const err = Bun.stripANSI(captured.err);
        expect(err).toContain("1 user already imported gets the identifiers left to attach.");
        expect(err).not.toContain("left alone");
        expect(err).toContain("Imported: 1");
        expect(err).toContain("Finished attaching: 1");
        expect(err).not.toContain("Identifiers left to attach");
      }),
    );

    // Still pending after the continue: nothing finished, and the summary
    // says what's left instead.
    it.effect("a continue doesn't count an attach that fails again as finished", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const t = yield* partialRun(captured);
        t.stubClerk({ override: emailsDown });

        yield* t.run(baseOptions);

        const err = Bun.stripANSI(captured.err);
        expect(err).not.toContain("Finished attaching");
        expect(err).toContain("Identifiers left to attach: 1 user");
      }),
    );

    // Refused, not attached: nothing is pending, but nothing finished either.
    it.effect("a continue doesn't count an attach Clerk refuses as finished", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const t = yield* partialRun(captured);
        t.stubClerk({
          override: emailsAnswer(() =>
            jsonResponse(
              { errors: [{ code: "form_identifier_exists", message: "That email is taken." }] },
              422,
            ),
          ),
        });

        yield* t.run(baseOptions);

        expect(Bun.stripANSI(captured.err)).not.toContain("Finished attaching");
      }),
    );

    it.effect("a continue puts a user it only attaches to under result.attached in --json", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const t = yield* partialRun(captured);

        yield* t.run({ ...baseOptions, json: true });

        expect(JSON.parse(captured.out).result).toMatchObject({ created: 1, attached: 1 });
      }),
    );

    // A skip the checks named a fix for imports once the setting changes: the
    // import offers the same continue `runs <id>` does, and it finishes the run.
    it.effect("a run left partial only by skips offers the continue, which finishes it", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const settings = (required: boolean) => ({
          attributes: { email_address: { enabled: true, required } },
          enterprise_sso: { enabled: true },
        });
        const t = setup({
          stub: { settings: settings(true) },
          exported: [
            { id: "u1", primary_email_address: "a@x.dev" },
            { id: "u2", unverified_email_addresses: "b@x.dev" },
          ],
        });
        yield* t.run({ ...baseOptions, allowPartial: true });
        const [first] = t.runsIn();
        expect(first).toMatchObject({ status: "partial", counts: { created: 1, skipped: 1 } });
        expect(Bun.stripANSI(captured.err)).toContain("--secret-key <key> --yes` to retry them");

        t.clearRequests();
        t.stubClerk({ settings: settings(false) });
        yield* t.run({ ...baseOptions, allowPartial: true });

        expect(t.created()).toEqual(["u2"]);
        expect(t.readRunRecord(first!.id).status).toBe("complete");
      }),
    );

    it.effect("a partial run retries only the users that did not make it, in the same run", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const t = setup({ stub: { failing: new Set(["u2"]) } });
        yield* t.run(baseOptions);
        const [first] = t.runsIn();

        t.clearRequests();
        t.stubClerk();
        yield* t.run(baseOptions);

        expect(t.created()).toEqual(["u2"]);
        expect(captured.err).toContain(`Continuing run ${first!.id}, which finished partial`);
        const runs = t.runsIn();
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({
          id: first!.id,
          status: "complete",
          counts: { created: 2 },
        });
      }),
    );

    /** A run whose u2 was refused, rewritten as one a crash stopped: no finish time. */
    const interruptedRun = (
      captured: CapturedOutput,
      exported: unknown = export2,
      line?: Record<string, unknown>,
    ) =>
      Effect.gen(function* () {
        const t = setup({ exported, stub: { failing: new Set(["u2"]) } });
        yield* t.run(baseOptions);
        const [first] = t.runsIn();
        if (line) t.appendUserLine(first!.id, line);
        const { finishedAt: _finishedAt, ...record } = t.readRunRecord(first!.id);
        t.writeRunRecord(first!.id, record);
        t.clearRequests();
        captured.clear();
        return { t, id: first!.id };
      });

    /** The instance holds u2, created by run `id`. */
    const adopting = (id: string): Stub => ({
      existing: [
        { id: "user_found", external_id: "u2", private_metadata: { clerkMigrateRun: id } },
      ],
    });

    it.effect("an interrupted run skips the users it already created", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { t } = yield* interruptedRun(captured);

        t.stubClerk();
        yield* t.run(baseOptions);

        expect(t.created()).toEqual(["u2"]);
        expect(captured.err).toContain("which was interrupted");
      }),
    );

    // The create went out and the run stopped before the answer came back.
    it.effect("an interrupted run adopts a user Clerk created with no ID on record", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { t, id } = yield* interruptedRun(captured, export2, {
          sourceId: "u2",
          status: "creating",
        });

        t.stubClerk(adopting(id));
        yield* t.run(baseOptions);

        expect(t.created()).toEqual([]);
        expect(captured.err).toContain(
          "1 user whose create was cut off is already in the instance",
        );
        expect(t.latestLines(id).get("u2")).toMatchObject({
          status: "created",
          clerkId: "user_found",
        });
        expect(t.readRunRecord(id).status).toBe("complete");
      }),
    );

    // The `creating` line records what the create did; a continued run reads it
    // back rather than guessing from this run's flags.
    it.effect(
      "an adopted user whose create reserved its unverified email gets no attach for it",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          const { t, id } = yield* interruptedRun(
            captured,
            [
              { id: "u1", primary_email_address: "a@x.dev" },
              { id: "u2", primary_email_address: "b@x.dev", unverified_email_addresses: "c@x.dev" },
            ],
            { sourceId: "u2", status: "creating", reserved: true },
          );

          t.stubClerk(adopting(id));
          yield* t.run(baseOptions);

          expect(t.created()).toEqual([]);
          expect(t.requests().filter((r) => r.url.endsWith("/v1/email_addresses"))).toEqual([]);
          expect(t.latestLines(id).get("u2")).toMatchObject({
            status: "created",
            clerkId: "user_found",
          });
        }),
    );

    // The retry after a refused phone sent without the reserved phones, and was
    // cut off: they are attached, the reserved email isn't sent again.
    it.effect("an adopted user gets the reserved phones its cut-off retry left out", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { t, id } = yield* interruptedRun(
          captured,
          [
            { id: "u1", primary_email_address: "a@x.dev" },
            {
              id: "u2",
              primary_email_address: "b@x.dev",
              unverified_email_addresses: "c@x.dev",
              unverified_phone_numbers: "+31612345678",
            },
          ],
          {
            sourceId: "u2",
            status: "creating",
            reserved: true,
            pending: [{ kind: "phone", value: "+31612345678", verified: false }],
          },
        );

        t.stubClerk(adopting(id));
        yield* t.run(baseOptions);

        expect(t.created()).toEqual([]);
        expect(t.requests().filter((r) => r.url.endsWith("/v1/email_addresses"))).toEqual([]);
        expect(
          t
            .requests()
            .filter((r) => r.url.endsWith("/v1/phone_numbers"))
            .map(bodyOf),
        ).toEqual([
          { user_id: "user_found", phone_number: "+31612345678", primary: false, verified: false },
        ]);
      }),
    );

    // The retry without a refused phone was cut off: the continue that adopts
    // the user reads the reason from that `creating` line, and still warns.
    it.effect("an adopted user keeps the phone its cut-off retry went without", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const reason = "Phone numbers from this country (Netherlands) are currently not supported.";
        const { t, id } = yield* interruptedRun(
          captured,
          [
            { id: "u1", primary_email_address: "a@x.dev" },
            { id: "u2", primary_email_address: "b@x.dev", primary_phone_number: "+31612345678" },
          ],
          { sourceId: "u2", status: "creating", phoneRefused: reason },
        );

        t.stubClerk(adopting(id));
        yield* t.run(baseOptions);

        expect(t.created()).toEqual([]);
        expect(t.latestLines(id).get("u2")).toMatchObject({
          status: "created",
          clerkId: "user_found",
          phoneRefused: reason,
        });
        expect(Bun.stripANSI(captured.err)).toContain(
          `Imported without their phone:\n  1 user: ${reason}`,
        );
      }),
    );
  });
});
