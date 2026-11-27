import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { _setConfigDir, setProfile } from "../../lib/config.ts";
import { type CliError, EXIT_CODE } from "../../lib/errors.ts";
import * as plapi from "../../lib/plapi.ts";
import { _resetMode, setMode } from "../../startup/mode.ts";
import {
  captureTelemetryPayload,
  credentialStoreStubs,
  useCaptureLog,
} from "../../test/lib/stubs.ts";

// Every test below names its own `--secret-key`, which short-circuits the
// signed-in check — except the one that asserts what happens without it.
mock.module("../../lib/credential-store.ts", () => credentialStoreStubs);
import { importFlags } from "./lib/carry-flags.ts";
import {
  latestUserLines,
  listRuns,
  patchRun,
  readRun,
  runDir,
  sha256File,
  startRun,
  importLockFile,
} from "./lib/run-store.ts";
import { keyInstanceId } from "./lib/target.ts";
import { explainErrors, run, validateRunOptions } from "./run.ts";
import { __resetCustomSourcesForTesting } from "./sources/registry.ts";
// After run.ts: imported first, signals.ts loads version.ts ahead of its Bun
// macro here, and the file fails to load.
import { _resetInterruptState, abortInFlight, beginInterrupt } from "../../lib/signals.ts";

/** A real-shaped bcrypt digest: the checks reject anything that is not. */
const BCRYPT = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

let workDir: string;
let configDir: string;
let originalCwd: string;

/** Where runs land for a project rooted at `workDir`. */
const runsDir = () => path.join(workDir, ".clerk", "migrate");

beforeAll(() => {
  originalCwd = process.cwd();
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-run-")));
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-run-config-"));
  _setConfigDir(configDir);
  process.chdir(workDir);
  fs.writeFileSync(path.join(workDir, "users.json"), "[]");
  fs.writeFileSync(path.join(workDir, "users.txt"), "");
});

afterAll(() => {
  _setConfigDir(undefined);
  process.chdir(originalCwd);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(configDir, { recursive: true, force: true });
});

describe("validateRunOptions", () => {
  test("accepts a source and an existing JSON file", () => {
    expect(validateRunOptions({ source: "clerk", file: "users.json" })).toEqual({
      source: "clerk",
      file: "users.json",
    });
  });

  test.each([
    ["no source", { file: "users.json" }, /Missing --source/],
    ["no file", { source: "clerk" }, /Missing the file to import/],
    ["a missing file", { source: "clerk", file: "nope.json" }, /File not found/],
    ["an unsupported extension", { source: "clerk", file: "users.txt" }, /Unsupported file type/],
  ])("rejects %s", (_label, options, message) => {
    expect(() => validateRunOptions(options)).toThrow(message);
  });

  test("names the valid sources when one is missing", () => {
    expect(() => validateRunOptions({ file: "users.json" })).toThrow(/clerk/);
  });
});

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
    private_metadata?: Record<string, unknown>;
    email_addresses?: { email_address: string }[];
  }[];
  /** `GET /v1/users/count`. */
  count?: number;
  /** Source IDs whose `POST /v1/users` fails with a 422. */
  failing?: Set<string>;
  /** Source IDs whose `POST /v1/users` gets a 503: Clerk may or may not hold them. */
  unanswered?: Set<string>;
  /** `GET /v1/instance` fails, so the target falls back to the key's stand-in ID. */
  instanceDown?: boolean;
  /** `max_allowed_users` on `GET /v1/instance`; left out when undefined, as an older API does. */
  maxAllowedUsers?: number | null;
};

