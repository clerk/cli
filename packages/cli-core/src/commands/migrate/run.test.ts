import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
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
import { importFlags } from "./lib/carry-flags.ts";
import type { RunRecord, UserLine } from "./lib/run-store.ts";
import {
  explainErrors,
  migrateImportProgram,
  type MigrateRunOptions,
  validateRunOptions,
} from "./run.ts";
import { type DriveOptions, drive } from "./test-helpers.ts";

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

const quotaReached = () =>
  jsonResponse(
    {
      errors: [
        {
          code: "user_quota_exceeded",
          message: "user quota exceeded",
          long_message: "You have reached your limit of 100 users.",
        },
      ],
    },
    403,
  );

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

/** The exit code a run that succeeded leaves the process with. */
const exitCodeOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isFailure(exit)) return errorOf(exit).exitCode;
  return (exit.value as { exitCode?: number } | undefined)?.exitCode ?? 0;
};

describe("validateRunOptions", () => {
  const validate = (options: MigrateRunOptions) =>
    drive(
      validateRunOptions(options, CWD),
      fakePlatform({
        env: { CLERK_CONFIG_DIR: CONFIG_DIR },
        files: { [`${CWD}/users.json`]: "[]" },
        spawn: notARepo,
      }).layer,
    );

  it.effect("accepts a source and an existing JSON file", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* validate({ source: "clerk", file: "users.json" });
      expect(Exit.isSuccess(exit) && exit.value).toEqual({ source: "clerk", file: "users.json" });
    }),
  );

  // Unreachable through the import, which asks for the file or names it
  // first; checked here, as main checks it.
  it.effect("rejects no file", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const error = errorOf(yield* validate({ source: "clerk" }));
      expect(error.message).toMatch(/Missing the file to import/);
      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
    }),
  );
});

describe("validateRunOptions, through the import", () => {
  it.effect.each([
    ["no source", { input: "export.json" }, /Missing --source/],
    ["a missing file", { source: "clerk", input: "nope.json" }, /File not found: nope.json/],
    ["an unsupported extension", { source: "clerk", input: "users.txt" }, /Unsupported file type/],
  ] as const)("rejects %s", ([_label, options, message]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup({ files: { [`${CWD}/users.txt`]: "" } });

      const exit = yield* run({ ...options, yes: true, secretKey: "sk_test_x" });

      expect(errorOf(exit).message).toMatch(message);
      expect(platform.requests).toHaveLength(0);
    }),
  );

  it.effect("names the valid sources when one is missing", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* setup().run({ input: "export.json", secretKey: "sk_test_x" });
      expect(errorOf(exit).message).toMatch(/clerk/);
    }),
  );
});

