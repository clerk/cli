/**
 * `migrate import` through its sources: a source you wrote (`--source <path>`),
 * each built-in platform's export, and what the import records for telemetry.
 * Custom sources are `import()`ed, so these run on the real disk in a temp dir.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { EXIT_CODE } from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import type { Failure } from "../../startup/failure.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { captureLog } from "../../test/lib/effect.ts";
import type { RunRecord } from "./lib/run-store.ts";
import { keyInstanceId } from "./lib/target.ts";
import { migrateImportProgram, type MigrateRunOptions } from "./run.ts";
import { drive, realFileSystem, customSources, telemetryOf, tempDir } from "./test-helpers.ts";

/** A real-shaped bcrypt digest: the checks reject anything that is not. */
const BCRYPT = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

const BAPI_URL = "https://api.clerk.test";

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
  /** Fails `GET /v1/instance`, so the run stands in for the instance. */
  instanceDown?: boolean;
};

/** A fake Clerk: the instance, its settings, its users, and the writes. */
const fakeClerk =
  (stub: Stub) =>
  (request: RecordedRequest): Response => {
    const url = new URL(request.url);
    const body = request.body ? (JSON.parse(request.body) as Record<string, unknown>) : null;

    if (url.pathname === "/v1/instance") {
      if (stub.instanceDown) return new Response("nope", { status: 500 });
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

/** A reported failure, with the fields any kind may carry readable without narrowing. */
type ReportedFailure = Failure & {
  code?: string | null;
  exitCode?: number;
  examples?: ReadonlyArray<{ command: string; description: string }>;
};

/** What a failed run reports to the global handler. */
const errorOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit)) as ReportedFailure;

const baseOptions: MigrateRunOptions = {
  source: "clerk",
  input: "export.json",
  yes: true,
  secretKey: "sk_test_x",
};

/**
 * An import in a temp dir on the real disk, with `export2` at `export.json`,
 * against a fake Clerk whose answers `stubClerk` swaps.
 */
const setup = Effect.gen(function* () {
  const realFs = realFileSystem();
  const workDir = yield* tempDir("clerk-migrate-sources-");
  const configDir = yield* tempDir("clerk-migrate-sources-config-");
  const runsDir = path.join(workDir, ".clerk", "migrate");
  let stub: Stub = {};
  /** Every request the runs since the last reset sent. */
  const requests: RecordedRequest[] = [];

  /** Runs an import in `workDir` against the fake Clerk as `stub` stands. */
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

  /** Runs an import that should fail, and returns what it reports. */
  const fail = (options: MigrateRunOptions) =>
    Effect.map(run(options), (exit) => {
      expect(Exit.isFailure(exit)).toBe(true);
      return errorOf(exit);
    });

  /** Runs an import in a telemetry context, failing as the global handler would. */
  const send = (options: MigrateRunOptions) =>
    // As the command's adapter does: the run's soft exit becomes the process's.
    telemetryOf("migrate import", run(options), { softExit: true });

  const stubClerk = (next: Stub = {}) => {
    stub = next;
  };

  const readRun = (id: string) =>
    JSON.parse(fs.readFileSync(path.join(runsDir, id, "run.json"), "utf8")) as RunRecord;

  const listRuns = (): RunRecord[] =>
    fs.existsSync(runsDir)
      ? fs
          .readdirSync(runsDir)
          .filter((id) => fs.existsSync(path.join(runsDir, id, "run.json")))
          .map((id) => readRun(id))
          .sort((a, b) => b.id.localeCompare(a.id))
      : [];

  const writeRun = (id: string, record: unknown) =>
    fs.writeFileSync(path.join(runsDir, id, "run.json"), JSON.stringify(record));

  /** The bodies each `POST /v1/users` carried, in order. */
  const createdBodies = () =>
    requests
      .filter((r) => r.method === "POST" && new URL(r.url).pathname === "/v1/users")
      .map((r) => JSON.parse(r.body) as Record<string, unknown>);

  /** The source IDs each `POST /v1/users` carried, in order. */
  const created = () => createdBodies().map((body) => body.external_id as string);

  const writeExport = (contents: unknown, name = "export.json") =>
    fs.writeFileSync(path.join(workDir, name), JSON.stringify(contents));

  writeExport(export2);

  return {
    workDir,
    configDir,
    runsDir,
    requests,
    run,
    fail,
    send,
    stubClerk,
    readRun,
    listRuns,
    writeRun,
    createdBodies,
    created,
    writeExport,
  };
});