describe("run", () => {
  const captured = useCaptureLog();
  let originalFetch: typeof globalThis.fetch;
  let requests: { method: string; url: string; body: unknown }[];

  const export2 = [
    {
      id: "u1",
      primary_email_address: "a@x.dev",
      password_digest: BCRYPT,
      password_hasher: "bcrypt",
    },
    { id: "u2", primary_email_address: "b@x.dev" },
  ];

  /** A fake Clerk: the instance, its settings, its users, and the writes. */
  function stubClerk(stub: Stub = {}): void {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input.toString());
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null;
      requests.push({ method, url: url.toString(), body });

      if (url.pathname === "/v1/instance" && stub.instanceDown) {
        return new Response("unavailable", { status: 503 });
      }
      if (url.pathname === "/v1/instance") {
        return Response.json({
          object: "instance",
          id: "ins_1",
          environment_type: "development",
          ...(stub.maxAllowedUsers === undefined
            ? {}
            : { max_allowed_users: stub.maxAllowedUsers }),
        });
      }
      if (url.pathname === "/v1/domains") {
        if (!stub.settings) return new Response("nope", { status: 500 });
        return Response.json({
          data: [{ is_satellite: false, frontend_api_url: "https://fapi.example.com" }],
        });
      }
      if (url.pathname.includes("/v1/dev_browser")) return Response.json({ token: "jwt" });
      if (url.pathname.includes("/v1/environment")) {
        return Response.json({ user_settings: stub.settings });
      }
      if (url.pathname === "/v1/users/count") {
        return Response.json({ object: "total_count", total_count: stub.count ?? 0 });
      }
      if (method === "GET" && url.pathname === "/v1/users") {
        // BAPI strips the `+` the lookup puts on each external_id.
        const wanted = new Set(
          [...url.searchParams.values()].map((value) => value.replace(/^\+(?!\d)/, "")),
        );
        return Response.json(
          (stub.existing ?? []).filter(
            (user) =>
              wanted.has(user.external_id ?? "") ||
              wanted.has(user.username ?? "") ||
              (user.email_addresses ?? []).some((email) => wanted.has(email.email_address)),
          ),
        );
      }
      if (method === "POST" && url.pathname === "/v1/users") {
        const externalId = body?.external_id as string;
        if (stub.unanswered?.has(externalId)) return new Response("upstream", { status: 503 });
        if (stub.failing?.has(externalId)) {
          return Response.json(
            {
              errors: [{ code: "form_identifier_exists", message: "That email address is taken." }],
            },
            { status: 422 },
          );
        }
        return Response.json({ id: `user_${externalId}` });
      }
      return Response.json({ id: "ok" });
    }) as typeof fetch;
  }

  beforeAll(() => {
    originalFetch = globalThis.fetch;
  });

  beforeEach(() => {
    requests = [];
    delete process.env.CLERK_MIGRATE_RATE_LIMIT;
    fs.rmSync(runsDir(), { recursive: true, force: true });
    fs.rmSync(path.join(configDir, "config.json"), { force: true });
    fs.writeFileSync(path.join(workDir, "export.json"), JSON.stringify(export2));
    stubClerk();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.exitCode = 0;
  });

  const baseOptions = {
    source: "clerk",
    input: "export.json",
    yes: true,
    secretKey: "sk_test_x",
  };

  const created = () =>
    requests
      .filter((r) => r.method === "POST" && r.url.endsWith("/v1/users"))
      .map((r) => (r.body as { external_id: string }).external_id);

  const exitCodeOf = async (promise: Promise<unknown>) =>
    ((await promise.catch((caught: unknown) => caught)) as CliError | undefined)?.exitCode;

  test("refuses before anything else when nobody is signed in", async () => {
    const previous = process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_SECRET_KEY;
    try {
      await expect(run({ source: "clerk", input: "export.json", yes: true })).rejects.toThrow(
        /Not logged in/,
      );
      expect(requests).toHaveLength(0);
    } finally {
      if (previous !== undefined) process.env.CLERK_SECRET_KEY = previous;
    }
  });

  // --app needs an account to resolve its key, unlike --secret-key.
  test("refuses an --app import when nobody is signed in", async () => {
    const previous = process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_SECRET_KEY;
    try {
      await expect(
        run({ source: "clerk", input: "export.json", yes: true, app: "app_123" }),
      ).rejects.toThrow(/Not logged in/);
      expect(requests).toHaveLength(0);
    } finally {
      if (previous !== undefined) process.env.CLERK_SECRET_KEY = previous;
    }
  });

  // resolveBapiSecretKey takes --app over the exported key, so the sign-in is
  // still needed: without it the Platform API call fails instead.
  test("refuses an --app import when nobody is signed in, even with CLERK_SECRET_KEY set", async () => {
    const previous = process.env.CLERK_SECRET_KEY;
    process.env.CLERK_SECRET_KEY = "sk_test_x";
    try {
      await expect(
        run({ source: "clerk", input: "export.json", yes: true, app: "app_123" }),
      ).rejects.toThrow(/Not logged in/);
      expect(requests).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.CLERK_SECRET_KEY;
      else process.env.CLERK_SECRET_KEY = previous;
    }
  });

  test("imports every user in the file end to end", async () => {
    await run(baseOptions);

    expect(created()).toEqual(["u1", "u2"]);
    expect(captured.err).toContain("Imported:");
  });

  test("prints the target first", async () => {
    await run(baseOptions);
    expect(captured.err).toContain("Target: development instance ins_1");
    expect(captured.err.indexOf("Target:")).toBeLessThan(captured.err.indexOf("Checks"));
  });

  test("records the run in the project's run store", async () => {
    await run(baseOptions);

    const [record, ...rest] = listRuns(runsDir());
    expect(rest).toHaveLength(0);
    expect(record).toMatchObject({
      kind: "import",
      status: "complete",
      source: "clerk",
      counts: { total: 2, created: 2 },
      target: { keySource: "--secret-key", instanceType: "dev", instanceId: "ins_1" },
    });
    expect(record?.file?.path).toBe(path.join(workDir, "export.json"));
    expect(record?.file?.sha256).toMatch(/^[0-9a-f]{64}$/);

    const lines = [...latestUserLines(runsDir(), record!.id).values()];
    expect(lines.map((line) => [line.sourceId, line.status, line.clerkId])).toEqual([
      ["u1", "created", "user_u1"],
      ["u2", "created", "user_u2"],
    ]);
  });

  // A complete import leaves the export's user data behind; say how to remove it.
  test("names the folders a complete import no longer needs", async () => {
    await run(baseOptions);
    const [record] = listRuns(runsDir());
    expect(captured.err).toContain(`rm -rf ${path.join(runsDir(), record!.id)}`);
  });

  // Pasted unquoted, `rm -rf …/app copy/…` deletes `…/app`.
  test("quotes the cleanup paths", async () => {
    const spaced = path.join(workDir, "app copy");
    await run({ ...baseOptions, runsDir: spaced });

    const [record] = listRuns(spaced);
    expect(captured.err).toContain(`rm -rf '${path.join(spaced, record!.id)}'`);
  });

  describe("export envelopes", () => {
    /** An export run whose envelope holds `users`, as `clerk migrate export` writes it. */
    function exportRun(source: string, rows: unknown[], extra: Record<string, unknown> = {}) {
      const run = startRun(runsDir(), { kind: "export", target: { platform: source }, source });
      const file = path.join(run.dir, "export.json");
      fs.writeFileSync(
        file,
        JSON.stringify({
          clerkMigrate: 1,
          source,
          exportedAt: "2026-09-01T00:00:00.000Z",
          runId: run.record.id,
          users: rows,
          ...extra,
        }),
      );
      run.update({ file: { path: file, sha256: sha256File(file) } });
      return { record: run.finish(), file };
    }

    const { source: _source, input: _input, ...noSource } = baseOptions;

    test("refuses a file whose source this CLI does not know, before any request", async () => {
      const { record } = exportRun("okta", export2);

      await expect(run({ ...noSource, input: record.id })).rejects.toThrow(
        /exported from "okta", which this version of the CLI does not know\. Valid sources: /,
      );
      expect(requests).toHaveLength(0);
    });

    test("an export run that never wrote its file says so", async () => {
      const unfinished = startRun(runsDir(), {
        kind: "export",
        target: { platform: "clerk" },
        source: "clerk",
      });
      unfinished.release();

      await expect(run({ ...noSource, input: unfinished.record.id })).rejects.toThrow(
        /never wrote its file: it was interrupted, or the write failed/,
      );
    });

    // The run ID stands for the file that run wrote: a later export or an edit
    // at the same path must not import under the old run's name.
    test("refuses an export file that changed since its run wrote it", async () => {
      const { record, file } = exportRun("clerk", export2);
      const envelope = JSON.parse(fs.readFileSync(file, "utf-8"));
      fs.writeFileSync(file, JSON.stringify({ ...envelope, users: [envelope.users[0]] }));

      await expect(run({ ...noSource, input: record.id })).rejects.toThrow(
        /has changed since it was exported/,
      );
      expect(requests.filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(0);
    });

    // A shared --output path can be overwritten after the run-ID check, while
    // the import is still naming its target.
    test("refuses an export file overwritten after the run ID was checked", async () => {
      const { record, file } = exportRun("clerk", export2);
      const served = globalThis.fetch;
      let overwritten = false;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if (!overwritten && new URL(input.toString()).pathname === "/v1/instance") {
          overwritten = true;
          const envelope = JSON.parse(fs.readFileSync(file, "utf-8"));
          fs.writeFileSync(file, JSON.stringify({ ...envelope, users: [envelope.users[0]] }));
        }
        return served(input, init);
      }) as typeof fetch;

      await expect(run({ ...noSource, input: record.id })).rejects.toThrow(
        /has changed since it was exported/,
      );
      expect(overwritten).toBe(true);
      expect(requests.filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(0);
    });

    test("refuses an export file another run's export overwrote", async () => {
      const { record, file } = exportRun("clerk", export2);
      const envelope = JSON.parse(fs.readFileSync(file, "utf-8"));
      fs.writeFileSync(file, JSON.stringify({ ...envelope, runId: "20260101-000000-abcd" }));
      patchRun(runsDir(), record.id, { file: { path: file, sha256: sha256File(file) } });

      await expect(run({ ...noSource, input: record.id })).rejects.toThrow(
        /has changed since it was exported/,
      );
    });

    test("refuses an export run whose file is gone", async () => {
      const { record, file } = exportRun("clerk", export2);
      fs.rmSync(file);

      await expect(run({ ...noSource, input: record.id })).rejects.toThrow(/is gone/);
    });

    test("warns that a truncated export run is not every user", async () => {
      const { record } = exportRun("clerk", export2);
      patchRun(runsDir(), record.id, { truncated: true });

      await run({ ...noSource, input: record.id });

      expect(captured.err).toContain(`Export run ${record.id} did not get every user`);
      expect(requests.filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(2);
    });

    // An agent reads stdout: the warning has to be in the JSON, not only stderr.
    test("carries a truncated export run's warning in --json", async () => {
      const { record } = exportRun("clerk", export2);
      patchRun(runsDir(), record.id, { truncated: true });

      await run({ ...noSource, input: record.id, dryRun: true, json: true });

      expect(JSON.parse(captured.out).checks.warnings).toContainEqual(
        expect.stringContaining(`Export run ${record.id} did not get every user`),
      );
    });

    test("names an --output export file outside the run folder for deletion too", async () => {
      const { record, file } = exportRun("clerk", export2);
      const outside = path.join(workDir, `users-${record.id}.json`);
      fs.renameSync(file, outside);
      patchRun(runsDir(), record.id, { file: { path: outside, sha256: sha256File(outside) } });

      await run({ ...noSource, input: record.id });

      expect(captured.err).toContain(`rm ${outside}`);
    });

    // Started from a copy, continued by the export's ID: the run kept the
    // copy's path, but the export's own file outside its folder must go too.
    test("names the export's own file, and the copy the import read, when they differ", async () => {
      const { record, file } = exportRun("clerk", export2);
      const exported = path.join(workDir, `users-${record.id}.json`);
      fs.renameSync(file, exported);
      patchRun(runsDir(), record.id, { file: { path: exported, sha256: sha256File(exported) } });
      const copy = path.join(workDir, "copy.json");
      fs.copyFileSync(exported, copy);
      stubClerk({ failing: new Set(["u2"]) });
      await run({ ...noSource, input: copy });

      stubClerk();
      process.exitCode = 0;
      captured.clear();
      await run({ ...noSource, input: record.id });

      expect(captured.err).toContain(`rm -rf ${path.join(runsDir(), record.id)}`);
      expect(captured.err).toContain(`rm ${exported}`);
      expect(captured.err).toContain("The file this import read holds the same data:");
      expect(captured.err).toContain(`rm ${copy}`);
    });

    test("names one file once when the import read the export's own", async () => {
      const { record, file } = exportRun("clerk", export2);
      const exported = path.join(workDir, `users-${record.id}.json`);
      fs.renameSync(file, exported);
      patchRun(runsDir(), record.id, { file: { path: exported, sha256: sha256File(exported) } });

      await run({ ...noSource, input: record.id });

      expect(captured.err.split(`rm ${exported}`)).toHaveLength(2);
      expect(captured.err).not.toContain("The file this import read");
    });

    test("names no file inside the export's folder, which the folder's rm covers", async () => {
      const { record } = exportRun("clerk", export2);

      await run({ ...noSource, input: record.id });

      expect(captured.err).not.toMatch(/\n\s*rm (?!-rf)/);
    });

    // The copy is still named, but not as the export.
    test("names the copy on its own when the export's record is gone", async () => {
      const { record, file } = exportRun("clerk", export2);
      const copy = path.join(workDir, "copy.json");
      fs.copyFileSync(file, copy);
      stubClerk({ failing: new Set(["u2"]) });
      await run({ ...noSource, input: copy });
      stubClerk();
      process.exitCode = 0;
      await run({ ...noSource, input: record.id });
      fs.rmSync(path.join(runsDir(), record.id, "run.json"));
      const [imported] = listRuns(runsDir());
      captured.clear();

      // The cleanup reads the export's record as it prints, so print it again.
      expect(imported?.fromExport).toBe(record.id);
      const { cleanupLines } = await import("./run.ts");
      const lines = cleanupLines(runsDir(), imported!).join("\n");
      expect(lines).toContain("The file this import read holds the same data:");
      expect(lines).toContain(`rm ${copy}`);
    });

    test("imports by export run ID, with the source the envelope names", async () => {
      const { record } = exportRun("clerk", export2);

      await run({ ...noSource, input: record.id });

      expect(requests.filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(2);
      const imported = listRuns(runsDir()).find((candidate) => candidate.kind === "import");
      expect(imported).toMatchObject({ source: "clerk", fromExport: record.id });
      // The export holds password hashes and PII, so the cleanup names it too.
      expect(captured.err).toContain(`The export in run ${record.id} holds your users' data`);
    });

    // Started by path, continued by run ID: the run still names its export.
    test("a continue by export run ID links the run to the export", async () => {
      const { record, file } = exportRun("clerk", export2);
      stubClerk({ failing: new Set(["u2"]) });
      await run({ ...noSource, input: file });
      expect(listRuns(runsDir()).find((c) => c.kind === "import")?.fromExport).toBeUndefined();

      stubClerk();
      process.exitCode = 0;
      await run({ ...noSource, input: record.id });

      const imported = listRuns(runsDir()).filter((c) => c.kind === "import");
      expect(imported).toHaveLength(1);
      expect(imported[0]).toMatchObject({ fromExport: record.id });
      expect(captured.err).toContain(`The export in run ${record.id} holds your users' data`);
    });

    // Stopped after its last create, the run has nothing left, but the
    // continue by export run ID still links it and names the export.
    test("a continue by export run ID with nothing left links the run to the export", async () => {
      const { record, file } = exportRun("clerk", export2);
      await run({ ...noSource, input: file });
      const imported = listRuns(runsDir()).find((c) => c.kind === "import")!;
      // A crash after the last create writes no finish time.
      const crashed = readRun(runsDir(), imported.id)!;
      delete crashed.finishedAt;
      fs.writeFileSync(
        path.join(runsDir(), imported.id, "run.json"),
        JSON.stringify({ ...crashed, status: "running" }),
      );
      captured.clear();

      await run({ ...noSource, input: record.id });

      expect(captured.err).toContain("No users left to import.");
      expect(readRun(runsDir(), imported.id)).toMatchObject({
        status: "complete",
        fromExport: record.id,
      });
      expect(captured.err).toContain(`The export in run ${record.id} holds your users' data`);
    });

    // Finished by path, the run is complete: re-run by export run ID, it is
    // already imported, but still links the export and names it for cleanup.
    test("a complete run re-run by export run ID links the run to the export", async () => {
      const { record, file } = exportRun("clerk", export2);
      await run({ ...noSource, input: file });
      const imported = listRuns(runsDir()).find((c) => c.kind === "import")!;
      expect(imported).toMatchObject({ status: "complete" });
      expect(imported.fromExport).toBeUndefined();
      captured.clear();

      await run({ ...noSource, input: record.id });

      expect(captured.err).toContain(`Already imported in run ${imported.id}`);
      expect(readRun(runsDir(), imported.id)?.fromExport).toBe(record.id);
      expect(captured.err).toContain(`The export in run ${record.id} holds your users' data`);
    });

    test("imports an envelope file with no source named", async () => {
      const { file } = exportRun("clerk", export2);

      await run({ ...noSource, input: file });

      expect(requests.filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(2);
    });

    test("refuses a source that contradicts the envelope", async () => {
      const { record } = exportRun("clerk", export2);

      await expect(run({ ...noSource, source: "auth0", input: record.id })).rejects.toThrow(
        /exported from clerk, but --source names auth0/,
      );
      expect(requests.filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(0);
    });

    /** Records which instance an export run read, as `export clerk` does. */
    const exportedFrom = (id: string, instanceId: string) => {
      const record = readRun(runsDir(), id)!;
      fs.writeFileSync(
        path.join(runsDir(), id, "run.json"),
        JSON.stringify({ ...record, target: { ...record.target, instanceId } }),
      );
    };

    // Every user is already there; each would come back a duplicate.
    test("refuses to import an export into the instance it came from", async () => {
      const { record } = exportRun("clerk", export2);
      exportedFrom(record.id, "ins_1");

      await expect(run({ ...noSource, input: record.id })).rejects.toThrow(
        /exported this instance's own users/,
      );
      expect(requests.filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(0);
    });

    test("imports an export of another instance", async () => {
      const { record } = exportRun("clerk", export2);
      exportedFrom(record.id, "ins_other");

      await run({ ...noSource, input: record.id });

      expect(requests.filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(2);
    });

    test("says how to map the users differently when a built-in source contradicts it", async () => {
      const { record } = exportRun("clerk", export2);

      await expect(run({ ...noSource, source: "auth0", input: record.id })).rejects.toThrow(
        /pass the path to a source you wrote/,
      );
    });

    /** A source of your own, for an Auth0 export, that also brings `nickname` across. */
    const ownAuth0Source = () => {
      const file = `./own-auth0-${Date.now()}-${Math.random().toString(36).slice(2)}.ts`;
      fs.writeFileSync(
        path.join(workDir, file),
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
      return file;
    };
    const auth0Rows = [{ user_id: "auth0|a1", email: "a@x.dev", nickname: "Ada" }];

    // The built-in mapping leaves `nickname` out; the customer's source brings it.
    test("a source you wrote replaces the envelope's, reading its users", async () => {
      const { record } = exportRun("auth0", auth0Rows);
      const own = ownAuth0Source();

      await run({ ...noSource, source: own, input: record.id });

      const created = requests.filter((r) => r.url.endsWith("/v1/users"));
      expect(created).toHaveLength(1);
      expect(created[0]?.body).toMatchObject({ external_id: "auth0|a1", first_name: "Ada" });
      expect(captured.err).toContain("in place of the built-in");
    });

    test("an import through a source you wrote keeps its export run, and records what it replaced", async () => {
      const { record } = exportRun("auth0", auth0Rows);

      await run({ ...noSource, source: ownAuth0Source(), input: record.id });

      const imported = listRuns(runsDir()).find((r) => r.kind === "import");
      expect(imported).toMatchObject({
        source: "myauth0",
        fromExport: record.id,
        envelopeSource: "auth0",
      });
    });

    // A re-run without it would map the rest with the built-in source.
    // Import with the built-in, notice a field is missing, write a source, re-run:
    // the first run's users are the same people, whichever source maps them.
    test("refuses a source you wrote while the built-in's run of the same export holds its users", async () => {
      const { record } = exportRun("auth0", auth0Rows);
      await run({ ...noSource, input: record.id });
      const [first] = listRuns(runsDir()).filter((r) => r.kind === "import");
      requests = [];

      const error = (await run({ ...noSource, source: ownAuth0Source(), input: record.id }).catch(
        (caught: unknown) => caught,
      )) as CliError;

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain(
        `Run ${first!.id} imported this file into this instance with the \`auth0\` source`,
      );
      expect(requests.filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(0);

      await run({ ...noSource, source: ownAuth0Source(), input: record.id, newRun: true });
      expect(listRuns(runsDir()).filter((r) => r.kind === "import")).toHaveLength(2);
    });

    // One lock for the file and instance, whichever source each import uses.
    test("a source you wrote takes the same import lock as the built-in", async () => {
      const { record, file } = exportRun("auth0", auth0Rows);
      const lock = importLockFile({
        sha256: sha256File(file),
        instanceId: keyInstanceId(baseOptions.secretKey),
      });
      fs.writeFileSync(lock, "1");
      try {
        await expect(
          run({ ...noSource, source: ownAuth0Source(), input: record.id }),
        ).rejects.toThrow(/importing this file into this instance right now/);
      } finally {
        fs.rmSync(lock, { force: true });
      }
    });

    // A Firebase export's digests need the project's parameters, whatever maps it.
    test("a source you wrote over a Firebase export gets its hash parameters", async () => {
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
      const own = `./own-firebase-${Date.now()}.ts`;
      fs.writeFileSync(
        path.join(workDir, own),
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

      await run({ ...noSource, source: own, input: record.id });

      const created = requests.find((r) => r.url.endsWith("/v1/users"));
      expect(created?.body).toMatchObject({
        password_hasher: "scrypt_firebase",
        password_digest: "HASH$SALT$SIGNER$Bw==$8$14",
      });
      const imported = listRuns(runsDir()).find((r) => r.kind === "import");
      expect(imported?.firebaseHash).toMatch(/^[0-9a-f]{64}$/);
    });

    // The provider rows come from the raw file, whatever maps it.
    test("a source you wrote over a Supabase export still checks its providers", async () => {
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
      const own = `./own-supabase-${Date.now()}.ts`;
      fs.writeFileSync(
        path.join(workDir, own),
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

      await run({ ...noSource, source: own, input: record.id, dryRun: true });

      expect(captured.err).toContain("only signs in with Discord, which is not enabled in Clerk");
    });

    // Without its own `socialProviders`, a source you wrote counts the export's.
    test("a source you wrote over an Auth0 export still counts its social providers", async () => {
      stubClerk({
        settings: {
          attributes: { email_address: { enabled: true } },
          enterprise_sso: { enabled: true },
        },
      });
      const { record } = exportRun("auth0", [
        { user_id: "google-oauth2|g1", email: "g@x.dev", email_verified: true },
      ]);

      await run({ ...noSource, source: ownAuth0Source(), input: record.id, dryRun: true });

      expect(captured.err).toContain("1 user signed in with Google, which is not enabled in Clerk");
    });

    // A file from a newer CLI names a platform this one doesn't know; yours maps it.
    test("a source you wrote maps an export from a platform this CLI doesn't know", async () => {
      const { record } = exportRun("okta", auth0Rows);

      await run({ ...noSource, source: ownAuth0Source(), input: record.id });

      const created = requests.filter((r) => r.url.endsWith("/v1/users"));
      expect(created).toHaveLength(1);
    });

    test("the printed command keeps a source you wrote in place of the envelope's", async () => {
      const { record } = exportRun("auth0", auth0Rows);
      const own = ownAuth0Source();

      const error = (await run({ ...noSource, source: own, input: record.id, yes: false }).catch(
        (caught: unknown) => caught,
      )) as CliError;

      expect(error.examples?.[0]?.command).toContain(
        `clerk migrate import ${record.id} --source ${own}`,
      );
    });

    test("refuses a run ID that is not an export", async () => {
      await run(baseOptions);
      const [imported] = listRuns(runsDir());

      await expect(run({ ...noSource, input: imported!.id })).rejects.toThrow(
        /is an import run, which has no file to import/,
      );
    });

    test("refuses a run ID with no run behind it", async () => {
      await expect(run({ ...noSource, input: "20260101-000000-abcd" })).rejects.toThrow(
        /No run `20260101-000000-abcd`/,
      );
      expect(requests).toHaveLength(0);
    });

    test("reads Firebase's hash parameters from the envelope", async () => {
      const firebase = {
        base64_signer_key: "SIGNER",
        base64_salt_separator: "Bw==",
        rounds: 8,
        mem_cost: 14,
      };
      const { record } = exportRun(
        "firebase",
        [{ localId: "f1", email: "f@x.dev", passwordHash: "HASH", salt: "SALT" }],
        { firebase },
      );

      await run({ ...noSource, input: record.id });

      const created = requests.find((r) => r.url.endsWith("/v1/users"));
      expect(created?.body).toMatchObject({
        password_hasher: "scrypt_firebase",
        password_digest: "HASH$SALT$SIGNER$Bw==$8$14",
      });
    });

    // Each goes into every digest: a bad one would cost every password.
    test("refuses Firebase hash parameters Clerk would reject, from the envelope or the flags", async () => {
      const { record } = exportRun(
        "firebase",
        [{ localId: "f1", email: "f@x.dev", passwordHash: "HASH", salt: "SALT" }],
        {
          firebase: {
            base64_signer_key: "SIGNER",
            base64_salt_separator: "Bw==",
            rounds: 0,
            mem_cost: 14,
          },
        },
      );

      await expect(run({ ...noSource, input: record.id })).rejects.toThrow(
        /from the export file won't work: rounds must be a whole number from 1 to 16/,
      );
      await expect(
        run({
          ...noSource,
          input: record.id,
          firebaseSignerKey: "SIGNER",
          firebaseSaltSeparator: "Bw==",
          firebaseRounds: 8,
          firebaseMemCost: 17,
        }),
      ).rejects.toThrow(/from the --firebase-\* flags won't work: memory cost/);
      expect(requests.filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(0);
    });

    test("lets the --firebase-* flags override the envelope", async () => {
      const { record } = exportRun(
        "firebase",
        [{ localId: "f1", email: "f@x.dev", passwordHash: "HASH", salt: "SALT" }],
        {
          firebase: {
            base64_signer_key: "OLD",
            base64_salt_separator: "Bw==",
            rounds: 8,
            mem_cost: 14,
          },
        },
      );

      await run({
        ...noSource,
        input: record.id,
        firebaseSignerKey: "NEW",
        firebaseSaltSeparator: "Bw==",
        firebaseRounds: 8,
        firebaseMemCost: 14,
      });

      const created = requests.find((r) => r.url.endsWith("/v1/users"));
      expect((created!.body as { password_digest: string }).password_digest).toContain("$NEW$");
    });

    // Variables left over from another project would hash every password wrongly.
    test("keeps the envelope's parameters over the CLERK_FIREBASE_* variables", async () => {
      const { record } = exportRun(
        "firebase",
        [{ localId: "f1", email: "f@x.dev", passwordHash: "HASH", salt: "SALT" }],
        {
          firebase: {
            base64_signer_key: "FILE",
            base64_salt_separator: "Bw==",
            rounds: 8,
            mem_cost: 14,
          },
        },
      );
      const env = {
        CLERK_FIREBASE_SIGNER_KEY: "STALE",
        CLERK_FIREBASE_SALT_SEPARATOR: "Bw==",
        CLERK_FIREBASE_ROUNDS: "8",
        CLERK_FIREBASE_MEM_COST: "14",
      };
      Object.assign(process.env, env);
      try {
        await run({ ...noSource, input: record.id });
      } finally {
        for (const key of Object.keys(env)) delete process.env[key];
      }

      const created = requests.find((r) => r.url.endsWith("/v1/users"));
      expect((created!.body as { password_digest: string }).password_digest).toContain("$FILE$");
    });

    test("does not complete a partial flag set from the variables when the envelope has parameters", async () => {
      const { record } = exportRun(
        "firebase",
        [{ localId: "f1", email: "f@x.dev", passwordHash: "HASH", salt: "SALT" }],
        {
          firebase: {
            base64_signer_key: "FILE",
            base64_salt_separator: "Bw==",
            rounds: 8,
            mem_cost: 14,
          },
        },
      );
      const env = {
        CLERK_FIREBASE_SALT_SEPARATOR: "Bw==",
        CLERK_FIREBASE_ROUNDS: "8",
        CLERK_FIREBASE_MEM_COST: "14",
      };
      Object.assign(process.env, env);
      try {
        await expect(
          run({ ...noSource, input: record.id, firebaseSignerKey: "NEW" }),
        ).rejects.toThrow(/must be supplied together/);
      } finally {
        for (const key of Object.keys(env)) delete process.env[key];
      }
      expect(requests.filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(0);
    });
  });

  test("gitignores the project's .clerk folder before writing a run", async () => {
    await run(baseOptions);
    expect(fs.readFileSync(path.join(workDir, ".gitignore"), "utf-8")).toContain(".clerk/");
  });

  test("leaves .gitignore alone when the import is refused for lack of consent", async () => {
    fs.rmSync(path.join(workDir, ".gitignore"), { force: true });

    await run({ ...baseOptions, yes: false }).catch(() => undefined);

    expect(fs.existsSync(path.join(workDir, ".gitignore"))).toBe(false);
  });

  test("--runs-dir puts the run somewhere else", async () => {
    await run({ ...baseOptions, runsDir: "elsewhere" });
    expect(listRuns(path.join(workDir, "elsewhere"))).toHaveLength(1);
    expect(listRuns(runsDir())).toHaveLength(0);
  });

  test("--require-password leaves out the users without one", async () => {
    await run({ ...baseOptions, requirePassword: true });

    expect(created()).toEqual(["u1"]);
    expect(captured.err).toContain("leaving out 1 user without a password");
    const [record] = listRuns(runsDir());
    expect(latestUserLines(runsDir(), record!.id).get("u2")).toMatchObject({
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
  });

  // The README's way to import them: the same import without the flag.
  test("the same import without --require-password continues the run and creates them", async () => {
    await run({ ...baseOptions, requirePassword: true });
    const [first] = listRuns(runsDir());
    requests = [];

    await run(baseOptions);

    expect(created()).toEqual(["u2"]);
    expect(listRuns(runsDir())).toHaveLength(1);
    expect(readRun(runsDir(), first!.id)?.status).toBe("complete");
  });

  // --new-run refuses the users the run created; it names the same file as such.
  test("--new-run on the same file names it as this file, not an earlier version", async () => {
    await run({ ...baseOptions, requirePassword: true });
    const [first] = listRuns(runsDir());
    captured.clear();
    stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

    const error = (await run({ ...baseOptions, newRun: true }).catch(
      (caught: unknown) => caught,
    )) as CliError;

    expect(error.exitCode).toBe(EXIT_CODE.USAGE);
    expect(error.message).toContain(`created by run ${first!.id}, from this file.`);
    // Dropping --new-run continues that run, so the refusal offers it first.
    expect(error.message).toContain(`Drop --new-run to continue run ${first!.id}.`);
    expect(error.examples?.[0]?.command).not.toContain("--new-run");
    expect(error.examples?.[0]?.description).toBe(`Continue run ${first!.id}`);
  });

  // A complete run has nothing to continue: without --new-run it is already imported.
  test("--new-run on the same file doesn't offer to continue a complete run", async () => {
    await run(baseOptions);
    captured.clear();
    stubClerk({
      existing: [
        { id: "user_u1", external_id: "u1" },
        { id: "user_u2", external_id: "u2" },
      ],
    });

    const error = (await run({ ...baseOptions, newRun: true }).catch(
      (caught: unknown) => caught,
    )) as CliError;

    expect(error.message).toContain("from this file.");
    expect(error.message).not.toContain("Drop --new-run");
  });

  // findResume continues the newest run of the file, so the refusal offers the
  // continue only when that is the run that created the users.
  test("--new-run doesn't offer to continue a run a newer one would take over", async () => {
    stubClerk({ failing: new Set(["u2"]) });
    await run(baseOptions);
    stubClerk({ failing: new Set(["u2"]), existing: [{ id: "user_u1", external_id: "u1" }] });
    await run({ ...baseOptions, newRun: true, allowPartial: true });
    expect(listRuns(runsDir())).toHaveLength(2);
    captured.clear();

    const error = (await run({ ...baseOptions, newRun: true }).catch(
      (caught: unknown) => caught,
    )) as CliError;

    expect(error.message).toContain("from this file.");
    expect(error.message).not.toContain("Drop --new-run");
  });

  // Without --new-run the import refuses over the unfinished undo.
  test("--new-run doesn't offer to continue a run with an unfinished undo", async () => {
    await run({ ...baseOptions, requirePassword: true });
    const [first] = listRuns(runsDir());
    const undoRun = startRun(runsDir(), {
      kind: "undo",
      target: { instanceId: "ins_1" },
      undoes: first!.id,
    });
    undoRun.append({ sourceId: "u1", status: "failed", clerkId: "user_u1" });
    undoRun.finish();
    stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

    const error = (await run({ ...baseOptions, newRun: true }).catch(
      (caught: unknown) => caught,
    )) as CliError;

    expect(error.message).toContain(`created by run ${first!.id}, from this file.`);
    expect(error.message).not.toContain("Drop --new-run");
  });

  // Stopped before finish(), a run has no lines for the users it never sent.
  test("--new-run --require-password offers to continue an interrupted run", async () => {
    const both = export2.map((user) => ({
      ...user,
      password_digest: BCRYPT,
      password_hasher: "bcrypt",
    }));
    fs.writeFileSync(path.join(workDir, "export.json"), JSON.stringify(both));
    await run(baseOptions);
    const [first] = listRuns(runsDir());
    // As a Ctrl-C after u1 leaves it: no finish time, the opening counts, one line.
    const record = readRun(runsDir(), first!.id)!;
    delete record.finishedAt;
    fs.writeFileSync(
      path.join(runsDir(), first!.id, "run.json"),
      JSON.stringify({ ...record, status: "running", counts: { total: 0 } }),
    );
    fs.writeFileSync(
      path.join(runsDir(), first!.id, "users.ndjson"),
      `${JSON.stringify({ sourceId: "u1", clerkId: "user_u1", status: "created" })}\n`,
    );
    stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

    const error = (await run({ ...baseOptions, newRun: true, requirePassword: true }).catch(
      (caught: unknown) => caught,
    )) as CliError;

    expect(error.message).toContain(`Drop --new-run to continue run ${first!.id}.`);
  });

  // The same file rejects it again, so a continue would only loop.
  test("a run left partial only by the file's own bad data offers no retry, nor a continue", async () => {
    fs.writeFileSync(
      path.join(workDir, "export.json"),
      JSON.stringify([...export2, { id: "u3", primary_email_address: "not-an-email" }]),
    );
    await run({ ...baseOptions, allowPartial: true });
    const [first] = listRuns(runsDir());
    expect(first).toMatchObject({ status: "partial" });
    expect(latestUserLines(runsDir(), first!.id).get("u3")).toMatchObject({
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
    const error = (await run({ ...baseOptions, newRun: true }).catch(
      (caught: unknown) => caught,
    )) as CliError;
    expect(error.message).not.toContain("Drop --new-run");
  });

  // Without the flag that got the earlier run past its checks, its continue
  // would refuse the same users again.
  test("--new-run's continue carries the --allow-partial the earlier run needed", async () => {
    fs.writeFileSync(
      path.join(workDir, "export.json"),
      JSON.stringify([...export2, { id: "u3", primary_email_address: "not-an-email" }]),
    );
    stubClerk({ failing: new Set(["u2"]) });
    await run({ ...baseOptions, allowPartial: true });
    const [first] = listRuns(runsDir());
    captured.clear();
    stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

    const error = (await run({ ...baseOptions, newRun: true }).catch(
      (caught: unknown) => caught,
    )) as CliError;

    expect(error.message).toContain(`Drop --new-run to continue run ${first!.id}.`);
    expect(error.examples?.[0]?.command).toContain("--allow-partial");
    expect(error.examples?.[0]?.command).not.toContain("--new-run");
  });

  // --allow-partial would start a run that imports nobody.
  test("--new-run with every user rejected offers the undo, not --allow-partial", async () => {
    fs.writeFileSync(
      path.join(workDir, "export.json"),
      JSON.stringify([...export2, { id: "u3", primary_email_address: "not-an-email" }]),
    );
    await run({ ...baseOptions, allowPartial: true });
    const [first] = listRuns(runsDir());
    captured.clear();
    stubClerk({
      existing: [
        { id: "user_u1", external_id: "u1" },
        { id: "user_u2", external_id: "u2" },
      ],
    });

    const error = (await run({ ...baseOptions, newRun: true }).catch(
      (caught: unknown) => caught,
    )) as CliError;

    expect(error.message).toContain(`Undo run ${first!.id} first (`);
    expect(error.message).not.toContain("import the rest into a new run");
    expect(error.examples?.map((example) => example.description)).toEqual([
      `Undo run ${first!.id} first`,
    ]);
  });

  test("a refusal of a file where no user passes doesn't offer --allow-partial", async () => {
    fs.writeFileSync(
      path.join(workDir, "export.json"),
      JSON.stringify([{ id: "u3", primary_email_address: "not-an-email" }]),
    );

    const error = (await run(baseOptions).catch((caught: unknown) => caught)) as CliError;

    expect(error.exitCode).toBe(EXIT_CODE.USAGE);
    expect(error.message).toContain(
      "with every user rejected, --allow-partial would import nobody",
    );
    expect(error.examples ?? []).toEqual([]);
  });

  // A continue of a run that kept them unverified refuses the flag.
  test("--new-run's continue keeps the earlier run's reservation mode", async () => {
    stubClerk({ failing: new Set(["u2"]) });
    await run(baseOptions);
    const [first] = listRuns(runsDir());
    expect(first?.reserveUnverified).toBe(false);
    captured.clear();
    stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

    const error = (await run({ ...baseOptions, newRun: true, reserveUnverified: true }).catch(
      (caught: unknown) => caught,
    )) as CliError;

    expect(error.message).toContain(`Drop --new-run to continue run ${first!.id}.`);
    expect(error.examples?.[0]?.command).not.toContain("--reserve-unverified");
  });

  // The continue would carry --require-password and leave the same users out.
  test("--new-run --require-password doesn't offer a continue that imports nobody", async () => {
    await run({ ...baseOptions, requirePassword: true });
    stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

    const error = (await run({ ...baseOptions, newRun: true, requirePassword: true }).catch(
      (caught: unknown) => caught,
    )) as CliError;

    expect(error.message).toContain("from this file.");
    expect(error.message).not.toContain("Drop --new-run");
  });

  // They never reach the checks, so the preview has to count them itself.
  test("--require-password counts the users it left out in the --json preview", async () => {
    await run({ ...baseOptions, requirePassword: true, dryRun: true, json: true });

    expect(JSON.parse(captured.out)).toMatchObject({
      dryRun: true,
      withoutPassword: 1,
      checks: { total: 1 },
    });
  });

  test("rejects a user with an unrecognized hasher, naming it", async () => {
    fs.writeFileSync(
      path.join(workDir, "export.json"),
      JSON.stringify([
        {
          id: "u1",
          primary_email_address: "a@x.dev",
          password_digest: "d",
          password_hasher: "rot13",
        },
      ]),
    );

    const error = (await run(baseOptions).catch((caught: unknown) => caught)) as CliError;
    expect(error.message).toContain("1 user would be rejected, so nothing was imported");
    expect(captured.err).toContain('Unknown password hasher "rot13"');
    expect(error.exitCode).toBe(EXIT_CODE.USAGE);
    expect(created()).toHaveLength(0);
  });

  // Printed as the import starts, for a Ctrl-C; the summary doesn't repeat it.
  test("names the run folder once", async () => {
    stubClerk();

    await run(baseOptions);

    const [record] = listRuns(runsDir());
    expect(record).toBeDefined();
    const line = `Run ${record!.id}: ${runDir(runsDir(), record!.id)}`;
    expect(captured.err).toContain(line);
    expect(captured.err.split(line)).toHaveLength(2);
  });

  test("exits 1 when some users failed", async () => {
    stubClerk({ failing: new Set(["u2"]) });

    await run(baseOptions);

    expect(process.exitCode).toBe(1);
    expect(listRuns(runsDir())[0]).toMatchObject({ status: "partial", counts: { failed: 1 } });
  });

  // Clerk may hold a user whose create got no answer, so it isn't a failure:
  // it reads as `runs <id>` reads it, and a continue checks.
  test("counts a create with no answer as not confirmed, not failed", async () => {
    stubClerk({ unanswered: new Set(["u2"]) });

    await run(baseOptions);

    const err = Bun.stripANSI(captured.err);
    expect(err).toContain("Imported: 1");
    expect(err).toContain("Failed: 0");
    expect(err).toContain("Not confirmed: 1");
    expect(process.exitCode).toBe(1);
    // The run is partial, so the next step is the continue that checks.
    expect(err).toContain("to retry them, in the same run");
  });

  test("puts a create with no answer under result.unconfirmed in --json", async () => {
    stubClerk({ unanswered: new Set(["u2"]) });

    await run({ ...baseOptions, json: true });

    expect(JSON.parse(captured.out).result).toMatchObject({
      created: 1,
      failed: 0,
      unconfirmed: 1,
    });
  });

  // Run later, the key may no longer be exported: the steps name it as a
  // placeholder, as `runs <id>` does, rather than nothing.
  test("after failures with an exported key, the retry and undo name the key", async () => {
    stubClerk({ failing: new Set(["u2"]) });
    const previous = process.env.CLERK_SECRET_KEY;
    process.env.CLERK_SECRET_KEY = "sk_test_x";
    try {
      await run({ source: "clerk", input: "export.json", yes: true });
    } finally {
      if (previous === undefined) delete process.env.CLERK_SECRET_KEY;
      else process.env.CLERK_SECRET_KEY = previous;
    }

    const [record] = listRuns(runsDir());
    const err = Bun.stripANSI(captured.err);
    expect(err).toContain("--source clerk --secret-key <key> --yes` to retry them");
    expect(err).toContain(`\`clerk migrate undo ${record!.id} --secret-key <key>\``);
  });

  // `runs` reads only a runs folder; the retry is the same import, which
  // continues this run, so it drops --new-run.
  test("after failures, names the runs listing and the import that retries them", async () => {
    stubClerk({ failing: new Set(["u2"]) });
    const dir = path.join(workDir, "runs");

    await run({ ...baseOptions, runsDir: dir, newRun: true });

    const [record] = listRuns(dir);
    const err = Bun.stripANSI(captured.err);
    expect(err).toContain(`\`clerk migrate runs ${record!.id} --runs-dir ${dir}\``);
    expect(err).toContain(
      `\`clerk migrate import export.json --source clerk --secret-key <key> --runs-dir ${dir} --yes\` to retry them`,
    );
    expect(err).not.toContain("--new-run");
  });

  // Tests run non-TTY, the same signal an agent gives.
  describe("without a file or a source", () => {
    test("names what to pass rather than prompting for the file", async () => {
      await expect(run({ source: "clerk", yes: true, secretKey: "sk_test_x" })).rejects.toThrow(
        /needs the file to import, or the export run that wrote it, and cannot prompt here/,
      );
      expect(requests).toHaveLength(0);
    });

    test("asks for --source when the file does not name its own", async () => {
      await expect(
        run({ input: "export.json", yes: true, secretKey: "sk_test_x" }),
      ).rejects.toThrow(/Missing --source/);
    });
  });

  describe("checks", () => {
    test("a reject stops the import, with the command that imports the rest", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([...export2, { id: "u3" }]),
      );

      const error = (await run(baseOptions).catch((caught: unknown) => caught)) as CliError;

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain("1 user would be rejected, so nothing was imported");
      // An agent reading only the error learns why.
      expect(error.message).toMatch(/nothing was imported\. Reason: .+\. Fix them/);
      expect(error.examples?.[0]?.command).toContain("--allow-partial --yes");
      expect(created()).toHaveLength(0);
      expect(listRuns(runsDir())).toHaveLength(0);
    });

    test("with several reasons, names the most common and points --json at the rest", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          ...export2,
          { id: "u3" },
          { id: "u4" },
          {
            id: "u5",
            primary_email_address: "e@x.dev",
            password_digest: "d",
            password_hasher: "rot13",
          },
        ]),
      );

      const error = (await run({ ...baseOptions, json: true }).catch(
        (caught: unknown) => caught,
      )) as CliError;

      expect(error.message).toContain("3 users would be rejected, so nothing was imported");
      expect(error.message).toMatch(/Most common reason \(2\): .+; and 1 other reason\./);
      expect(error.message).toContain("See `checks.rejects` for each user.");
    });

    // "will create 0 users" hides that the run records the rest as skipped.
    test("--allow-partial without --yes names the users it would skip", async () => {
      fs.writeFileSync(path.join(workDir, "export.json"), JSON.stringify([{ id: "u3" }]));

      await expect(run({ ...baseOptions, allowPartial: true, yes: false })).rejects.toThrow(
        "will create 0 users and skip 1 user. Pass --yes to confirm.",
      );
    });

    test("--allow-partial imports the rest and records each reject as skipped", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([...export2, { id: "u3" }]),
      );

      await run({ ...baseOptions, allowPartial: true });

      expect(created()).toEqual(["u1", "u2"]);
      const [record] = listRuns(runsDir());
      expect(record).toMatchObject({ status: "partial", counts: { created: 2, skipped: 1 } });
      expect(latestUserLines(runsDir(), record!.id).get("u3")).toMatchObject({
        status: "skipped",
        reason: expect.stringContaining("invalid:"),
      });
      // The operator accepted the skips; only a failed user exits 1.
      expect(process.exitCode).toBe(0);
    });

    test("--dry-run writes nothing, and exits 2 when the import would be refused", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([...export2, { id: "u3" }]),
      );

      await run({ ...baseOptions, dryRun: true });

      expect(created()).toHaveLength(0);
      expect(listRuns(runsDir())).toHaveLength(0);
      expect(captured.err).toContain("Dry run: nothing was written.");
      // Said in words, not only by the exit code.
      expect(Bun.stripANSI(captured.err)).toContain(
        "The import would refuse: 1 user would be rejected. Fix them, or pass --allow-partial to import the rest and record them as skipped.",
      );
      expect(process.exitCode).toBe(2);
    });

    // The real run's next step: printed by the gutter for a person, and
    // straight to the log for an agent, whose gutter drops it.
    const MODES = ["human", "agent"] as const;
    test.each([...MODES])(
      "a refused --dry-run gives the --allow-partial command (%s)",
      async (mode) => {
        fs.writeFileSync(
          path.join(workDir, "export.json"),
          JSON.stringify([...export2, { id: "u3" }]),
        );
        setMode(mode);
        try {
          await run({ ...baseOptions, dryRun: true });
        } finally {
          _resetMode();
        }

        expect(Bun.stripANSI(captured.err)).toMatch(/→ .*--allow-partial --yes/);
      },
    );

    test("--dry-run --json says the import would be refused", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([...export2, { id: "u3" }]),
      );

      await run({ ...baseOptions, dryRun: true, json: true });

      // The real run's advice and commands, for an agent to act on.
      expect(JSON.parse(captured.out)).toMatchObject({
        dryRun: true,
        refused: true,
        advice: "Fix them, or pass --allow-partial to import the rest and record them as skipped.",
        steps: [
          {
            command: expect.stringContaining("--allow-partial --yes"),
            description: "Import the users that pass",
          },
        ],
      });
    });

    test("--dry-run exits 0 when nothing would be rejected", async () => {
      await run({ ...baseOptions, dryRun: true });

      expect(created()).toHaveLength(0);
      expect(process.exitCode).toBe(0);
    });

    test("a user whose only email is unverified is rejected where email is required, with a fix", async () => {
      stubClerk({
        settings: {
          attributes: { email_address: { enabled: true, required: true } },
          // A way in besides a password, so users without one import.
          enterprise_sso: { enabled: true },
        },
      });
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev" },
          { id: "u2", unverified_email_addresses: "b@x.dev" },
        ]),
      );

      await run({ ...baseOptions, dryRun: true });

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
      await run({ ...baseOptions, dryRun: true, json: true });
      expect(JSON.parse(captured.out)).toMatchObject({
        checks: { placeholders: { APP_ID: "the app's ID: `clerk apps list` shows it" } },
      });
    });

    // Reserved meets the requirement, so neither the reject nor the fix applies.
    test("with --reserve-unverified, an unverified-only user is neither rejected nor a fix", async () => {
      stubClerk({
        settings: {
          attributes: { email_address: { enabled: true, required: true } },
          // A way in besides a password, so users without one import.
          enterprise_sso: { enabled: true },
        },
      });
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev" },
          { id: "u2", unverified_email_addresses: "b@x.dev" },
        ]),
      );

      await run({ ...baseOptions, dryRun: true, reserveUnverified: true });

      expect(captured.err).not.toContain("only has an unverified email");
      expect(captured.err).not.toContain("required_for_sign_up");
      expect(process.exitCode).toBe(0);
    });

    test("legal consent: refused without --skip-legal-checks, sent with skip_legal_checks with it", async () => {
      stubClerk({
        settings: {
          attributes: { email_address: { enabled: true } },
          sign_up: { legal_consent_enabled: true },
          // A way in besides a password, so users without one import.
          enterprise_sso: { enabled: true },
        },
      });

      const error = (await run(baseOptions).catch((caught: unknown) => caught)) as CliError;
      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(captured.err).toContain("no legal acceptance on record");
      expect(created()).toEqual([]);

      await run({ ...baseOptions, skipLegalChecks: true });
      const bodies = requests
        .filter((r) => r.method === "POST" && r.url.endsWith("/v1/users"))
        .map((r) => r.body);
      expect(bodies).toEqual([
        expect.objectContaining({ external_id: "u1", skip_legal_checks: true }),
        expect.objectContaining({ external_id: "u2", skip_legal_checks: true }),
      ]);
    });

    test("a user already in the instance is rejected", async () => {
      stubClerk({
        existing: [{ id: "user_old", email_addresses: [{ email_address: "b@x.dev" }] }],
      });

      await run({ ...baseOptions, dryRun: true });

      expect(captured.err).toContain("email is already used by a user in the instance");
      expect(Bun.stripANSI(captured.err)).toContain("u2");
    });

    test("the dev quota rejects users past the headroom; --allow-partial imports up to it", async () => {
      stubClerk({ count: 99 });

      expect(await exitCodeOf(run(baseOptions))).toBe(EXIT_CODE.USAGE);
      expect(created()).toHaveLength(0);

      await run({ ...baseOptions, allowPartial: true });
      expect(created()).toEqual(["u1"]);
      const [record] = listRuns(runsDir());
      expect(latestUserLines(runsDir(), record!.id).get("u2")?.reason).toContain("100-user limit");
    });

    // Clerk enforces the limit it reports, so it binds a production key too,
    // and the count is read to measure the headroom against it.
    test("holds the import to the limit the instance reports, and says where it came from", async () => {
      stubClerk({ count: 1, maxAllowedUsers: 2 });

      await run({ ...baseOptions, secretKey: "sk_live_x", dryRun: true, json: true });

      expect(JSON.parse(captured.out)).toMatchObject({
        checks: { quota: { existing: 1, limit: 2, limitSource: "instance", headroom: 1, over: 1 } },
      });
      expect(requests.some((r) => r.url.endsWith("/v1/users/count"))).toBe(true);
    });

    test("supabase users whose only provider is disabled are rejected", async () => {
      stubClerk({
        settings: {
          attributes: { email_address: { enabled: true } },
          social: { oauth_google: { enabled: true } },
          // A way in besides a password, so users without one import.
          enterprise_sso: { enabled: true },
        },
      });
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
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
        ]),
      );

      await run({ ...baseOptions, source: "supabase", dryRun: true });

      expect(captured.err).toContain("only signs in with Discord, which is not enabled in Clerk");
      expect(captured.err).toContain(
        "1 user signed in with Discord, which is not enabled in Clerk",
      );
    });

    // A user the source skips is nobody to bring across: without
    // --allow-partial the rest still import, and the run says who was left out.
    test("imports the rest past a user the source skips, and records the skip", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "sb1", email: "a@x.dev", email_confirmed_at: "2024-01-01 00:00:00+00" },
          {
            id: "sb2",
            email: "b@x.dev",
            email_confirmed_at: "2024-01-01 00:00:00+00",
            deleted_at: "2026-01-01 00:00:00+00",
          },
        ]),
      );

      await run({ ...baseOptions, source: "supabase", json: true });

      expect(created()).toEqual(["sb1"]);
      const out = JSON.parse(captured.out);
      expect(out.checks.rejects).toEqual([]);
      expect(out.checks.skipped).toEqual([
        { sourceId: "sb2", reason: "deleted in Supabase", inFile: true },
      ]);
      expect(out.result.skipped).toBe(1);
      const [record] = listRuns(runsDir());
      expect(latestUserLines(runsDir(), record!.id).get("sb2")).toMatchObject({
        status: "skipped",
        reason: "deleted in Supabase",
        code: "source_skip",
      });
      // Everyone meant to come across did: nothing makes the run partial.
      expect(record?.status).toBe("complete");
      // Unset or 0: either is a clean exit, whichever test ran before.
      expect(process.exitCode ?? 0).toBe(0);

      // So the same import again has nothing to continue.
      captured.clear();
      await run({ ...baseOptions, source: "supabase", json: true });
      expect(JSON.parse(captured.out)).toMatchObject({ alreadyImported: true });
      expect(created()).toEqual(["sb1"]);
    });

    test("names the fields Clerk won't store", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify(export2.map((user) => ({ ...user, department: "Sales" }))),
      );

      await run({ ...baseOptions, dryRun: true });

      expect(captured.err).toContain("Clerk won't store: department (2 users)");
    });
  });

  describe("consent", () => {
    test("without --yes where nobody can be asked: the preview, then exit 2 with the command", async () => {
      const error = (await run({ ...baseOptions, yes: false }).catch(
        (caught: unknown) => caught,
      )) as CliError;

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain(". Pass --yes to confirm");
      expect(error.examples?.[0]?.command).toBe(
        "clerk migrate import export.json --source clerk --secret-key <key> --yes",
      );
      expect(captured.err).toContain("Checks");
      expect(created()).toHaveLength(0);
    });

    test("--json --yes returns { target, run, checks, result }", async () => {
      await run({ ...baseOptions, json: true });

      expect(JSON.parse(captured.out)).toMatchObject({
        target: { instanceId: "ins_1" },
        run: { kind: "import", status: "complete" },
        checks: { total: 2, importable: 2, rejects: [] },
        result: { created: 2, failed: 0, skipped: 0 },
      });
    });

    // An agent reads stderr as text.
    test("--json leaves colour codes out of stderr", async () => {
      await run({ ...baseOptions, json: true });
      expect(captured.err).not.toContain("\x1b[");
    });

    test("--json without --yes returns the preview with consent required, and exits 2", async () => {
      expect(await exitCodeOf(run({ ...baseOptions, yes: false, json: true }))).toBe(
        EXIT_CODE.USAGE,
      );
      expect(JSON.parse(captured.out)).toMatchObject({
        consent: "required",
        checks: { importable: 2 },
      });
      expect(created()).toHaveLength(0);
    });
  });

  // The two `--json` outcomes that stop before a run exists: each says why,
  // with `run: null`.
  describe("--json, stopped before any run", () => {
    test("a refused import reports refused, and exits 2", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([...export2, { id: "u3" }]),
      );
      expect(await exitCodeOf(run({ ...baseOptions, json: true }))).toBe(EXIT_CODE.USAGE);
      // The dry run's advice and commands, on stdout for an agent to act on.
      expect(JSON.parse(captured.out)).toMatchObject({
        run: null,
        refused: true,
        advice: "Fix them, or pass --allow-partial to import the rest and record them as skipped.",
        steps: [{ command: expect.stringContaining("--allow-partial --yes") }],
      });
      expect(created()).toHaveLength(0);
    });

    test("a file with nobody to import reports nothingToImport", async () => {
      fs.writeFileSync(path.join(workDir, "export.json"), "[]");
      await run({ ...baseOptions, json: true });
      expect(JSON.parse(captured.out)).toMatchObject({ run: null, nothingToImport: true });
      expect(created()).toHaveLength(0);
    });
  });

  describe("stopped part-way", () => {
    // `importUsers` returns normally on a Ctrl-C; the run must not read as done.
    test("a Ctrl-C after the first create leaves the run unfinished, as interrupted", async () => {
      process.env.CLERK_MIGRATE_CONCURRENCY_LIMIT = "1";
      const clerk = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const response = await clerk(input, init);
        if (init?.method === "POST" && new URL(input.toString()).pathname === "/v1/users") {
          beginInterrupt();
          abortInFlight();
        }
        return response;
      }) as typeof fetch;
      try {
        // Thrown, so the gutter closes as paused rather than done.
        await expect(run(baseOptions)).rejects.toThrow();
      } finally {
        _resetInterruptState();
        delete process.env.CLERK_MIGRATE_CONCURRENCY_LIMIT;
      }

      const [record] = listRuns(runsDir());
      // The run folder is the only record of who was created.
      expect(captured.err).toContain(`Run ${record?.id}: `);
      expect(record?.finishedAt).toBeUndefined();
      expect(fs.existsSync(path.join(runsDir(), record?.id ?? "", "lock"))).toBe(false);
      expect(created()).toHaveLength(1);
    });

    test("the user quota leaves the rest not sent, and the run partial", async () => {
      stubClerk();
      const clerk = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
        init?.method === "POST" && new URL(input.toString()).pathname === "/v1/users"
          ? Response.json(
              {
                errors: [
                  {
                    code: "user_quota_exceeded",
                    message: "user quota exceeded",
                    long_message: "You have reached your limit of 100 users.",
                  },
                ],
              },
              { status: 403 },
            )
          : clerk(input, init)) as typeof fetch;
      process.env.CLERK_MIGRATE_CONCURRENCY_LIMIT = "1";
      try {
        await run({ ...baseOptions, json: true });
      } finally {
        delete process.env.CLERK_MIGRATE_CONCURRENCY_LIMIT;
      }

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
    });

    // In the summary, after the progress bar: printed mid-run, the bar redrew
    // over it.
    test("the summary says why the import stopped", async () => {
      stubClerk();
      const clerk = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
        init?.method === "POST" && new URL(input.toString()).pathname === "/v1/users"
          ? Response.json(
              {
                errors: [
                  {
                    code: "user_quota_exceeded",
                    message: "user quota exceeded",
                    long_message: "You have reached your limit of 100 users.",
                  },
                ],
              },
              { status: 403 },
            )
          : clerk(input, init)) as typeof fetch;
      await run(baseOptions);

      const err = Bun.stripANSI(captured.err);
      expect(err).toContain("Not sent: 1");
      expect(err).toContain(
        "No more users were sent. Once the limit is raised, run the import again to send them.",
      );
    });
  });

  // An unverified phone attached after the create, refused for its country:
  // the user imports without it, and the summary explains the blocklist.
  describe("an attached phone Clerk refuses for its country", () => {
    const COUNTRY =
      "Phone numbers from this country (France) are currently not supported. For more information, please contact support.";

    beforeEach(() => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev", unverified_phone_numbers: "+33612345678" },
        ]),
      );
      const clerk = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST" && new URL(input.toString()).pathname === "/v1/phone_numbers") {
          return Response.json(
            {
              errors: [
                { code: "unsupported_country_code", message: "unsupported", long_message: COUNTRY },
              ],
            },
            { status: 403 },
          );
        }
        return clerk(input, init);
      }) as typeof fetch;
    });

    test("adds the SMS note to the summary", async () => {
      await run(baseOptions);
      const err = Bun.stripANSI(captured.err);
      expect(err).toContain("Failed: 0");
      expect(err).toContain("Imported without an email or phone Clerk refused:");
      expect(err).toContain("Development instances block SMS");
    });

    test("adds the SMS note to result.notes in --json", async () => {
      await run({ ...baseOptions, json: true });
      const { result } = JSON.parse(captured.out) as { result: { notes: string[] } };
      expect(result.notes.some((note) => note.includes("Development instances block SMS"))).toBe(
        true,
      );
    });
  });

  describe("a phone Clerk refuses", () => {
    const COUNTRY =
      "Phone numbers from this country (France) are currently not supported. For more information, please contact support.";

    beforeEach(() => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev", primary_phone_number: "+33612345678" },
        ]),
      );
      const clerk = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
        const isCreate =
          init?.method === "POST" && new URL(input.toString()).pathname === "/v1/users";
        if (isCreate && body.phone_number) {
          requests.push({ method: "POST", url: input.toString(), body });
          return Response.json(
            {
              errors: [
                { code: "unsupported_country_code", message: "unsupported", long_message: COUNTRY },
              ],
            },
            { status: 403 },
          );
        }
        return clerk(input, init);
      }) as typeof fetch;
    });

    // The user imports, so it is no failure, but the phone is gone.
    test("is counted in the summary, with the SMS note", async () => {
      await run(baseOptions);
      const err = Bun.stripANSI(captured.err);
      expect(err).toContain("Failed: 0");
      expect(err).toContain(`Imported without their phone:\n  1 user: ${COUNTRY}`);
      expect(err).toContain("Development instances block SMS");
    });

    test("is a warning in --json", async () => {
      await run({ ...baseOptions, json: true });
      expect(JSON.parse(captured.out)).toMatchObject({
        result: {
          created: 1,
          failed: 0,
          errors: [],
          warnings: [{ warning: `imported without their phone: ${COUNTRY}`, count: 1 }],
        },
      });
    });
  });

  // Created, then an extra email Clerk refused: imported, but without it.
  describe("an email Clerk refuses once the user exists", () => {
    const TAKEN = "That email address is taken. Please try another.";

    beforeEach(() => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev", unverified_email_addresses: "b@x.dev" },
        ]),
      );
      const clerk = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const { pathname } = new URL(input.toString());
        if (pathname === "/v1/email_addresses") {
          return Response.json(
            { errors: [{ code: "form_identifier_exists", message: "taken", long_message: TAKEN }] },
            { status: 422 },
          );
        }
        // The lookup a taken attach makes: this user holds only its primary.
        if (init?.method === "GET" && /^\/v1\/users\/user_[^/]+$/.test(pathname)) {
          return Response.json({
            id: pathname.split("/").pop(),
            email_addresses: [{ email_address: "a@x.dev" }],
            phone_numbers: [],
          });
        }
        return clerk(input, init);
      }) as typeof fetch;
    });

    test("is counted in the summary", async () => {
      await run(baseOptions);
      const err = Bun.stripANSI(captured.err);
      expect(err).toContain("Failed: 0");
      expect(err).toContain(
        `Imported without an email or phone Clerk refused:\n  1 user: unverified email: ${TAKEN}`,
      );
    });

    test("is a warning in --json", async () => {
      await run({ ...baseOptions, json: true });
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
    });
  });

  describe("continuing an earlier run", () => {
    test("a complete run is not imported again", async () => {
      await run(baseOptions);
      requests = [];

      await run(baseOptions);

      expect(created()).toHaveLength(0);
      expect(captured.err).toContain("Already imported in run");
      expect(listRuns(runsDir())).toHaveLength(1);
    });

    test("--new-run imports it again as a new run", async () => {
      await run(baseOptions);
      requests = [];

      await run({ ...baseOptions, newRun: true });

      expect(created()).toEqual(["u1", "u2"]);
      expect(listRuns(runsDir())).toHaveLength(2);
    });

    test("a dry run says what it would start or continue", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run({ ...baseOptions, dryRun: true });
      expect(captured.err).toContain("Would start a new run.");
      expect(captured.err).not.toContain("Starting a new run.");

      await run(baseOptions);
      const [first] = listRuns(runsDir());
      process.exitCode = 0;
      captured.clear();
      await run({ ...baseOptions, dryRun: true });
      expect(captured.err).toContain(`Would continue run ${first!.id}, which finished partial`);
      expect(captured.err).not.toContain("Continuing run");
    });

    // The steps are run later: they need the key this attempt used, not the
    // first one's `.env`, which may not be there.
    test("a continue records its own key source, which its next steps carry", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      patchRun(runsDir(), first!.id, { target: { ...first!.target, keySource: ".env" } });

      process.exitCode = 0;
      captured.clear();
      await run(baseOptions);

      expect(readRun(runsDir(), first!.id)?.target.keySource).toBe("--secret-key");
      expect(Bun.stripANSI(captured.err)).toContain("--secret-key <key> --yes` to retry them");
    });

    // The run stays under the first attempt's stand-in, which no `--instance`
    // resolves, and a bare `--app` resolves development: the key reaches it.
    test("a stand-in run continued with --app carries the key, not a bare --app", async () => {
      const application = spyOn(plapi, "fetchApplication").mockResolvedValue({
        application_id: "app_1",
        instances: [
          { instance_id: "ins_dev", environment_type: "development", secret_key: "sk_test_dev" },
          { instance_id: "ins_1", environment_type: "production", secret_key: "sk_live_x" },
        ],
      } as never);
      process.env.CLERK_PLATFORM_API_KEY = "ak_x";
      try {
        stubClerk({ failing: new Set(["u2"]), instanceDown: true });
        await run({ ...baseOptions, secretKey: "sk_live_x" });
        const [first] = listRuns(runsDir());

        process.exitCode = 0;
        captured.clear();
        stubClerk({ failing: new Set(["u2"]) });
        await run({
          source: "clerk",
          input: "export.json",
          yes: true,
          app: "app_1",
          instance: "prod",
        });

        expect(listRuns(runsDir())).toHaveLength(1);
        expect(readRun(runsDir(), first!.id)?.target.keySource).toBe("--app");
        const err = Bun.stripANSI(captured.err);
        expect(err).toContain("--secret-key <key> --yes` to retry them");
        expect(err).not.toContain("--app app_1");
      } finally {
        application.mockRestore();
        delete process.env.CLERK_PLATFORM_API_KEY;
      }
    });

    // Created, but its second email never attached: the run is partial, and
    // the import says so and offers the continue that attaches it.
    test("an attach with no answer is reported, with the continue", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev", unverified_email_addresses: "b@x.dev" },
        ]),
      );
      const clerk = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
        new URL(input.toString()).pathname === "/v1/email_addresses"
          ? new Response("boom", { status: 503 })
          : clerk(input, init)) as typeof fetch;

      await run(baseOptions);

      expect(listRuns(runsDir())[0]).toMatchObject({ status: "partial", counts: { pending: 1 } });
      const err = Bun.stripANSI(captured.err);
      expect(err).toContain("Identifiers left to attach: 1 user");
      expect(err).toContain("--secret-key <key> --yes` to retry them");

      // Without --yes, the consent names the attach, not just "0 users".
      globalThis.fetch = clerk;
      const error = (await run({ ...baseOptions, yes: false }).catch(
        (caught: unknown) => caught,
      )) as CliError;
      expect(error.message).toContain("will create 0 users, attach identifiers to 1 user.");

      // The --json refusal counts them too, as it counts --require-password's.
      captured.clear();
      await run({ ...baseOptions, yes: false, json: true }).catch(() => undefined);
      expect(JSON.parse(captured.out)).toMatchObject({ consent: "required", attachOnly: 1 });
    });

    // u1 created with its second email left to attach, u2 refused: the
    // continue creates one user and only attaches to the other.
    async function partialRun(): Promise<void> {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev", unverified_email_addresses: "b@x.dev" },
          { id: "u2", primary_email_address: "c@x.dev" },
        ]),
      );
      stubClerk({ failing: new Set(["u2"]) });
      const clerk = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
        new URL(input.toString()).pathname === "/v1/email_addresses"
          ? new Response("boom", { status: 503 })
          : clerk(input, init)) as typeof fetch;
      await run(baseOptions);
      process.exitCode = 0;
      captured.clear();
      stubClerk();
    }

    test("a continue counts a user it only attaches to apart from the ones it creates", async () => {
      await partialRun();

      await run(baseOptions);

      const err = Bun.stripANSI(captured.err);
      expect(err).toContain("1 user already imported gets the identifiers left to attach.");
      expect(err).not.toContain("left alone");
      expect(err).toContain("Imported: 1");
      expect(err).toContain("Finished attaching: 1");
      expect(err).not.toContain("Identifiers left to attach");
    });

    // Still pending after the continue: nothing finished, and the summary
    // says what's left instead.
    test("a continue doesn't count an attach that fails again as finished", async () => {
      await partialRun();
      const clerk = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
        new URL(input.toString()).pathname === "/v1/email_addresses"
          ? new Response("boom", { status: 503 })
          : clerk(input, init)) as typeof fetch;

      await run(baseOptions);

      const err = Bun.stripANSI(captured.err);
      expect(err).not.toContain("Finished attaching");
      expect(err).toContain("Identifiers left to attach: 1 user");
    });

    // Refused, not attached: nothing is pending, but nothing finished either.
    test("a continue doesn't count an attach Clerk refuses as finished", async () => {
      await partialRun();
      const clerk = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
        new URL(input.toString()).pathname === "/v1/email_addresses"
          ? Response.json(
              { errors: [{ code: "form_identifier_exists", message: "That email is taken." }] },
              { status: 422 },
            )
          : clerk(input, init)) as typeof fetch;

      await run(baseOptions);

      expect(Bun.stripANSI(captured.err)).not.toContain("Finished attaching");
    });

    test("a continue puts a user it only attaches to under result.attached in --json", async () => {
      await partialRun();

      await run({ ...baseOptions, json: true });

      expect(JSON.parse(captured.out).result).toMatchObject({ created: 1, attached: 1 });
    });

    // A skip the checks named a fix for imports once the setting changes: the
    // import offers the same continue `runs <id>` does, and it finishes the run.
    test("a run left partial only by skips offers the continue, which finishes it", async () => {
      const settings = (required: boolean) => ({
        attributes: { email_address: { enabled: true, required } },
        enterprise_sso: { enabled: true },
      });
      stubClerk({ settings: settings(true) });
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev" },
          { id: "u2", unverified_email_addresses: "b@x.dev" },
        ]),
      );
      await run({ ...baseOptions, allowPartial: true });
      const [first] = listRuns(runsDir());
      expect(first).toMatchObject({ status: "partial", counts: { created: 1, skipped: 1 } });
      expect(Bun.stripANSI(captured.err)).toContain("--secret-key <key> --yes` to retry them");

      requests = [];
      stubClerk({ settings: settings(false) });
      await run({ ...baseOptions, allowPartial: true });

      expect(created()).toEqual(["u2"]);
      expect(readRun(runsDir(), first!.id)?.status).toBe("complete");
    });

    test("a partial run retries only the users that did not make it, in the same run", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());

      requests = [];
      process.exitCode = 0;
      stubClerk();
      await run(baseOptions);

      expect(created()).toEqual(["u2"]);
      expect(captured.err).toContain(`Continuing run ${first!.id}, which finished partial`);
      const runs = listRuns(runsDir());
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ id: first!.id, status: "complete", counts: { created: 2 } });
    });

    test("an interrupted run skips the users it already created", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      // A crash never writes a finish time.
      const record = readRun(runsDir(), first!.id)!;
      delete record.finishedAt;
      fs.writeFileSync(path.join(runsDir(), first!.id, "run.json"), JSON.stringify(record));

      requests = [];
      process.exitCode = 0;
      stubClerk();
      await run(baseOptions);

      expect(created()).toEqual(["u2"]);
      expect(captured.err).toContain("which was interrupted");
    });

    /** Rewrites a finished run as one a crash stopped: no finish time. */
    const interrupt = (id: string, patch: Record<string, unknown> = {}) => {
      const record = readRun(runsDir(), id)!;
      delete record.finishedAt;
      fs.writeFileSync(
        path.join(runsDir(), id, "run.json"),
        JSON.stringify({ ...record, ...patch }),
      );
    };

    // The create went out and the run stopped before the answer came back.
    test("an interrupted run adopts a user Clerk created with no ID on record", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      fs.appendFileSync(
        path.join(runsDir(), first!.id, "users.ndjson"),
        `${JSON.stringify({ sourceId: "u2", status: "creating" })}\n`,
      );
      interrupt(first!.id);

      requests = [];
      process.exitCode = 0;
      stubClerk({
        existing: [
          { id: "user_found", external_id: "u2", private_metadata: { clerkMigrateRun: first!.id } },
        ],
      });
      await run(baseOptions);

      expect(created()).toEqual([]);
      expect(captured.err).toContain("1 user whose create was cut off is already in the instance");
      expect(latestUserLines(runsDir(), first!.id).get("u2")).toMatchObject({
        status: "created",
        clerkId: "user_found",
      });
      expect(readRun(runsDir(), first!.id)?.status).toBe("complete");
    });

    // The `creating` line records what the create did; a continued run reads it
    // back rather than guessing from this run's flags.
    test("an adopted user whose create reserved its unverified email gets no attach for it", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev" },
          { id: "u2", primary_email_address: "b@x.dev", unverified_email_addresses: "c@x.dev" },
        ]),
      );
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      fs.appendFileSync(
        path.join(runsDir(), first!.id, "users.ndjson"),
        `${JSON.stringify({ sourceId: "u2", status: "creating", reserved: true })}\n`,
      );
      interrupt(first!.id);

      requests = [];
      process.exitCode = 0;
      stubClerk({
        existing: [
          { id: "user_found", external_id: "u2", private_metadata: { clerkMigrateRun: first!.id } },
        ],
      });
      await run(baseOptions);

      expect(created()).toEqual([]);
      expect(requests.filter((r) => r.url.endsWith("/v1/email_addresses"))).toEqual([]);
      expect(latestUserLines(runsDir(), first!.id).get("u2")).toMatchObject({
        status: "created",
        clerkId: "user_found",
      });
    });

    // The retry after a refused phone sent without the reserved phones, and was
    // cut off: they are attached, the reserved email isn't sent again.
    test("an adopted user gets the reserved phones its cut-off retry left out", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev" },
          {
            id: "u2",
            primary_email_address: "b@x.dev",
            unverified_email_addresses: "c@x.dev",
            unverified_phone_numbers: "+31612345678",
          },
        ]),
      );
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      fs.appendFileSync(
        path.join(runsDir(), first!.id, "users.ndjson"),
        `${JSON.stringify({
          sourceId: "u2",
          status: "creating",
          reserved: true,
          pending: [{ kind: "phone", value: "+31612345678", verified: false }],
        })}\n`,
      );
      interrupt(first!.id);

      requests = [];
      process.exitCode = 0;
      stubClerk({
        existing: [
          { id: "user_found", external_id: "u2", private_metadata: { clerkMigrateRun: first!.id } },
        ],
      });
      await run(baseOptions);

      expect(created()).toEqual([]);
      expect(requests.filter((r) => r.url.endsWith("/v1/email_addresses"))).toEqual([]);
      expect(
        requests.filter((r) => r.url.endsWith("/v1/phone_numbers")).map((r) => r.body),
      ).toEqual([
        { user_id: "user_found", phone_number: "+31612345678", primary: false, verified: false },
      ]);
    });

    // The retry without a refused phone was cut off: the continue that adopts
    // the user reads the reason from that `creating` line, and still warns.
    test("an adopted user keeps the phone its cut-off retry went without", async () => {
      const reason = "Phone numbers from this country (Netherlands) are currently not supported.";
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev" },
          { id: "u2", primary_email_address: "b@x.dev", primary_phone_number: "+31612345678" },
        ]),
      );
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      fs.appendFileSync(
        path.join(runsDir(), first!.id, "users.ndjson"),
        `${JSON.stringify({ sourceId: "u2", status: "creating", phoneRefused: reason })}\n`,
      );
      interrupt(first!.id);

      requests = [];
      process.exitCode = 0;
      captured.clear();
      stubClerk({
        existing: [
          { id: "user_found", external_id: "u2", private_metadata: { clerkMigrateRun: first!.id } },
        ],
      });
      await run(baseOptions);

      expect(created()).toEqual([]);
      expect(latestUserLines(runsDir(), first!.id).get("u2")).toMatchObject({
        status: "created",
        clerkId: "user_found",
        phoneRefused: reason,
      });
      expect(Bun.stripANSI(captured.err)).toContain(
        `Imported without their phone:\n  1 user: ${reason}`,
      );
    });

    // A reserved create with no answer: its latest line has to keep `reserved`,
    // or the continue adopts the user as unreserved and attaches the email
    // Clerk already holds reserved.
    test("adopts a reserved create that got no answer as reserved", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev" },
          { id: "u2", primary_email_address: "b@x.dev", unverified_email_addresses: "c@x.dev" },
        ]),
      );
      stubClerk({ unanswered: new Set(["u2"]) });
      await run({ ...baseOptions, reserveUnverified: true });
      const [first] = listRuns(runsDir());
      expect(latestUserLines(runsDir(), first!.id).get("u2")).toMatchObject({
        status: "creating",
        reserved: true,
      });

      requests = [];
      process.exitCode = 0;
      stubClerk({
        existing: [
          { id: "user_found", external_id: "u2", private_metadata: { clerkMigrateRun: first!.id } },
        ],
      });
      await run({ ...baseOptions, reserveUnverified: true });

      expect(created()).toEqual([]);
      expect(requests.filter((r) => r.url.endsWith("/v1/email_addresses"))).toEqual([]);
      expect(latestUserLines(runsDir(), first!.id).get("u2")).toMatchObject({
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
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { id: "u1", primary_email_address: "a@x.dev" },
          { id: "u2", unverified_email_addresses: "c@x.dev" },
        ]),
      );
      stubClerk({ settings, failing: new Set(["u2"]) });
      await run({ ...baseOptions, reserveUnverified: true });
      const [first] = listRuns(runsDir());
      fs.appendFileSync(
        path.join(runsDir(), first!.id, "users.ndjson"),
        `${JSON.stringify({ sourceId: "u2", status: "creating", reserved: true })}\n`,
      );
      interrupt(first!.id);

      requests = [];
      process.exitCode = 0;
      stubClerk({
        settings,
        existing: [
          { id: "user_found", external_id: "u2", private_metadata: { clerkMigrateRun: first!.id } },
        ],
      });
      await run(baseOptions);

      expect(latestUserLines(runsDir(), first!.id).get("u2")).toMatchObject({
        status: "created",
        clerkId: "user_found",
      });
    });

    // A reject would stop a create; an adopted user needs none. Rejected, it
    // stayed `creating` and the run could never finish.
    test("an adopted user a check would reject still finishes the run", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      fs.appendFileSync(
        path.join(runsDir(), first!.id, "users.ndjson"),
        `${JSON.stringify({ sourceId: "u2", status: "creating" })}\n`,
      );
      interrupt(first!.id);

      requests = [];
      process.exitCode = 0;
      stubClerk({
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
      await run(baseOptions);

      expect(latestUserLines(runsDir(), first!.id).get("u2")).toMatchObject({
        status: "created",
        clerkId: "user_found",
      });
      expect(readRun(runsDir(), first!.id)?.status).toBe("complete");
    });

    // Same source ID, but no marker from this run: an app or another tool's
    // user, so it is never adopted.
    test("an interrupted run does not adopt a match without its marker", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      fs.appendFileSync(
        path.join(runsDir(), first!.id, "users.ndjson"),
        `${JSON.stringify({ sourceId: "u2", status: "creating" })}\n`,
      );
      interrupt(first!.id);

      requests = [];
      process.exitCode = 0;
      stubClerk({
        existing: [{ id: "user_theirs", external_id: "u2", private_metadata: {} }],
      });
      await run({ ...baseOptions, allowPartial: true });

      expect(created()).toEqual([]);
      expect(captured.err).not.toContain("whose create was cut off");
      expect(latestUserLines(runsDir(), first!.id).get("u2")).toMatchObject({
        status: "skipped",
        reason: "already in the instance, with this source ID",
      });
    });

    test("an interrupted run creates a user whose in-flight create never landed", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      fs.appendFileSync(
        path.join(runsDir(), first!.id, "users.ndjson"),
        `${JSON.stringify({ sourceId: "u2", status: "creating" })}\n`,
      );
      interrupt(first!.id);

      requests = [];
      process.exitCode = 0;
      stubClerk();
      await run(baseOptions);

      expect(created()).toEqual(["u2"]);
    });

    test("a continued run with nothing left to do is finished", async () => {
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      interrupt(first!.id);
      requests = [];

      await run(baseOptions);

      expect(created()).toEqual([]);
      expect(captured.err).toContain("No users left to import");
      expect(readRun(runsDir(), first!.id)).toMatchObject({ status: "complete" });
      expect(readRun(runsDir(), first!.id)?.finishedAt).toBeDefined();
    });

    // `runs <id>`'s undo is built from the key the settling attempt used.
    test("a continued run with nothing left to do records its own key source", async () => {
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      interrupt(first!.id);
      patchRun(runsDir(), first!.id, { target: { ...first!.target, keySource: ".env" } });

      await run(baseOptions);

      expect(readRun(runsDir(), first!.id)?.target.keySource).toBe("--secret-key");
    });

    // Automation reads the status from the JSON, not run.json.
    test("--json reports a continued run with nothing left as finished", async () => {
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      // A crash leaves the record as it was while running.
      interrupt(first!.id, { status: "running" });
      requests = [];
      captured.clear();

      await run({ ...baseOptions, json: true });

      expect(JSON.parse(captured.out)).toMatchObject({
        nothingToImport: true,
        run: { id: first!.id, status: "complete", finishedAt: expect.any(String) },
      });
    });

    // "Interrupted, so undo it and start over": the undo marks the run undone
    // but leaves it with no finish time.
    test("an interrupted run that was then undone is imported again as a new run", async () => {
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      interrupt(first!.id, { status: "undone" });
      requests = [];

      await run(baseOptions);

      expect(created()).toEqual(["u1", "u2"]);
      expect(listRuns(runsDir()).filter((record) => record.kind === "import")).toHaveLength(2);
    });

    test("a run with an undo that did not finish refuses with exit 2", async () => {
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      const undoRun = startRun(runsDir(), {
        kind: "undo",
        target: { instanceId: "ins_1" },
        undoes: first!.id,
      });
      undoRun.append({ sourceId: "u1", status: "deleted", clerkId: "user_u1" });
      undoRun.append({ sourceId: "u2", status: "failed", clerkId: "user_u2" });
      undoRun.finish();
      requests = [];

      const error = (await run(baseOptions).catch((caught: unknown) => caught)) as CliError;

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      // With the key it was given, or it reaches whatever key it finds next.
      expect(error.message).toContain(`clerk migrate undo ${first!.id} --secret-key <key>`);
      expect(created()).toEqual([]);
    });

    test("an undone run is imported again as a new run", async () => {
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      const record = readRun(runsDir(), first!.id)!;
      fs.writeFileSync(
        path.join(runsDir(), first!.id, "run.json"),
        JSON.stringify({ ...record, status: "undone" }),
      );
      requests = [];

      await run(baseOptions);

      expect(created()).toEqual(["u1", "u2"]);
      expect(listRuns(runsDir())).toHaveLength(2);
    });

    test("a run another live process holds refuses with exit 2", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      const record = readRun(runsDir(), first!.id)!;
      delete record.finishedAt;
      fs.writeFileSync(path.join(runsDir(), first!.id, "run.json"), JSON.stringify(record));
      // PID 1 is always alive, and never this test.
      fs.writeFileSync(path.join(runsDir(), first!.id, "lock"), "1");

      expect(await exitCodeOf(run(baseOptions))).toBe(EXIT_CODE.USAGE);
      // A new run would send the same external IDs alongside it.
      expect(await exitCodeOf(run({ ...baseOptions, newRun: true }))).toBe(EXIT_CODE.USAGE);
    });

    // The scan of runs alone has a gap: a second process can pass it before
    // either has written a run. The import's own lock closes it.
    test("refuses while another process holds this import's lock, with no run yet", async () => {
      // Keyed by the key, so it holds whether or not `GET /v1/instance` answers.
      const lock = importLockFile({
        sha256: sha256File(path.join(workDir, "export.json")),
        instanceId: keyInstanceId(baseOptions.secretKey),
      });
      // PID 1 is always alive, and never this test.
      fs.writeFileSync(lock, "1");
      try {
        await expect(run(baseOptions)).rejects.toThrow(
          /importing this file into this instance right now/,
        );
      } finally {
        fs.rmSync(lock, { force: true });
      }
      expect(created()).toHaveLength(0);
      expect(listRuns(runsDir())).toHaveLength(0);
    });

    // A different --runs-dir is a different record of the same job.
    test("refuses while another process holds this import's lock under another runs folder", async () => {
      const lock = importLockFile({
        sha256: sha256File(path.join(workDir, "export.json")),
        instanceId: keyInstanceId(baseOptions.secretKey),
      });
      fs.writeFileSync(lock, "1");
      try {
        await expect(
          run({ ...baseOptions, runsDir: path.join(workDir, "other-runs") }),
        ).rejects.toThrow(/importing this file into this instance right now/);
      } finally {
        fs.rmSync(lock, { force: true });
      }
      expect(created()).toHaveLength(0);
    });

    // A second key for the same instance has its own stand-in ID.
    test("refuses while another key's process holds this instance's lock", async () => {
      const lock = importLockFile({
        sha256: sha256File(path.join(workDir, "export.json")),
        instanceId: "ins_1",
      });
      fs.writeFileSync(lock, "1");
      try {
        await expect(run(baseOptions)).rejects.toThrow(
          /importing this file into this instance right now/,
        );
      } finally {
        fs.rmSync(lock, { force: true });
      }
      expect(created()).toHaveLength(0);
      // The key's own lock, taken first, is let go when the second is refused.
      const own = importLockFile({
        sha256: sha256File(path.join(workDir, "export.json")),
        instanceId: keyInstanceId(baseOptions.secretKey),
      });
      expect(fs.existsSync(own)).toBe(false);
    });

    test("lets go of the import's locks when the run ends", async () => {
      await run(baseOptions);
      const lockFor = (instanceId: string) =>
        importLockFile({
          sha256: sha256File(path.join(workDir, "export.json")),
          instanceId,
        });
      expect(fs.existsSync(lockFor(keyInstanceId(baseOptions.secretKey)))).toBe(false);
      expect(fs.existsSync(lockFor("ins_1"))).toBe(false);
    });

    // An edited file is a different job.
    // Rate limiting right after a large import is when this lookup fails, and
    // that is when someone re-runs after an interruption.
    test("refuses to start over when Clerk can't name the instance a run of this file was in", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);

      requests = [];
      process.exitCode = 0;
      stubClerk({ instanceDown: true });
      await expect(run(baseOptions)).rejects.toThrow(/did not confirm which instance/);
      expect(created()).toEqual([]);
      expect(listRuns(runsDir())).toHaveLength(1);

      await run({ ...baseOptions, newRun: true, allowPartial: true });
      expect(listRuns(runsDir())).toHaveLength(2);
    });

    // An undone run holds no users, so it cannot be the instance's: the
    // import starts over rather than asking for --new-run.
    test("starts over when the only run of this file Clerk can't place was undone", async () => {
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      const undoRun = startRun(runsDir(), {
        kind: "undo",
        target: { instanceId: "ins_1" },
        undoes: first!.id,
      });
      undoRun.append({ sourceId: "u1", status: "deleted", clerkId: "user_u1" });
      undoRun.append({ sourceId: "u2", status: "deleted", clerkId: "user_u2" });
      undoRun.finish();

      requests = [];
      stubClerk({ instanceDown: true });
      await run(baseOptions);

      expect(created()).toEqual(["u1", "u2"]);
      expect(listRuns(runsDir()).filter((record) => record.kind === "import")).toHaveLength(2);
    });

    // Fixing the row a partial run skipped changes the file, so its run meets
    // the users the first one created: the refusal says which run that was.
    test("a changed file's refusal names the earlier run that created the users it rejects", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([export2[0], { ...export2[1], primary_email_address: "fixed@x.dev" }]),
      );
      requests = [];
      process.exitCode = 0;
      stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });

      const error = (await run(baseOptions).catch((caught: unknown) => caught)) as CliError;

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain(
        `1 of them was created by run ${first!.id}, from an earlier version of this file.`,
      );
      expect(error.examples?.map((example) => example.command)).toContain(
        `clerk migrate undo ${first!.id} --secret-key <key>`,
      );
      expect(created()).toEqual([]);
    });

    // A dry run predicts the real refusal, the earlier run's undo and all.
    test("a changed file's refused dry run names the earlier run and its undo", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      await run(baseOptions);
      const [first] = listRuns(runsDir());
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([export2[0], { ...export2[1], primary_email_address: "fixed@x.dev" }]),
      );
      requests = [];
      process.exitCode = 0;
      stubClerk({ existing: [{ id: "user_u1", external_id: "u1" }] });
      captured.clear();

      await run({ ...baseOptions, dryRun: true });

      const err = Bun.stripANSI(captured.err);
      expect(err).toContain(
        `The import would refuse: 1 user would be rejected. 1 of them was created by run ${first!.id}, from an earlier version of this file.`,
      );
      expect(err).toContain(`clerk migrate undo ${first!.id} --secret-key <key>`);
      expect(process.exitCode).toBe(2);
      expect(created()).toEqual([]);
    });

    test("a changed file is a new run", async () => {
      await run(baseOptions);
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([...export2, { id: "u3", primary_email_address: "c@x.dev" }]),
      );
      requests = [];

      await run(baseOptions);

      expect(listRuns(runsDir())).toHaveLength(2);
    });
  });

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

    let customFile: string;
    let customCounter = 0;

    beforeEach(() => {
      // A fresh filename each time: dynamic import() caches by URL, so reusing
      // one would silently return a previous test's module.
      customFile = `./custom-run-${customCounter++}.ts`;
      fs.writeFileSync(path.join(workDir, customFile), CUSTOM);
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([
          { account_ref: "mp_1", contact_email: "a@x.dev", given: "Ada", pw: BCRYPT },
          { account_ref: "mp_2", contact_email: "b@x.dev", given: "", pw: BCRYPT },
        ]),
      );
    });

    afterEach(() => {
      __resetCustomSourcesForTesting();
    });

    const created = () => requests.filter((r) => r.url.endsWith("/v1/users"));

    // The registered key isn't something --source accepts; the path is.
    test("the printed command names the source's path, not its key", async () => {
      const error = (await run({
        input: "export.json",
        source: customFile,
        secretKey: "sk_test_x",
        json: true,
      }).catch((caught: unknown) => caught)) as CliError;

      expect(error.examples?.[0]?.command).toBe(
        `clerk migrate import export.json --source ${customFile} --secret-key <key> --json --yes`,
      );
    });

    // The checks reject the users a run under another source created, so the
    // refusal names that run, as it does for one of the same source.
    test("a refusal names the earlier run of another source that holds the users", async () => {
      await run({ input: "export.json", source: customFile, yes: true, secretKey: "sk_test_x" });
      const [first] = listRuns(runsDir());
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

      const error = (await run({
        input: "export.json",
        source: other,
        newRun: true,
        secretKey: "sk_test_x",
      }).catch((caught: unknown) => caught)) as CliError;

      expect(error.message).toContain(`2 of them were created by run ${first!.id}`);
      expect(error.examples?.map((example) => example.description)).toContain(
        `Undo run ${first!.id} first`,
      );
    });

    test("imports through a user-authored source", async () => {
      await run({
        input: "export.json",
        source: customFile,
        yes: true,
        secretKey: "sk_test_x",
      });

      expect(created().map((r) => (r.body as { external_id: string }).external_id)).toEqual([
        "mp_1",
        "mp_2",
      ]);
      expect(captured.err).toContain("myplatform");
      expect(captured.err).toContain("source from");
    });

    test("applies the custom source's defaults and postTransform", async () => {
      await run({
        input: "export.json",
        source: customFile,
        yes: true,
        secretKey: "sk_test_x",
      });

      const bodies = created().map((r) => r.body as Record<string, unknown>);
      expect(bodies[0]).toMatchObject({ first_name: "Ada", password_hasher: "bcrypt" });
      // postTransform dropped the empty given name rather than sending "".
      expect("first_name" in (bodies[1] ?? {})).toBe(false);
    });

    // An edited source misses the live run's `sourceHash`, but both would send
    // the same external IDs.
    test("refuses while a run of this file with an earlier version of the source is live", async () => {
      await run({ input: "export.json", source: customFile, yes: true, secretKey: "sk_test_x" });
      const [first] = listRuns(runsDir());
      const record = readRun(runsDir(), first!.id)!;
      delete record.finishedAt;
      fs.writeFileSync(path.join(runsDir(), first!.id, "run.json"), JSON.stringify(record));
      // PID 1 is always alive, and never this test.
      fs.writeFileSync(path.join(runsDir(), first!.id, "lock"), "1");

      const edited = `./custom-run-${customCounter++}.ts`;
      fs.writeFileSync(path.join(workDir, edited), `${CUSTOM}\n// edited`);
      requests = [];
      await expect(
        run({ input: "export.json", source: edited, yes: true, secretKey: "sk_test_x" }),
      ).rejects.toThrow(/importing this file right now in another process/);
      expect(created()).toHaveLength(0);
    });

    /** Rewrites the only run as one a crash stopped, and returns its ID. */
    const interruptOnly = (): string => {
      const [first] = listRuns(runsDir());
      const record = readRun(runsDir(), first!.id)!;
      delete record.finishedAt;
      fs.writeFileSync(path.join(runsDir(), first!.id, "run.json"), JSON.stringify(record));
      return first!.id;
    };

    test("continues an interrupted run when the source is unchanged", async () => {
      stubClerk({ failing: new Set(["mp_2"]) });
      await run({ input: "export.json", source: customFile, yes: true, secretKey: "sk_test_x" });
      const id = interruptOnly();
      requests = [];
      process.exitCode = 0;
      stubClerk();

      await run({ input: "export.json", source: customFile, yes: true, secretKey: "sk_test_x" });

      expect(created().map((r) => (r.body as { external_id: string }).external_id)).toEqual([
        "mp_2",
      ]);
      expect(captured.err).toContain(`Continuing run ${id}`);
      expect(listRuns(runsDir())).toHaveLength(1);
    });

    // Starting over would bring the users the earlier run created back as conflicts.
    test("refuses an edited source while an earlier version's run is interrupted, naming it", async () => {
      await run({ input: "export.json", source: customFile, yes: true, secretKey: "sk_test_x" });
      const id = interruptOnly();
      const edited = `./custom-run-${customCounter++}.ts`;
      fs.writeFileSync(path.join(workDir, edited), `${CUSTOM}\n// edited`);
      requests = [];

      const error = (await run({
        input: "export.json",
        source: edited,
        yes: true,
        secretKey: "sk_test_x",
      }).catch((caught: unknown) => caught)) as CliError;

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain(
        `Run ${id} imported this file into this instance with an earlier version`,
      );
      expect(error.message).toContain("--new-run");
      expect(created()).toHaveLength(0);
    });

    // The newest run being undone doesn't clear an older one that still holds users.
    test("refuses an edited source while any earlier version's run is unfinished, not just the newest", async () => {
      await run({ input: "export.json", source: customFile, yes: true, secretKey: "sk_test_x" });
      const older = interruptOnly();
      const second = `./custom-run-${customCounter++}.ts`;
      fs.writeFileSync(path.join(workDir, second), `${CUSTOM}\n// second`);
      await run({
        input: "export.json",
        source: second,
        yes: true,
        secretKey: "sk_test_x",
        newRun: true,
      });
      const newer = listRuns(runsDir()).find((record) => record.id !== older)!;
      fs.writeFileSync(
        path.join(runsDir(), newer.id, "run.json"),
        JSON.stringify({ ...readRun(runsDir(), newer.id), status: "undone" }),
      );
      const third = `./custom-run-${customCounter++}.ts`;
      fs.writeFileSync(path.join(workDir, third), `${CUSTOM}\n// third`);
      requests = [];

      const error = (await run({
        input: "export.json",
        source: third,
        yes: true,
        secretKey: "sk_test_x",
      }).catch((caught: unknown) => caught)) as CliError;

      expect(error.message).toContain(
        `Run ${older} imported this file into this instance with an earlier version`,
      );
      expect(error.message).toContain(`clerk migrate undo ${older} --secret-key <key>`);
      expect(created()).toHaveLength(0);
    });

    // The newer, undone run is of this same version: undone, it starts a new
    // run, so the older interrupted one has to be checked too.
    test("refuses while an earlier version's run is unfinished behind an undone run of this version", async () => {
      await run({ input: "export.json", source: customFile, yes: true, secretKey: "sk_test_x" });
      const older = interruptOnly();
      const second = `./custom-run-${customCounter++}.ts`;
      fs.writeFileSync(path.join(workDir, second), `${CUSTOM}\n// second`);
      await run({
        input: "export.json",
        source: second,
        yes: true,
        secretKey: "sk_test_x",
        newRun: true,
      });
      const newer = listRuns(runsDir()).find((record) => record.id !== older)!;
      fs.writeFileSync(
        path.join(runsDir(), newer.id, "run.json"),
        JSON.stringify({ ...readRun(runsDir(), newer.id), status: "undone" }),
      );
      requests = [];

      const error = (await run({
        input: "export.json",
        source: second,
        yes: true,
        secretKey: "sk_test_x",
      }).catch((caught: unknown) => caught)) as CliError;

      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain(
        `Run ${older} imported this file into this instance with an earlier version`,
      );
      expect(created()).toHaveLength(0);
    });

    test("an edited source with --new-run starts a new run beside the earlier one", async () => {
      await run({ input: "export.json", source: customFile, yes: true, secretKey: "sk_test_x" });
      interruptOnly();
      const edited = `./custom-run-${customCounter++}.ts`;
      fs.writeFileSync(path.join(workDir, edited), `${CUSTOM}\n// edited`);
      requests = [];

      await run({
        input: "export.json",
        source: edited,
        yes: true,
        secretKey: "sk_test_x",
        newRun: true,
      });

      expect(listRuns(runsDir())).toHaveLength(2);
    });

    // The loader caches by URL: an edit at the same path must still load the
    // edited mappings, the ones the run's hash names.
    test("an edited source at the same path maps with its edited code", async () => {
      await run({ input: "export.json", source: customFile, yes: true, secretKey: "sk_test_x" });
      fs.writeFileSync(
        path.join(workDir, customFile),
        CUSTOM.replace('given: "firstName"', 'given: "lastName"'),
      );
      requests = [];
      await run({
        input: "export.json",
        source: customFile,
        yes: true,
        secretKey: "sk_test_x",
        newRun: true,
      });

      const bodies = created().map((r) => r.body as Record<string, unknown>);
      expect(bodies[0]).toMatchObject({ last_name: "Ada" });
      expect("first_name" in (bodies[0] ?? {})).toBe(false);
    });

    // An edited source is a different source, so the run records which one.
    test("records the custom source's content hash on the run", async () => {
      await run({ input: "export.json", source: customFile, yes: true, secretKey: "sk_test_x" });

      const [record] = listRuns(runsDir());
      expect(record?.source).toBe("myplatform");
      expect(record?.sourceHash).toMatch(/^[0-9a-f]{64}$/);
    });

    test("an unknown built-in key is a usage error listing the valid ones", async () => {
      await expect(
        run({ input: "export.json", source: "okta", yes: true, secretKey: "sk_test_x" }),
      ).rejects.toThrow(/Unknown source "okta". Valid sources: clerk, auth0/);
      expect(created()).toHaveLength(0);
    });

    test("fails before any request when the file is not there", async () => {
      await expect(
        run({
          input: "export.json",
          source: "./nope.ts",
          yes: true,
          secretKey: "sk_test_x",
        }),
      ).rejects.toThrow(/No source file at/);
      expect(requests).toHaveLength(0);
    });

    test("fails before any request when the file is malformed", async () => {
      const bad = `./bad-${customCounter++}.ts`;
      fs.writeFileSync(
        path.join(workDir, bad),
        `export default { key: "x", label: "X", transformer: {} };`,
      );

      const error = (await run({
        input: "export.json",
        source: bad,
        yes: true,
        secretKey: "sk_test_x",
      }).catch((caught: unknown) => caught)) as CliError;
      expect(error.message).toMatch(/no source field maps to `userId`/);
      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(requests).toHaveLength(0);
    });

    test("still requires a file", async () => {
      await expect(run({ source: customFile, yes: true, secretKey: "sk_test_x" })).rejects.toThrow(
        /needs the file to import/,
      );
    });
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

    test.each(PLATFORMS)(
      "%s transforms, validates and imports its export",
      async (key, records, externalId) => {
        fs.writeFileSync(path.join(workDir, "export.json"), JSON.stringify(records));

        await run({ ...baseOptions, source: key });

        expect(created()).toEqual([externalId]);
        // Each export's verified email is the one the create sends.
        const create = requests.find(
          (request) => request.method === "POST" && new URL(request.url).pathname === "/v1/users",
        );
        expect(create?.body).toMatchObject({ email_address: ["a@x.dev"] });
      },
    );

    test("an unknown source fails before signing in", async () => {
      const { secretKey: _key, ...signedOut } = baseOptions;
      const error = (await run({ ...signedOut, source: "nope" }).catch(
        (caught: unknown) => caught,
      )) as CliError;
      expect(error.message).toContain('Unknown source "nope"');
    });

    test("firebase imports its wrapped export and builds the scrypt digest", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify({
          users: [
            {
              localId: "fb1",
              email: "a@x.dev",
              emailVerified: true,
              passwordHash: "SGFzaA==",
              salt: "U2FsdA==",
            },
          ],
        }),
      );

      await run({
        ...baseOptions,
        source: "firebase",
        firebaseSignerKey: "SIGNER",
        firebaseSaltSeparator: "Bw==",
        firebaseRounds: 8,
        firebaseMemCost: 14,
      });

      const body = requests.find((r) => r.url.endsWith("/v1/users"))?.body as Record<
        string,
        unknown
      >;
      expect(body).toMatchObject({
        external_id: "fb1",
        password_digest: "SGFzaA==$U2FsdA==$SIGNER$Bw==$8$14",
        password_hasher: "scrypt_firebase",
      });
    });

    // The users a run created carry its parameters; the rest must match them.
    test("a firebase run continues only with the hash parameters it started with", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify({
          users: ["fb1", "fb2"].map((localId) => ({
            localId,
            email: `${localId}@x.dev`,
            emailVerified: true,
            passwordHash: "SGFzaA==",
            salt: "U2FsdA==",
          })),
        }),
      );
      const flags = {
        ...baseOptions,
        source: "firebase",
        firebaseSignerKey: "SIGNER",
        firebaseSaltSeparator: "Bw==",
        firebaseRounds: 8,
        firebaseMemCost: 14,
      };
      stubClerk({ failing: new Set(["fb2"]) });
      await run(flags);
      expect(readRun(runsDir(), listRuns(runsDir())[0]!.id)?.firebaseHash).toMatch(
        /^[0-9a-f]{64}$/,
      );

      requests = [];
      process.exitCode = 0;
      stubClerk();
      await expect(run({ ...flags, firebaseRounds: 9 })).rejects.toThrow(
        /different Firebase hash parameters/,
      );
      expect(created()).toEqual([]);

      await run(flags);
      expect(created()).toEqual(["fb2"]);
    });

    test("the printed command keeps the --firebase-* flags, as placeholders", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify({ users: [{ localId: "fb1", email: "a@x.dev", emailVerified: true }] }),
      );

      const error = (await run({
        ...baseOptions,
        yes: false,
        source: "firebase",
        firebaseSignerKey: "SIGNER",
        firebaseSaltSeparator: "Bw==",
        firebaseRounds: 8,
        firebaseMemCost: 14,
      }).catch((caught: unknown) => caught)) as CliError;

      expect(error.examples?.[0]?.command).toContain(
        "--firebase-signer-key SIGNER_KEY --firebase-salt-separator SALT_SEPARATOR --firebase-rounds ROUNDS --firebase-mem-cost MEM_COST",
      );
    });

    test("a partial firebase flag set fails before anything is read", async () => {
      await expect(
        run({ ...baseOptions, source: "firebase", firebaseSignerKey: "SIGNER" }),
      ).rejects.toThrow(/--firebase-salt-separator/);
      expect(requests).toHaveLength(0);
    });

    test("an unknown source fails listing the valid keys", async () => {
      const error = (await run({ ...baseOptions, source: "nope" }).catch(
        (caught: unknown) => caught,
      )) as CliError;
      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      expect(error.message).toContain(
        'Unknown source "nope". Valid sources: clerk, auth0, authjs, betterauth, firebase, supabase, workos.',
      );
      expect(requests).toHaveLength(0);
    });
  });

  describe("telemetry", () => {
    const send = async (options: Parameters<typeof run>[0]) =>
      (await captureTelemetryPayload("migrate import", () => run(options), { captureError: true }))
        .payload;

    test("a finished import ends at done, naming its source and instance", async () => {
      const payload = await send(baseOptions);
      expect(payload).toMatchObject({
        outcome: "success",
        stage: "done",
        migrate_source: "clerk",
        instance_id: "ins_1",
      });
    });

    test("a key-only import borrows the app of the linked profile that owns its instance", async () => {
      await setProfile(workDir, {
        workspaceId: "ws_1",
        appId: "app_1",
        instances: { development: "ins_1" },
      });
      const payload = await send(baseOptions);
      expect(payload).toMatchObject({
        app_id: "app_1",
        workspace_id: "ws_1",
        instance_id: "ins_1",
      });
    });

    // A stand-in is a hash of the secret key.
    test("a stand-in instance is never sent", async () => {
      stubClerk({ instanceDown: true });
      const payload = await send(baseOptions);
      expect(payload.instance_id).toBeNull();
      expect(JSON.stringify(payload)).not.toContain(keyInstanceId("sk_test_x"));
    });

    test("some users failing is a partial import, coded", async () => {
      stubClerk({ failing: new Set(["u2"]) });
      const payload = await send(baseOptions);
      expect(payload).toMatchObject({
        outcome: "error",
        stage: "done",
        error_code: "migrate_import_partial",
      });
    });

    test.each([
      ["a dry run", { dryRun: true }, "migrate_dry_run"],
      ["no consent where nobody can be asked", { yes: false }, "migrate_confirm"],
      ["an unknown source", { source: "nope" }, "migrate_source"],
    ])("%s stops at its stage", async (_label, extra, stage) => {
      const payload = await send({ ...baseOptions, ...extra });
      expect(payload.stage).toBe(stage);
    });

    test("a dry run the checks would refuse is coded", async () => {
      fs.writeFileSync(
        path.join(workDir, "export.json"),
        JSON.stringify([...export2, { id: "u3" }]),
      );
      const payload = await send({ ...baseOptions, dryRun: true });
      expect(payload).toMatchObject({
        outcome: "error",
        stage: "migrate_dry_run",
        error_code: "migrate_checks_rejected",
      });
    });

    test("an import already done stops at migrate_already_imported", async () => {
      await run(baseOptions);
      const payload = await send(baseOptions);
      expect(payload.stage).toBe("migrate_already_imported");
    });

    test("a file with no users stops at migrate_nothing_to_import", async () => {
      const payload = await send({ ...baseOptions, input: "users.json" });
      expect(payload.stage).toBe("migrate_nothing_to_import");
    });

    test("an envelope names the source when no flag does", async () => {
      const file = path.join(workDir, "envelope.json");
      fs.writeFileSync(file, JSON.stringify({ clerkMigrate: 1, source: "auth0", users: [] }));
      const { source: _source, ...noSource } = baseOptions;
      const payload = await send({ ...noSource, input: "envelope.json" });
      expect(payload.migrate_source).toBe("auth0");
    });

    test("a source you wrote is custom, never its path or name", async () => {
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
      const payload = await send({ ...baseOptions, source: own });
      expect(payload.migrate_source).toBe("custom");
      expect(JSON.stringify(payload)).not.toContain("secretname");
      expect(JSON.stringify(payload)).not.toContain("own-telemetry");
    });
  });
});

describe("explainErrors", () => {
  const COUNTRY =
    "Phone numbers from this country (France) are currently not supported. For more information, please contact support.";
  const QUOTA =
    "You have reached your limit of 100 users. If you need more users, please use a Production instance.";

  test("names the development instance as the reason countries are blocked", () => {
    const [note] = explainErrors([COUNTRY], "dev");
    expect(note).toContain("Development instances block SMS to most countries");
    expect(note).toContain("test-emails-and-phones");
  });

  test("sends a production operator to the Dashboard instead of support", () => {
    const [note] = explainErrors([COUNTRY], "prod");
    expect(note).toContain("customization/sms/settings");
    expect(note).not.toContain("Development instances");
  });

  test("explains the user quota only where one applies", () => {
    expect(explainErrors([QUOTA], "dev").join(" ")).toContain("development-instance quota");
    // Production has no such quota by default, and the API's message already
    // names the plan upgrade when a plan sets one.
    expect(explainErrors([QUOTA], "prod")).toEqual([]);
  });

  test("says nothing about errors it does not recognize", () => {
    expect(explainErrors(["Something else went wrong."], "dev")).toEqual([]);
  });
});