describe("migrate import", () => {
  it.effect("refuses before anything else when nobody is signed in", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup();

      const exit = yield* run({ source: "clerk", input: "export.json", yes: true });

      expect(errorOf(exit).message).toMatch(/Not logged in/);
      expect(errorOf(exit).examples?.[0]?.command).toBe("clerk auth login");
      expect(platform.requests).toHaveLength(0);
    }),
  );

  // --app needs an account to resolve its key, unlike --secret-key.
  it.effect("refuses an --app import when nobody is signed in", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup();

      const exit = yield* run({ source: "clerk", input: "export.json", yes: true, app: "app_123" });

      expect(errorOf(exit).message).toMatch(/Not logged in/);
      expect(platform.requests).toHaveLength(0);
    }),
  );

  // resolveBapiSecretKey takes --app over the exported key, so the sign-in is
  // still needed: without it the Platform API call fails instead.
  it.effect(
    "refuses an --app import when nobody is signed in, even with CLERK_SECRET_KEY set",
    () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform } = setup({ env: { CLERK_SECRET_KEY: "sk_test_x" } });

        const exit = yield* run({
          source: "clerk",
          input: "export.json",
          yes: true,
          app: "app_123",
        });

        expect(errorOf(exit).message).toMatch(/Not logged in/);
        expect(platform.requests).toHaveLength(0);
      }),
  );

  it.effect("an exported CLERK_SECRET_KEY needs no sign-in", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, created } = setup({ env: { CLERK_SECRET_KEY: "sk_test_x" } });

      yield* run({ source: "clerk", input: "export.json", yes: true });

      expect(created()).toEqual(["u1", "u2"]);
    }),
  );

  it.effect("imports every user in the file end to end", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, created } = setup();

      expect(exitCodeOf(yield* run(baseOptions))).toBe(0);

      expect(created()).toEqual(["u1", "u2"]);
      expect(captured.err).toContain("Imported:");
    }),
  );

  it.effect("prints the target first", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* setup().run(baseOptions);
      expect(captured.err).toContain("Target: development instance ins_1");
      expect(captured.err.indexOf("Target:")).toBeLessThan(captured.err.indexOf("Checks"));
    }),
  );

  it.effect("records the run in the project's run store", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, runsIn, latestLines } = setup();

      yield* run(baseOptions);

      const [record, ...rest] = runsIn();
      expect(rest).toHaveLength(0);
      expect(record).toMatchObject({
        kind: "import",
        status: "complete",
        source: "clerk",
        counts: { total: 2, created: 2 },
        target: { keySource: "--secret-key", instanceType: "dev", instanceId: "ins_1" },
      });
      expect(record?.file?.path).toBe(EXPORT_PATH);
      expect(record?.file?.sha256).toMatch(/^[0-9a-f]{64}$/);

      const lines = [...latestLines(record!.id).values()];
      expect(lines.map((line) => [line.sourceId, line.status, line.clerkId])).toEqual([
        ["u1", "created", "user_u1"],
        ["u2", "created", "user_u2"],
      ]);
    }),
  );

  it.effect("gitignores the project's .clerk folder before writing a run", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup();
      yield* run(baseOptions);
      expect(platform.files[`${CWD}/.gitignore`]).toContain(".clerk/");
    }),
  );

  it.effect("leaves .gitignore alone when the import is refused for lack of consent", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup();

      yield* run({ ...baseOptions, yes: false });

      expect(platform.files[`${CWD}/.gitignore`]).toBeUndefined();
    }),
  );

  it.effect("--runs-dir puts the run somewhere else", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, runsIn } = setup();
      yield* run({ ...baseOptions, runsDir: "elsewhere" });
      expect(runsIn(`${CWD}/elsewhere`)).toHaveLength(1);
      expect(runsIn()).toHaveLength(0);
    }),
  );

  it.effect("CLERK_MIGRATE_DIR puts the run somewhere else", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, runsIn } = setup({ env: { CLERK_MIGRATE_DIR: "/runs" } });
      yield* run(baseOptions);
      expect(runsIn("/runs")).toHaveLength(1);
    }),
  );

  it.effect("--require-password leaves out the users without one", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, created, runsIn, latestLines } = setup();

      yield* run({ ...baseOptions, requirePassword: true });

      expect(created()).toEqual(["u1"]);
      expect(captured.err).toContain("leaving out 1 user without a password");
      const [record] = runsIn();
      expect(latestLines(record!.id).get("u2")).toMatchObject({
        status: "skipped",
        reason: "no password (--require-password)",
        code: "no_password",
      });
      expect(record?.status).toBe("partial");
      // So a continue would still leave them out.
      expect(importFlags(record?.flags ?? {})).toEqual(["--require-password"]);
      // ...which is why none is offered: following it would print it again.
      const err = Bun.stripANSI(captured.err);
      expect(err).not.toContain("to retry them");
      expect(err).toContain("to see what happened to each user");
    }),
  );

  // They never reach the checks, so the preview has to count them itself.
  it.effect("--require-password counts the users it left out in the --json preview", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* setup().run({ ...baseOptions, requirePassword: true, dryRun: true, json: true });

      expect(JSON.parse(captured.out)).toMatchObject({
        dryRun: true,
        withoutPassword: 1,
        checks: { total: 1 },
      });
    }),
  );

  it.effect("rejects a user with an unrecognized hasher, naming it", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, created } = setup({
        exported: [
          {
            id: "u1",
            primary_email_address: "a@x.dev",
            password_digest: "d",
            password_hasher: "rot13",
          },
        ],
      });

      const error = errorOf(yield* run(baseOptions));
      expect(error.message).toContain("1 user would be rejected, so nothing was imported");
      expect(captured.err).toContain('Unknown password hasher "rot13"');
      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(created()).toHaveLength(0);
    }),
  );

  it.effect("names a file that is not valid JSON", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const error = errorOf(yield* setup({ exported: "[{" }).run(baseOptions));
      expect(error.message).toContain(`${EXPORT_PATH} is not valid JSON`);
    }),
  );

  it.effect("exits 1 when some users failed", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, runsIn } = setup({ stub: { failing: new Set(["u2"]) } });

      expect(exitCodeOf(yield* run(baseOptions))).toBe(1);
      expect(runsIn()[0]).toMatchObject({ status: "partial", counts: { failed: 1 } });
    }),
  );

  describe("without a file or a source, where nobody can be asked", () => {
    it.effect("names what to pass rather than prompting for the file", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform } = setup();

        const exit = yield* run({ source: "clerk", yes: true, secretKey: "sk_test_x" });

        expect(errorOf(exit).message).toMatch(
          /needs the file to import, or the export run that wrote it, and cannot prompt here/,
        );
        expect(platform.requests).toHaveLength(0);
      }),
    );

    it.effect("asks for --source when the file does not name its own", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const exit = yield* setup().run({
          input: "export.json",
          yes: true,
          secretKey: "sk_test_x",
        });
        expect(errorOf(exit).message).toMatch(/Missing --source/);
      }),
    );
  });

  describe("checks", () => {
    it.effect("a reject stops the import, with the command that imports the rest", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, created, runsIn } = setup({ exported: [...export2, { id: "u3" }] });

        const error = errorOf(yield* run(baseOptions));

        expect(error.exitCode).toBe(EXIT_CODE.USAGE);
        expect(error.message).toContain("1 user would be rejected, so nothing was imported");
        // An agent reading only the error learns why.
        expect(error.message).toMatch(/nothing was imported\. Reason: .+\. Fix them/);
        expect(error.examples?.[0]?.command).toContain("--allow-partial --yes");
        expect(created()).toHaveLength(0);
        expect(runsIn()).toHaveLength(0);
      }),
    );

    it.effect("with several reasons, names the most common and points --json at the rest", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run } = setup({
          exported: [
            ...export2,
            { id: "u3" },
            { id: "u4" },
            {
              id: "u5",
              primary_email_address: "e@x.dev",
              password_digest: "d",
              password_hasher: "rot13",
            },
          ],
        });

        const error = errorOf(yield* run({ ...baseOptions, json: true }));

        expect(error.message).toContain("3 users would be rejected, so nothing was imported");
        expect(error.message).toMatch(/Most common reason \(2\): .+; and 1 other reason\./);
        expect(error.message).toContain("See `checks.rejects` for each user.");
      }),
    );

    // "will create 0 users" hides that the run records the rest as skipped.
    it.effect("--allow-partial without --yes names the users it would skip", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const exit = yield* setup({ exported: [{ id: "u3" }] }).run({
          ...baseOptions,
          allowPartial: true,
          yes: false,
        });

        expect(errorOf(exit).message).toContain(
          "will create 0 users and skip 1 user. Pass --yes to confirm.",
        );
      }),
    );

    it.effect("--allow-partial imports the rest and records each reject as skipped", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, created, runsIn, latestLines } = setup({
          exported: [...export2, { id: "u3" }],
        });

        const exit = yield* run({ ...baseOptions, allowPartial: true });

        expect(created()).toEqual(["u1", "u2"]);
        const [record] = runsIn();
        expect(record).toMatchObject({ status: "partial", counts: { created: 2, skipped: 1 } });
        expect(latestLines(record!.id).get("u3")).toMatchObject({
          status: "skipped",
          reason: expect.stringContaining("invalid:"),
        });
        // The operator accepted the skips; only a failed user exits 1.
        expect(exitCodeOf(exit)).toBe(0);
      }),
    );

    it.effect("--dry-run writes nothing, and exits 2 when the import would be refused", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, created, runsIn } = setup({ exported: [...export2, { id: "u3" }] });

        const exit = yield* run({ ...baseOptions, dryRun: true });

        expect(created()).toHaveLength(0);
        expect(runsIn()).toHaveLength(0);
        expect(captured.err).toContain("Dry run: nothing was written.");
        // Said in words, not only by the exit code.
        expect(Bun.stripANSI(captured.err)).toContain(
          "The import would refuse: 1 user would be rejected. Fix them, or pass --allow-partial to import the rest and record them as skipped.",
        );
        expect(exitCodeOf(exit)).toBe(2);
      }),
    );

    // The real run's next step: printed by the frame for a person, and
    // straight to the log for an agent, whose frame drops it.
    it.effect.each(["human", "agent"] as const)(
      "a refused --dry-run gives the --allow-partial command (%s)",
      (mode) =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          yield* setup({ exported: [...export2, { id: "u3" }] }).run(
            { ...baseOptions, dryRun: true },
            { mode },
          );

          expect(Bun.stripANSI(captured.err)).toMatch(/→ .*--allow-partial --yes/);
        }),
    );

    it.effect("--dry-run --json says the import would be refused", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* setup({ exported: [...export2, { id: "u3" }] }).run({
          ...baseOptions,
          dryRun: true,
          json: true,
        });

        // The real run's advice and commands, for an agent to act on.
        expect(JSON.parse(captured.out)).toMatchObject({
          dryRun: true,
          refused: true,
          advice:
            "Fix them, or pass --allow-partial to import the rest and record them as skipped.",
          steps: [
            {
              command: expect.stringContaining("--allow-partial --yes"),
              description: "Import the users that pass",
            },
          ],
        });
      }),
    );

    it.effect("--dry-run exits 0 when nothing would be rejected", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, created } = setup();

        expect(exitCodeOf(yield* run({ ...baseOptions, dryRun: true }))).toBe(0);
        expect(created()).toHaveLength(0);
      }),
    );

    it.effect(
      "a user whose only email is unverified is rejected where email is required, with a fix",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          const { run } = setup({
            stub: {
              settings: {
                attributes: { email_address: { enabled: true, required: true } },
                // A way in besides a password, so users without one import.
                enterprise_sso: { enabled: true },
              },
            },
            exported: [
              { id: "u1", primary_email_address: "a@x.dev" },
              { id: "u2", unverified_email_addresses: "b@x.dev" },
            ],
          });

          yield* run({ ...baseOptions, dryRun: true });

          expect(captured.err).toContain(
            "only has an unverified email, and this instance requires an email (--reserve-unverified imports it reserved: usable for sign-in, though the auth platform never verified it)",
          );
          expect(captured.err).toContain(
            `clerk config patch --app APP_ID --instance ins_1 --json '{"auth_email":{"required_for_sign_up":false}}'`,
          );
          // A key names no app, so the placeholder is explained.
          expect(Bun.stripANSI(captured.err)).toContain(
            "Replace APP_ID with the app's ID: `clerk apps list` shows it.",
          );

          captured.clear();
          yield* run({ ...baseOptions, dryRun: true, json: true });
          expect(JSON.parse(captured.out)).toMatchObject({
            checks: { placeholders: { APP_ID: "the app's ID: `clerk apps list` shows it" } },
          });
        }),
    );

    it.effect(
      "with --reserve-unverified, an unverified-only user is neither rejected nor a fix",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          const exit = yield* setup({
            stub: {
              settings: {
                attributes: { email_address: { enabled: true, required: true } },
                // A way in besides a password, so users without one import.
                enterprise_sso: { enabled: true },
              },
            },
            exported: [
              { id: "u1", primary_email_address: "a@x.dev" },
              { id: "u2", unverified_email_addresses: "b@x.dev" },
            ],
          }).run({ ...baseOptions, dryRun: true, reserveUnverified: true });

          expect(captured.err).not.toContain("only has an unverified email");
          expect(captured.err).not.toContain("required_for_sign_up");
          expect(exitCodeOf(exit)).toBe(0);
        }),
    );

    it.effect(
      "legal consent: refused without --skip-legal-checks, sent with skip_legal_checks with it",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          const stub: Stub = {
            settings: {
              attributes: { email_address: { enabled: true } },
              sign_up: { legal_consent_enabled: true },
              // A way in besides a password, so users without one import.
              enterprise_sso: { enabled: true },
            },
          };
          const refused = setup({ stub });
          const error = errorOf(yield* refused.run(baseOptions));
          expect(error.exitCode).toBe(EXIT_CODE.USAGE);
          expect(captured.err).toContain("no legal acceptance on record");
          expect(refused.created()).toEqual([]);

          const allowed = setup({ stub });
          yield* allowed.run({ ...baseOptions, skipLegalChecks: true });
          const bodies = allowed.platform.requests
            .filter((r) => r.method === "POST" && r.url.endsWith("/v1/users"))
            .map((r) => JSON.parse(r.body) as unknown);
          expect(bodies).toEqual([
            expect.objectContaining({ external_id: "u1", skip_legal_checks: true }),
            expect.objectContaining({ external_id: "u2", skip_legal_checks: true }),
          ]);
        }),
    );

    it.effect("a user already in the instance is rejected", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* setup({
          stub: { existing: [{ id: "user_old", email_addresses: [{ email_address: "b@x.dev" }] }] },
        }).run({ ...baseOptions, dryRun: true });

        expect(captured.err).toContain("email is already used by a user in the instance");
        expect(Bun.stripANSI(captured.err)).toContain("u2");
      }),
    );

    it.effect(
      "the dev quota rejects users past the headroom; --allow-partial imports up to it",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const refused = setup({ stub: { count: 99 } });
          expect(exitCodeOf(yield* refused.run(baseOptions))).toBe(EXIT_CODE.USAGE);
          expect(refused.created()).toHaveLength(0);

          const partial = setup({ stub: { count: 99 } });
          yield* partial.run({ ...baseOptions, allowPartial: true });
          expect(partial.created()).toEqual(["u1"]);
          const [record] = partial.runsIn();
          expect(partial.latestLines(record!.id).get("u2")?.reason).toContain("100-user limit");
        }),
    );

    // Clerk enforces the limit it reports, so it binds a production key too,
    // and the count is read to measure the headroom against it.
    it.effect(
      "holds the import to the limit the instance reports, and says where it came from",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          const { run, platform } = setup({ stub: { count: 1, maxAllowedUsers: 2 } });

          yield* run({ ...baseOptions, secretKey: "sk_live_x", dryRun: true, json: true });

          expect(JSON.parse(captured.out)).toMatchObject({
            checks: {
              quota: { existing: 1, limit: 2, limitSource: "instance", headroom: 1, over: 1 },
            },
          });
          expect(platform.requests.some((r) => r.url.endsWith("/v1/users/count"))).toBe(true);
        }),
    );

    it.effect("supabase users whose only provider is disabled are rejected", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* setup({
          stub: {
            settings: {
              attributes: { email_address: { enabled: true } },
              social: { oauth_google: { enabled: true } },
              // A way in besides a password, so users without one import.
              enterprise_sso: { enabled: true },
            },
          },
          exported: [
            {
              id: "sb1",
              email: "a@x.dev",
              email_confirmed_at: "2024-01-01 00:00:00+00",
              raw_app_meta_data: '{"providers":["discord"]}',
            },
            {
              id: "sb2",
              email: "b@x.dev",
              email_confirmed_at: "2024-01-01 00:00:00+00",
              raw_app_meta_data: '{"providers":["email","discord"]}',
            },
          ],
        }).run({ ...baseOptions, source: "supabase", dryRun: true });

        expect(captured.err).toContain("only signs in with Discord, which is not enabled in Clerk");
        expect(captured.err).toContain(
          "1 user signed in with Discord, which is not enabled in Clerk",
        );
      }),
    );

    it.effect("imports the rest past a user the source skips, and records the skip", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, created, runsIn, latestLines } = setup({
          exported: [
            { id: "sb1", email: "a@x.dev", email_confirmed_at: "2024-01-01 00:00:00+00" },
            {
              id: "sb2",
              email: "b@x.dev",
              email_confirmed_at: "2024-01-01 00:00:00+00",
              deleted_at: "2026-01-01 00:00:00+00",
            },
          ],
        });

        const exit = yield* run({ ...baseOptions, source: "supabase", json: true });

        expect(created()).toEqual(["sb1"]);
        const out = JSON.parse(captured.out);
        expect(out.checks.rejects).toEqual([]);
        expect(out.checks.skipped).toEqual([
          { sourceId: "sb2", reason: "deleted in Supabase", inFile: true },
        ]);
        expect(out.result.skipped).toBe(1);
        const [record] = runsIn();
        expect(latestLines(record!.id).get("sb2")).toMatchObject({
          status: "skipped",
          reason: "deleted in Supabase",
          code: "source_skip",
        });
        // Everyone meant to come across did: nothing makes the run partial.
        expect(record?.status).toBe("complete");
        expect(exitCodeOf(exit)).toBe(0);

        // So the same import again has nothing to continue.
        captured.clear();
        yield* run({ ...baseOptions, source: "supabase", json: true });
        expect(JSON.parse(captured.out)).toMatchObject({ alreadyImported: true });
        expect(created()).toEqual(["sb1"]);
      }),
    );

    it.effect("names the fields Clerk won't store", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* setup({
          exported: export2.map((user) => ({ ...user, department: "Sales" })),
        }).run({ ...baseOptions, dryRun: true });

        expect(captured.err).toContain("Clerk won't store: department (2 users)");
      }),
    );
  });

  describe("consent", () => {
    it.effect(
      "without --yes where nobody can be asked: the preview, then exit 2 with the command",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          const { run, created } = setup();

          const error = errorOf(yield* run({ ...baseOptions, yes: false }));

          expect(error.exitCode).toBe(EXIT_CODE.USAGE);
          expect(error.message).toContain(". Pass --yes to confirm");
          expect(error.examples?.[0]?.command).toBe(
            "clerk migrate import export.json --source clerk --secret-key <key> --yes",
          );
          expect(captured.err).toContain("Checks");
          expect(created()).toHaveLength(0);
        }),
    );

    it.effect("--json --yes returns { target, run, checks, result }", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* setup().run({ ...baseOptions, json: true });

        expect(JSON.parse(captured.out)).toMatchObject({
          target: { instanceId: "ins_1" },
          run: { kind: "import", status: "complete" },
          checks: { total: 2, importable: 2, rejects: [] },
          result: { created: 2, failed: 0, skipped: 0 },
        });
      }),
    );

    // An agent reads stderr as text.
    it.effect("--json leaves colour codes out of stderr", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* setup().run({ ...baseOptions, json: true });
        expect(captured.err).not.toContain("\x1b[");
      }),
    );

    it.effect("--json without --yes returns the preview with consent required, and exits 2", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, created } = setup();

        expect(exitCodeOf(yield* run({ ...baseOptions, yes: false, json: true }))).toBe(
          EXIT_CODE.USAGE,
        );
        expect(JSON.parse(captured.out)).toMatchObject({
          consent: "required",
          checks: { importable: 2 },
        });
        expect(created()).toHaveLength(0);
      }),
    );
  });

  // The two `--json` outcomes that stop before a run exists: each says why,
  // with `run: null`.
  describe("--json, stopped before any run", () => {
    it.effect("a refused import reports refused, and exits 2", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, created } = setup({ exported: [...export2, { id: "u3" }] });
        expect(exitCodeOf(yield* run({ ...baseOptions, json: true }))).toBe(EXIT_CODE.USAGE);
        // The dry run's advice and commands, on stdout for an agent to act on.
        expect(JSON.parse(captured.out)).toMatchObject({
          run: null,
          refused: true,
          advice:
            "Fix them, or pass --allow-partial to import the rest and record them as skipped.",
          steps: [{ command: expect.stringContaining("--allow-partial --yes") }],
        });
        expect(created()).toHaveLength(0);
      }),
    );

    it.effect("a file with nobody to import reports nothingToImport", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, created } = setup({ exported: [] });
        yield* run({ ...baseOptions, json: true });
        expect(JSON.parse(captured.out)).toMatchObject({ run: null, nothingToImport: true });
        expect(created()).toHaveLength(0);
      }),
    );
  });

  describe("pacing", () => {
    // Development's documented limit is 10 creates a second; with one slot,
    // each create waits its turn on the clock.
    it.effect("paces creates to the instance's rate limit", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const sentAt: number[] = [];
        const { run } = setup({
          exported: Array.from({ length: 4 }, (_, i) => ({
            id: `u${i}`,
            primary_email_address: `u${i}@x.dev`,
          })),
          env: { CLERK_MIGRATE_CONCURRENCY_LIMIT: "1" },
          stub: {
            create: () => {
              sentAt.push(sentAt.length);
              return undefined;
            },
          },
        });

        let elapsed = 0;
        const exit = yield* run(baseOptions, {
          during: () =>
            Effect.forever(
              Effect.sleep(10).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    elapsed += 10;
                  }),
                ),
              ),
            ),
        });

        expect(exitCodeOf(exit)).toBe(0);
        expect(sentAt).toHaveLength(4);
        // Four creates at 100ms apart: the last goes out at 300ms, not at once.
        expect(elapsed).toBeGreaterThanOrEqual(300);
      }),
    );

    it.effect("backs off on a 429 and records the retry on the user's line", () =>
      Effect.gen(function* () {
        yield* captureLog;
        let answered = 0;
        const { run, runsIn, latestLines } = setup({
          exported: [export2[0]],
          stub: {
            create: () =>
              answered++ === 0
                ? new Response(JSON.stringify({ errors: [{ code: "x", message: "slow" }] }), {
                    status: 429,
                    headers: { "retry-after": "2" },
                  })
                : undefined,
          },
        });

        expect(exitCodeOf(yield* run(baseOptions))).toBe(0);
        const [record] = runsIn();
        expect(latestLines(record!.id).get("u1")).toMatchObject({
          status: "created",
          error: expect.stringContaining("Rate limit hit (429), retrying in 2s"),
        });
      }),
    );
  });

  describe("stopped part-way", () => {
    /** Interrupts the import, as a Ctrl-C does, once the first create is out. */
    const afterFirstCreate =
      (created: () => string[]): DriveOptions["during"] =>
      (fiber) =>
        Effect.gen(function* () {
          while (created().length === 0) yield* Effect.sleep(1);
          yield* Fiber.interrupt(fiber);
        });

    it.effect("a Ctrl-C after the first create leaves the run unfinished, as interrupted", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, created, runsIn, platform } = setup({
          env: { CLERK_MIGRATE_CONCURRENCY_LIMIT: "1" },
        });

        const exit = yield* run(baseOptions, { during: afterFirstCreate(created) });

        expect(Exit.hasInterrupts(exit)).toBe(true);
        const [record] = runsIn();
        // The run folder is the only record of who was created.
        expect(captured.err).toContain(`Run ${record?.id}: `);
        expect(record?.finishedAt).toBeUndefined();
        expect(platform.files[`${RUNS_DIR}/${record?.id}/lock`]).toBeUndefined();
        // The import's own lock is released too, as main's \`finally\` does.
        expect(
          Object.keys(platform.files).filter((file) => /clerk-migrate-import-/.test(file)),
        ).toEqual([]);
        expect(created()).toHaveLength(1);
      }),
    );

    // As main's thrown abort: the frame closes paused, naming how to go on.
    it.effect("a Ctrl-C closes the frame as paused, telling the user to run it again", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, created } = setup({ env: { CLERK_MIGRATE_CONCURRENCY_LIMIT: "1" } });

        const exit = yield* run(baseOptions, { mode: "human", during: afterFirstCreate(created) });

        expect(Exit.hasInterrupts(exit)).toBe(true);
        const err = Bun.stripANSI(captured.err);
        expect(err).toContain("Paused");
        expect(err).toContain("Run this command again to continue.");
        expect(err).not.toContain("Imported");
      }),
    );

    // There is no continuing yet: a re-run sees the interrupted run's users in
    // the instance, and --allow-partial sends the rest.
    it.effect(
      "after a Ctrl-C, a re-run with --allow-partial sends only the users never created",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const first = setup({ env: { CLERK_MIGRATE_CONCURRENCY_LIMIT: "1" } });
          yield* first.run(baseOptions, { during: afterFirstCreate(first.created) });
          expect(first.created()).toEqual(["u1"]);

          const again = setup({ stub: { existing: [{ id: "user_u1", external_id: "u1" }] } });
          const exit = yield* again.run({ ...baseOptions, allowPartial: true });

          expect(exitCodeOf(exit)).toBe(0);
          expect(again.created()).toEqual(["u2"]);
          const [record] = again.runsIn();
          expect(again.latestLines(record!.id).get("u1")).toMatchObject({
            status: "skipped",
            reason: "already in the instance, with this source ID",
          });
        }),
    );

    it.effect("the user quota leaves the rest not sent, and the run partial", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* setup({
          env: { CLERK_MIGRATE_CONCURRENCY_LIMIT: "1" },
          stub: { create: quotaReached },
        }).run({ ...baseOptions, json: true });

        expect(JSON.parse(captured.out)).toMatchObject({
          run: { status: "partial" },
          result: {
            created: 0,
            failed: 1,
            notSent: 1,
            stopReason: "You have reached your limit of 100 users.",
            // What the human summary adds: an agent reads only this.
            notes: [expect.stringContaining("The user limit is a development-instance quota.")],
          },
        });
      }),
    );

    // In the summary, after the progress bar: printed mid-run, the bar redrew
    // over it.
    it.effect("the summary says why the import stopped", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* setup({
          env: { CLERK_MIGRATE_CONCURRENCY_LIMIT: "1" },
          stub: { create: quotaReached },
        }).run(baseOptions);

        const err = Bun.stripANSI(captured.err);
        expect(err).toContain("Not sent: 1");
        expect(err).toContain(
          "No more users were sent. Once the limit is raised, run the import again to send them.",
        );
      }),
    );
  });

  // An unverified phone attached after the create, refused for its country:
  // the user imports without it, and the summary explains the blocklist.
  describe("an attached phone Clerk refuses for its country", () => {
    const COUNTRY =
      "Phone numbers from this country (France) are currently not supported. For more information, please contact support.";

    const attachRefused = () =>
      setup({
        exported: [
          { id: "u1", primary_email_address: "a@x.dev", unverified_phone_numbers: "+33612345678" },
        ],
        stub: {
          respond: (request, pathname) =>
            request.method === "POST" && pathname === "/v1/phone_numbers"
              ? jsonResponse(
                  {
                    errors: [
                      {
                        code: "unsupported_country_code",
                        message: "unsupported",
                        long_message: COUNTRY,
                      },
                    ],
                  },
                  403,
                )
              : undefined,
        },
      });

    it.effect("adds the SMS note to the summary", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* attachRefused().run(baseOptions);
        const err = Bun.stripANSI(captured.err);
        expect(err).toContain("Failed: 0");
        expect(err).toContain("Imported without an email or phone Clerk refused:");
        expect(err).toContain("Development instances block SMS");
      }),
    );

    it.effect("adds the SMS note to result.notes in --json", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* attachRefused().run({ ...baseOptions, json: true });
        const { result } = JSON.parse(captured.out) as { result: { notes: string[] } };
        expect(result.notes.some((note) => note.includes("Development instances block SMS"))).toBe(
          true,
        );
      }),
    );
  });

  // Created, then an extra email Clerk refused: imported, but without it.
  describe("an email Clerk refuses once the user exists", () => {
    const TAKEN = "That email address is taken. Please try another.";

    const emailRefused = () =>
      setup({
        exported: [
          { id: "u1", primary_email_address: "a@x.dev", unverified_email_addresses: "b@x.dev" },
        ],
        stub: {
          respond: (request, pathname) => {
            if (pathname === "/v1/email_addresses") {
              return jsonResponse(
                {
                  errors: [
                    { code: "form_identifier_exists", message: "taken", long_message: TAKEN },
                  ],
                },
                422,
              );
            }
            // The lookup a taken attach makes: this user holds only its primary.
            if (request.method === "GET" && /^\/v1\/users\/user_[^/]+$/.test(pathname)) {
              return jsonResponse({
                id: pathname.split("/").pop(),
                email_addresses: [{ email_address: "a@x.dev" }],
                phone_numbers: [],
              });
            }
            return undefined;
          },
        },
      });

    it.effect("is counted in the summary", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* emailRefused().run(baseOptions);
        const err = Bun.stripANSI(captured.err);
        expect(err).toContain("Failed: 0");
        expect(err).toContain(
          `Imported without an email or phone Clerk refused:\n  1 user: unverified email: ${TAKEN}`,
        );
      }),
    );

    it.effect("is a warning in --json", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* emailRefused().run({ ...baseOptions, json: true });
        expect(JSON.parse(captured.out)).toMatchObject({
          result: {
            created: 1,
            failed: 0,
            errors: [],
            warnings: [
              {
                warning: `imported without an email or phone Clerk refused: unverified email: ${TAKEN}`,
                count: 1,
              },
            ],
          },
        });
      }),
    );
  });

  describe("a phone Clerk refuses", () => {
    const COUNTRY =
      "Phone numbers from this country (France) are currently not supported. For more information, please contact support.";

    const refusingPhones = () =>
      setup({
        exported: [
          { id: "u1", primary_email_address: "a@x.dev", primary_phone_number: "+33612345678" },
        ],
        stub: {
          create: (body) =>
            body.phone_number
              ? jsonResponse(
                  {
                    errors: [
                      {
                        code: "unsupported_country_code",
                        message: "unsupported",
                        long_message: COUNTRY,
                      },
                    ],
                  },
                  403,
                )
              : undefined,
        },
      });

    // The user imports, so it is no failure, but the phone is gone.
    it.effect("is counted in the summary, with the SMS note", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* refusingPhones().run(baseOptions);
        const err = Bun.stripANSI(captured.err);
        expect(err).toContain("Failed: 0");
        expect(err).toContain(`Imported without their phone:\n  1 user: ${COUNTRY}`);
        expect(err).toContain("Development instances block SMS");
      }),
    );

    it.effect("is a warning in --json", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* refusingPhones().run({ ...baseOptions, json: true });
        expect(JSON.parse(captured.out)).toMatchObject({
          result: {
            created: 1,
            failed: 0,
            errors: [],
            warnings: [{ warning: `imported without their phone: ${COUNTRY}`, count: 1 }],
          },
        });
      }),
    );
  });

  describe("re-running", () => {
    // The second run sees the first run's users in the instance, and refuses
    // until --allow-partial.
    it.effect("a second import of the same file rejects the users the first created", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const again = setup({
          stub: {
            existing: [
              { id: "user_u1", external_id: "u1" },
              { id: "user_u2", external_id: "u2" },
            ],
          },
        });

        expect(exitCodeOf(yield* again.run(baseOptions))).toBe(EXIT_CODE.USAGE);
        expect(captured.err).toContain("already in the instance, with this source ID");
        expect(again.created()).toEqual([]);
        expect(again.runsIn()).toHaveLength(0);
      }),
    );
  });

  describe("per-platform imports", () => {
    /** One realistic record per platform, in that platform's export shape. */
    const PLATFORMS: [string, unknown, string][] = [
      [
        "auth0",
        [
          {
            user_id: "auth0|1",
            email: "a@x.dev",
            email_verified: true,
            given_name: "Ada",
            family_name: "L",
          },
        ],
        "auth0|1",
      ],
      ["authjs", [{ id: "aj1", email: "a@x.dev", email_verified: "2024-01-01T00:00:00Z" }], "aj1"],
      [
        "betterauth",
        [{ user_id: "ba1", email: "a@x.dev", email_verified: true, password_hash: BCRYPT }],
        "ba1",
      ],
      [
        "supabase",
        [
          {
            id: "sb1",
            email: "a@x.dev",
            email_confirmed_at: "2024-06-29 20:25:06+00",
            encrypted_password: BCRYPT,
          },
        ],
        "sb1",
      ],
      ["workos", [{ id: "user_01ABC", email: "a@x.dev", email_verified: true }], "user_01ABC"],
    ];

    it.effect.each(PLATFORMS)(
      "%s transforms, validates and imports its export",
      ([key, records, externalId]) =>
        Effect.gen(function* () {
          yield* captureLog;
          const { run, created, platform } = setup({ exported: records });

          yield* run({ ...baseOptions, source: key });

          expect(created()).toEqual([externalId]);
          // Each export's verified email is the one the create sends.
          const create = platform.requests.find(
            (request) => request.method === "POST" && new URL(request.url).pathname === "/v1/users",
          );
          expect(JSON.parse(create?.body ?? "{}")).toMatchObject({ email_address: ["a@x.dev"] });
        }),
    );

    it.effect("an unknown source fails before signing in", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { secretKey: _key, ...signedOut } = baseOptions;
        const error = errorOf(yield* setup().run({ ...signedOut, source: "nope" }));
        expect(error.message).toContain('Unknown source "nope"');
      }),
    );

    it.effect("an unknown source fails listing the valid keys", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, platform } = setup();
        const error = errorOf(yield* run({ ...baseOptions, source: "nope" }));
        expect(error.exitCode).toBe(EXIT_CODE.USAGE);
        expect(error.message).toContain(
          'Unknown source "nope". Valid sources: clerk, auth0, authjs, betterauth, firebase, supabase, workos.',
        );
        expect(platform.requests).toHaveLength(0);
      }),
    );
  });
});

describe("explainErrors", () => {
  const COUNTRY =
    "Phone numbers from this country (France) are currently not supported. For more information, please contact support.";
  const QUOTA =
    "You have reached your limit of 100 users. If you need more users, please use a Production instance.";

  it("names the development instance as the reason countries are blocked", () => {
    const [note] = explainErrors([COUNTRY], "dev");
    expect(note).toContain("Development instances block SMS to most countries");
    expect(note).toContain("test-emails-and-phones");
  });

  it("sends a production operator to the Dashboard instead of support", () => {
    const [note] = explainErrors([COUNTRY], "prod");
    expect(note).toContain("customization/sms/settings");
    expect(note).not.toContain("Development instances");
  });

  it("explains the user quota only where one applies", () => {
    expect(explainErrors([QUOTA], "dev").join(" ")).toContain("development-instance quota");
    // Production has no such quota by default, and the API's message already
    // names the plan upgrade when a plan sets one.
    expect(explainErrors([QUOTA], "prod")).toEqual([]);
  });

  it("says nothing about errors it does not recognize", () => {
    expect(explainErrors(["Something else went wrong."], "dev")).toEqual([]);
  });
});