describe("migrate import", () => {
  describe("--source <path>", () => {
    const CUSTOM = `export default {
      key: "myplatform",
      label: "My Platform",
      description: "Exports from My Platform.",
      transformer: { account_ref: "userId", contact_email: "email", given: "firstName", pw: "password" },
      carries: {
        passwords: { level: "yes", note: "bcrypt." },
        mfa: { level: "no", note: "None." },
        metadata: { level: "no", note: "None." },
      },
      defaults: { passwordHasher: "bcrypt" },
      postTransform: (user) => { if (!user.firstName) delete user.firstName; },
    };`;

    let customCounter = 0;

    /** {@link setup}, with the source above at `customFile` and an export it maps. */
    const customSetup = Effect.gen(function* () {
      const world = yield* setup;
      yield* customSources;
      const { workDir, listRuns, readRun, writeRun } = world;
      // A fresh filename each time: dynamic import() caches by URL, so reusing
      // one would silently return a previous test's module.
      const customFile = `./custom-run-${customCounter++}.ts`;
      fs.writeFileSync(path.join(workDir, customFile), CUSTOM);
      world.writeExport([
        { account_ref: "mp_1", contact_email: "a@x.dev", given: "Ada", pw: BCRYPT },
        { account_ref: "mp_2", contact_email: "b@x.dev", given: "", pw: BCRYPT },
      ]);

      const custom = (extra: MigrateRunOptions = {}): MigrateRunOptions => ({
        input: "export.json",
        source: customFile,
        yes: true,
        secretKey: "sk_test_x",
        ...extra,
      });

      /** Writes another version of the source at a fresh path. */
      const editedSource = (suffix: string) => {
        const file = `./custom-run-${customCounter++}.ts`;
        fs.writeFileSync(path.join(workDir, file), `${CUSTOM}\n// ${suffix}`);
        return file;
      };

      /** Rewrites the only run as one a crash stopped, and returns its ID. */
      const interruptOnly = (): string => {
        const [first] = listRuns();
        const record = readRun(first!.id) as RunRecord & { finishedAt?: unknown };
        delete record.finishedAt;
        writeRun(first!.id, record);
        return first!.id;
      };

      return { ...world, customFile, custom, editedSource, interruptOnly };
    });

    // The registered key isn't something --source accepts; the path is.
    it.effect("the printed command names the source's path, not its key", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { fail, customFile, custom } = yield* customSetup;
        const error = yield* fail(custom({ yes: undefined, json: true }));

        expect(error.examples?.[0]?.command).toBe(
          `clerk migrate import export.json --source ${customFile} --secret-key <key> --json --yes`,
        );
      }),
    );

    // The checks reject the users a run under another source created, so the
    // refusal names that run, as it does for one of the same source.
    it.effect("a refusal names the earlier run of another source that holds the users", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { workDir, run, fail, stubClerk, listRuns, custom } = yield* customSetup;
        yield* run(custom());
        const [first] = listRuns();
        const other = `./custom-run-${customCounter++}.ts`;
        fs.writeFileSync(
          path.join(workDir, other),
          CUSTOM.replace('key: "myplatform"', 'key: "otherplatform"'),
        );
        stubClerk({
          existing: [
            { id: "user_1", external_id: "mp_1" },
            { id: "user_2", external_id: "mp_2" },
          ],
        });

        const error = yield* fail(custom({ source: other, newRun: true, yes: undefined }));

        expect(error.message).toContain(`2 of them were created by run ${first!.id}`);
        expect(error.examples?.map((example) => example.description)).toContain(
          `Undo run ${first!.id} first`,
        );
      }),
    );

    it.effect("imports through a user-authored source", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run, created, custom } = yield* customSetup;
        yield* run(custom());

        expect(created()).toEqual(["mp_1", "mp_2"]);
        expect(captured.err).toContain("myplatform");
        expect(captured.err).toContain("source from");
      }),
    );

    it.effect("applies the custom source's defaults and postTransform", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, createdBodies, custom } = yield* customSetup;
        yield* run(custom());

        const bodies = createdBodies();
        expect(bodies[0]).toMatchObject({ first_name: "Ada", password_hasher: "bcrypt" });
        // postTransform dropped the empty given name rather than sending "".
        expect("first_name" in (bodies[1] ?? {})).toBe(false);
      }),
    );

    // An edited source misses the live run's `sourceHash`, but both would send
    // the same external IDs.
    it.effect(
      "refuses while a run of this file with an earlier version of the source is live",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { runsDir, requests, run, fail, created, custom, editedSource, interruptOnly } =
            yield* customSetup;
          yield* run(custom());
          const id = interruptOnly();
          // PID 1 is always alive, and never this test.
          fs.writeFileSync(path.join(runsDir, id, "lock"), "1");

          const edited = editedSource("edited");
          requests.length = 0;
          const error = yield* fail(custom({ source: edited }));

          expect(error.message).toMatch(/importing this file right now in another process/);
          expect(created()).toHaveLength(0);
        }),
    );

    it.effect("continues an interrupted run when the source is unchanged", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { requests, run, stubClerk, listRuns, created, custom, interruptOnly } =
          yield* customSetup;
        stubClerk({ failing: new Set(["mp_2"]) });
        yield* run(custom());
        const id = interruptOnly();
        requests.length = 0;
        stubClerk();

        yield* run(custom());

        expect(created()).toEqual(["mp_2"]);
        expect(captured.err).toContain(`Continuing run ${id}`);
        expect(listRuns()).toHaveLength(1);
      }),
    );

    // Starting over would bring the users the earlier run created back as conflicts.
    it.effect(
      "refuses an edited source while an earlier version's run is interrupted, naming it",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { requests, run, fail, created, custom, editedSource, interruptOnly } =
            yield* customSetup;
          yield* run(custom());
          const id = interruptOnly();
          const edited = editedSource("edited");
          requests.length = 0;

          const error = yield* fail(custom({ source: edited }));

          expect(error.exitCode).toBe(EXIT_CODE.USAGE);
          expect(error.message).toContain(
            `Run ${id} imported this file into this instance with an earlier version`,
          );
          expect(error.message).toContain("--new-run");
          expect(created()).toHaveLength(0);
        }),
    );

    // The newest run being undone doesn't clear an older one that still holds users.
    it.effect(
      "refuses an edited source while any earlier version's run is unfinished, not just the newest",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const {
            requests,
            run,
            fail,
            listRuns,
            readRun,
            writeRun,
            created,
            custom,
            editedSource,
            interruptOnly,
          } = yield* customSetup;
          yield* run(custom());
          const older = interruptOnly();
          const second = editedSource("second");
          yield* run(custom({ source: second, newRun: true }));
          const newer = listRuns().find((record) => record.id !== older)!;
          writeRun(newer.id, { ...readRun(newer.id), status: "undone" });
          const third = editedSource("third");
          requests.length = 0;

          const error = yield* fail(custom({ source: third }));

          expect(error.message).toContain(
            `Run ${older} imported this file into this instance with an earlier version`,
          );
          expect(error.message).toContain(`clerk migrate undo ${older} --secret-key <key>`);
          expect(created()).toHaveLength(0);
        }),
    );

    // The newer, undone run is of this same version: undone, it starts a new
    // run, so the older interrupted one has to be checked too.
    it.effect(
      "refuses while an earlier version's run is unfinished behind an undone run of this version",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const {
            requests,
            run,
            fail,
            listRuns,
            readRun,
            writeRun,
            created,
            custom,
            editedSource,
            interruptOnly,
          } = yield* customSetup;
          yield* run(custom());
          const older = interruptOnly();
          const second = editedSource("second");
          yield* run(custom({ source: second, newRun: true }));
          const newer = listRuns().find((record) => record.id !== older)!;
          writeRun(newer.id, { ...readRun(newer.id), status: "undone" });
          requests.length = 0;

          const error = yield* fail(custom({ source: second }));

          expect(error.exitCode).toBe(EXIT_CODE.USAGE);
          expect(error.message).toContain(
            `Run ${older} imported this file into this instance with an earlier version`,
          );
          expect(created()).toHaveLength(0);
        }),
    );

    it.effect("an edited source with --new-run starts a new run beside the earlier one", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { requests, run, listRuns, custom, editedSource, interruptOnly } = yield* customSetup;
        yield* run(custom());
        interruptOnly();
        const edited = editedSource("edited");
        requests.length = 0;

        yield* run(custom({ source: edited, newRun: true }));

        expect(listRuns()).toHaveLength(2);
      }),
    );

    // The loader caches by URL: an edit at the same path must still load the
    // edited mappings, the ones the run's hash names.
    it.effect("an edited source at the same path maps with its edited code", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { workDir, requests, run, createdBodies, customFile, custom } = yield* customSetup;
        yield* run(custom());
        fs.writeFileSync(
          path.join(workDir, customFile),
          CUSTOM.replace('given: "firstName"', 'given: "lastName"'),
        );
        requests.length = 0;
        yield* run(custom({ newRun: true }));

        const bodies = createdBodies();
        expect(bodies[0]).toMatchObject({ last_name: "Ada" });
        expect("first_name" in (bodies[0] ?? {})).toBe(false);
      }),
    );

    // An edited source is a different source, so the run records which one.
    it.effect("records the custom source's content hash on the run", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, listRuns, custom } = yield* customSetup;
        yield* run(custom());

        const [record] = listRuns();
        expect(record?.source).toBe("myplatform");
        expect(record?.sourceHash).toMatch(/^[0-9a-f]{64}$/);
      }),
    );

    it.effect("an unknown built-in key is a usage error listing the valid ones", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { fail, created, custom } = yield* customSetup;
        const error = yield* fail(custom({ source: "okta" }));

        expect(error.message).toMatch(/Unknown source "okta". Valid sources: clerk, auth0/);
        expect(created()).toHaveLength(0);
      }),
    );

    it.effect("fails before any request when the file is not there", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { requests, fail, custom } = yield* customSetup;
        const error = yield* fail(custom({ source: "./nope.ts" }));

        expect(error.message).toMatch(/No source file at/);
        expect(requests).toHaveLength(0);
      }),
    );

    it.effect("fails before any request when the file is malformed", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { workDir, requests, fail, custom } = yield* customSetup;
        const bad = `./bad-${customCounter++}.ts`;
        fs.writeFileSync(
          path.join(workDir, bad),
          `export default { key: "x", label: "X", transformer: {} };`,
        );

        const error = yield* fail(custom({ source: bad }));

        expect(error.message).toMatch(/no source field maps to `userId`/);
        expect(error.exitCode).toBe(EXIT_CODE.USAGE);
        expect(requests).toHaveLength(0);
      }),
    );

    it.effect("still requires a file", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { fail, customFile } = yield* customSetup;
        const error = yield* fail({ source: customFile, yes: true, secretKey: "sk_test_x" });

        expect(error.message).toMatch(/needs the file to import/);
      }),
    );
  });

  describe("per-platform imports", () => {
    const FIREBASE_FLAGS = {
      firebaseSignerKey: "SIGNER",
      firebaseSaltSeparator: "Bw==",
      firebaseRounds: 8,
      firebaseMemCost: 14,
    };

    it.effect("firebase imports its wrapped export and builds the scrypt digest", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, createdBodies, writeExport } = yield* setup;
        writeExport({
          users: [
            {
              localId: "fb1",
              email: "a@x.dev",
              emailVerified: true,
              passwordHash: "SGFzaA==",
              salt: "U2FsdA==",
            },
          ],
        });

        yield* run({ ...baseOptions, source: "firebase", ...FIREBASE_FLAGS });

        expect(createdBodies()[0]).toMatchObject({
          external_id: "fb1",
          password_digest: "SGFzaA==$U2FsdA==$SIGNER$Bw==$8$14",
          password_hasher: "scrypt_firebase",
        });
      }),
    );

    // The users a run created carry its parameters; the rest must match them.
    it.effect("a firebase run continues only with the hash parameters it started with", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { requests, run, fail, stubClerk, readRun, listRuns, created, writeExport } =
          yield* setup;
        writeExport({
          users: ["fb1", "fb2"].map((localId) => ({
            localId,
            email: `${localId}@x.dev`,
            emailVerified: true,
            passwordHash: "SGFzaA==",
            salt: "U2FsdA==",
          })),
        });
        const flags = { ...baseOptions, source: "firebase", ...FIREBASE_FLAGS };
        stubClerk({ failing: new Set(["fb2"]) });
        yield* run(flags);
        expect(readRun(listRuns()[0]!.id).firebaseHash).toMatch(/^[0-9a-f]{64}$/);

        requests.length = 0;
        stubClerk();
        const error = yield* fail({ ...flags, firebaseRounds: 9 });
        expect(error.message).toMatch(/different Firebase hash parameters/);
        expect(created()).toEqual([]);

        yield* run(flags);
        expect(created()).toEqual(["fb2"]);
      }),
    );

    it.effect("the printed command keeps the --firebase-* flags, as placeholders", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { fail, writeExport } = yield* setup;
        writeExport({ users: [{ localId: "fb1", email: "a@x.dev", emailVerified: true }] });

        const error = yield* fail({
          ...baseOptions,
          yes: false,
          source: "firebase",
          ...FIREBASE_FLAGS,
        });

        expect(error.examples?.[0]?.command).toContain(
          "--firebase-signer-key SIGNER_KEY --firebase-salt-separator SALT_SEPARATOR --firebase-rounds ROUNDS --firebase-mem-cost MEM_COST",
        );
      }),
    );

    it.effect("a partial firebase flag set fails before anything is read", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { requests, fail } = yield* setup;
        const error = yield* fail({
          ...baseOptions,
          source: "firebase",
          firebaseSignerKey: "SIGNER",
        });

        expect(error.message).toMatch(/--firebase-salt-separator/);
        expect(requests).toHaveLength(0);
      }),
    );
  });

  describe("telemetry", () => {
    it.effect("a finished import ends at done, naming its source and instance", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { send } = yield* setup;
        const payload = yield* send(baseOptions);
        expect(payload).toMatchObject({
          outcome: "success",
          stage: "done",
          migrate_source: "clerk",
          instance_id: "ins_1",
        });
      }),
    );

    it.effect(
      "a key-only import borrows the app of the linked profile that owns its instance",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { configDir, workDir, send } = yield* setup;
          // The event reads the profile of the directory the CLI runs in, from
          // the config the send path reads too.
          vi.stubEnv("CLERK_CONFIG_DIR", configDir);
          fs.writeFileSync(
            path.join(configDir, "config.json"),
            JSON.stringify({
              profiles: {
                [workDir]: {
                  workspaceId: "ws_1",
                  appId: "app_1",
                  instances: { development: "ins_1" },
                },
              },
            }),
          );
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const previous = process.cwd();
              process.chdir(workDir);
              return previous;
            }),
            (previous) => Effect.sync(() => process.chdir(previous)),
          );
          const payload = yield* send(baseOptions);
          expect(payload).toMatchObject({
            app_id: "app_1",
            workspace_id: "ws_1",
            instance_id: "ins_1",
          });
        }),
    );

    // A stand-in is a hash of the secret key.
    it.effect("a stand-in instance is never sent", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { send, stubClerk } = yield* setup;
        stubClerk({ instanceDown: true });
        const payload = yield* send(baseOptions);
        expect(payload.instance_id).toBeNull();
        expect(JSON.stringify(payload)).not.toContain(keyInstanceId("sk_test_x"));
      }),
    );

    it.effect("some users failing is a partial import, coded", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { send, stubClerk } = yield* setup;
        stubClerk({ failing: new Set(["u2"]) });
        const payload = yield* send(baseOptions);
        expect(payload).toMatchObject({
          outcome: "error",
          stage: "done",
          error_code: "migrate_import_partial",
        });
      }),
    );

    it.effect("a dry run the checks would refuse is coded", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { send, writeExport } = yield* setup;
        writeExport([...export2, { id: "u3" }]);
        const payload = yield* send({ ...baseOptions, dryRun: true });
        expect(payload).toMatchObject({
          outcome: "error",
          stage: "migrate_dry_run",
          error_code: "migrate_checks_rejected",
        });
      }),
    );

    it.effect("an import already done stops at migrate_already_imported", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, send } = yield* setup;
        yield* run(baseOptions);
        const payload = yield* send(baseOptions);
        expect(payload.stage).toBe("migrate_already_imported");
      }),
    );

    it.effect("a file with no users stops at migrate_nothing_to_import", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { send, writeExport } = yield* setup;
        writeExport([], "users.json");
        const payload = yield* send({ ...baseOptions, input: "users.json" });
        expect(payload.stage).toBe("migrate_nothing_to_import");
      }),
    );

    it.effect("an envelope names the source when no flag does", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { send, writeExport } = yield* setup;
        writeExport({ clerkMigrate: 1, source: "auth0", users: [] }, "envelope.json");
        const { source: _source, ...noSource } = baseOptions;
        const payload = yield* send({ ...noSource, input: "envelope.json" });
        expect(payload.migrate_source).toBe("auth0");
      }),
    );

    it.effect("a source you wrote is custom, never its path or name", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { workDir, send } = yield* setup;
        yield* customSources;
        const own = `./own-telemetry-${Date.now()}.ts`;
        fs.writeFileSync(
          path.join(workDir, own),
          `export default {
            key: "secretname",
            label: "Secret",
            transformer: { id: "userId", primary_email_address: "email" },
            carries: {
              passwords: { level: "no", note: "None." },
              mfa: { level: "no", note: "None." },
              metadata: { level: "no", note: "None." },
            },
          };`,
        );
        const payload = yield* send({ ...baseOptions, source: own });
        expect(payload.migrate_source).toBe("custom");
        expect(JSON.stringify(payload)).not.toContain("secretname");
        expect(JSON.stringify(payload)).not.toContain("own-telemetry");
      }),
    );
  });
});
