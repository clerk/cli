/**
 * The human-mode half of `migrate import`: the prompts fill in what was not
 * passed, nothing is written until the operator says yes, and a missing
 * sign-in or link is set up first through the `auth login` and `link`
 * programs.
 */

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Exit } from "effect";
import { _setConfigDir, type Profile } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import { CommandFailure, type Failure } from "../../startup/failure.ts";
import type { Application } from "../../lib/plapi.ts";
import { _resetMode } from "../../startup/mode.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  isRevoke,
  jsonResponse,
  type RecordedRequest,
  type SpawnedCommand,
} from "../../test/lib/platform.ts";
import { captureTelemetryPayload, captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import { PASTE_REDIRECT_PROMPT } from "../auth/login.ts";
import type { RunRecord } from "./lib/run-store.ts";
import { terminal } from "./lib/terminal.ts";
import { migrateImportProgram, type MigrateRunOptions } from "./run.ts";
import { type DriveOptions, driveEffect } from "./test-helpers.ts";

const CWD = "/project";
const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const BAPI_URL = "https://api.clerk.test";
const PLAPI_URL = "https://plapi.test";
const OAUTH_BASE = "https://clerk.oauth.test";
const RUNS_DIR = `${CWD}/.clerk/migrate`;

const EXPORT = [
  { id: "u1", primary_email_address: "a@x.dev" },
  { id: "u2", primary_email_address: "b@x.dev" },
];

const APP: Application = {
  application_id: "app_1",
  name: "My App",
  instances: [
    {
      instance_id: "ins_dev",
      environment_type: "development",
      secret_key: "sk_test_from_app",
      publishable_key: "pk_test_123",
    },
  ],
};

/** User settings that require legal acceptance, with a way in besides a password. */
const LEGAL = {
  attributes: { email_address: { enabled: true } },
  sign_up: { legal_consent_enabled: true },
  enterprise_sso: { enabled: true },
};

/**
 * A fake Clerk: BAPI with an empty instance serving `settings`, the Platform
 * API holding `APP`, and the OAuth server a sign-in goes through.
 */
const fakeClerk =
  (settings: Record<string, unknown> | undefined) =>
  (request: RecordedRequest): Response | undefined => {
    const url = new URL(request.url);
    if (url.origin === PLAPI_URL) {
      if (url.pathname === "/v1/platform/applications") return jsonResponse([APP]);
      if (url.pathname === "/v1/platform/applications/app_1") return jsonResponse(APP);
      return undefined;
    }
    if (url.origin === OAUTH_BASE) {
      if (url.pathname === "/oauth/token") {
        return jsonResponse({
          access_token: "oat_new",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "ort_new",
        });
      }
      if (url.pathname === "/oauth/userinfo") {
        return jsonResponse({ sub: "user_new", email: "new@example.com" });
      }
      if (isRevoke(request)) return new Response(null, { status: 200 });
      return undefined;
    }
    if (url.pathname === "/v1/instance") {
      return jsonResponse({ object: "instance", id: "ins_1", environment_type: "development" });
    }
    if (url.pathname === "/v1/users" && request.method === "GET") return jsonResponse([]);
    if (url.pathname === "/v1/users/count") return jsonResponse({ total_count: 0 });
    if (url.pathname === "/v1/domains") {
      if (!settings) return new Response("nope", { status: 500 });
      return jsonResponse({
        data: [{ is_satellite: false, frontend_api_url: "https://fapi.example.com" }],
      });
    }
    if (url.pathname.includes("/v1/dev_browser")) return jsonResponse({ token: "jwt" });
    if (url.pathname.includes("/v1/environment")) return jsonResponse({ user_settings: settings });
    // Creates, attaches, and anything else BAPI is asked to write.
    if (url.origin === BAPI_URL) return jsonResponse({ id: "user_created" });
    return undefined;
  };

interface SetupOptions extends FakePlatformOptions {
  readonly exported?: unknown;
  /** Answers a request before the fake Clerk does, when it returns one. */
  readonly intercept?: (request: RecordedRequest) => Response | undefined;
  readonly settings?: Record<string, unknown>;
  readonly profiles?: Record<string, Profile>;
}

function setup({
  exported = EXPORT,
  settings,
  profiles = {},
  intercept,
  ...options
}: SetupOptions = {}) {
  const clerk = fakeClerk(settings);
  const platform = fakePlatform({
    confirms: [true],
    selects: ["clerk"],
    texts: ["export.json"],
    spawn: ({ command }) => (command === "git" ? { exitCode: 128 } : undefined),
    respond: (request) => intercept?.(request) ?? clerk(request),
    ...options,
    env: {
      CLERK_BACKEND_API_URL: BAPI_URL,
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_OAUTH_BASE_URL: OAUTH_BASE,
      CLERK_OAUTH_CLIENT_ID: "client_cli",
      CLERK_CONFIG_DIR: CONFIG_DIR,
      ...options.env,
    },
    files: {
      [`${CWD}/export.json`]: JSON.stringify(exported),
      [CONFIG_PATH]: JSON.stringify({ profiles }),
      ...options.files,
    },
  });

  const run = (runOptions: MigrateRunOptions, drive: DriveOptions = {}) =>
    driveEffect(migrateImportProgram({ ...runOptions, cwd: CWD }), platform.layer, {
      mode: "human",
      ...drive,
    });

  const created = () =>
    platform.requests.filter((r) => r.method === "POST" && new URL(r.url).pathname === "/v1/users");

  const hasRun = () => Object.keys(platform.files).some((file) => file.startsWith(RUNS_DIR));

  /** The runs on disk, newest first. */
  const runs = (): RunRecord[] =>
    Object.entries(platform.files)
      .filter(([file]) => file.startsWith(`${RUNS_DIR}/`) && file.endsWith("/run.json"))
      .map(([, contents]) => JSON.parse(contents) as RunRecord)
      .sort((a, b) => b.id.localeCompare(a.id));

  return { platform, run, created, hasRun, runs };
}

const importOptions: MigrateRunOptions = {
  input: "export.json",
  source: "clerk",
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

const captured = useCaptureLog();
let ui: ReturnType<typeof captureUi>;

beforeEach(() => {
  _setConfigDir(CONFIG_DIR);
  ui = captureUi();
  ui.install();
});

afterEach(() => {
  ui.teardown();
  _setConfigDir(undefined);
  _resetMode();
});

describe("prompts for what was not passed", () => {
  test("bare `clerk migrate import` asks for the file, then the source, then imports", async () => {
    const { run, platform, created } = setup();

    const exit = await run({ secretKey: "sk_test_x" });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(platform.prompted).toEqual([
      "Path to the exported user file (JSON or CSV)",
      "Which platform did this file come from?",
      "Import 2 users?",
    ]);
    expect(created()).toHaveLength(2);
  });

  test("asks only for what was not passed", async () => {
    const { run, platform } = setup();

    await run(importOptions);

    expect(platform.prompted).toEqual(["Import 2 users?"]);
  });
});

describe("consent", () => {
  test("asks before writing, naming how many users", async () => {
    const { run, platform } = setup();

    await run(importOptions);

    expect(platform.prompted).toEqual(["Import 2 users?"]);
  });

  test("names the users it would skip", async () => {
    const { run, platform } = setup({ exported: [...EXPORT, { id: "u3" }] });

    await run({ ...importOptions, allowPartial: true });

    expect(platform.prompted).toEqual(["Create 2 users and skip 1 user?"]);
  });

  test("prints the checks before the question", async () => {
    await setup().run(importOptions);

    expect(captured.err).toContain("Checks");
  });

  test("declining writes nothing to Clerk, records no run, and pauses the frame", async () => {
    const { run, created, hasRun } = setup({ confirms: [false] });

    const exit = await run(importOptions);

    expect(errorOf(exit)).toMatchObject({ kind: "abort" });
    expect(created()).toHaveLength(0);
    expect(hasRun()).toBe(false);
    expect(ui.out).toContain("Paused");
  });

  test("--yes does not ask", async () => {
    const { run, platform, created } = setup();

    await run({ ...importOptions, yes: true });

    expect(platform.prompted).toEqual([]);
    expect(created()).toHaveLength(2);
  });

  test("closes the frame with where to read each user's outcome", async () => {
    await setup().run({ ...importOptions, yes: true });

    expect(Bun.stripANSI(ui.out)).toMatch(/clerk migrate runs \d{8}-\d{6}-[0-9a-f]{4}/);
  });

  // `--json` means nobody reads a prompt, even at a terminal.
  test("--json never asks, and without --yes refuses", async () => {
    const { run, platform, created } = setup();

    const exit = await run({ ...importOptions, json: true });

    expect(errorOf(exit).message).toMatch(/Pass --yes to confirm/);
    expect(platform.prompted).toEqual([]);
    expect(created()).toHaveLength(0);
  });

  test("an unrecognized password hasher is rejected before any create", async () => {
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

    expect(errorOf(await run(importOptions)).message).toMatch(/1 user would be rejected/);
    expect(created()).toHaveLength(0);
  });
});

describe("legal consent", () => {
  test("asks, and a yes imports the users without it", async () => {
    const { run, platform, created } = setup({ settings: LEGAL, confirms: [true, true] });

    await run(importOptions);

    expect(platform.prompted[0]).toContain("no legal acceptance on record");
    expect(created()).toHaveLength(2);
  });

  // A rerun with --yes skips the prompt, so the command has to carry the answer.
  test("a yes carries into the command the refusal suggests", async () => {
    const { run, platform } = setup({
      settings: LEGAL,
      confirms: [true],
      exported: [
        ...EXPORT,
        {
          id: "u3",
          primary_email_address: "c@x.dev",
          password_digest: "d",
          password_hasher: "rot13",
        },
      ],
    });

    const error = errorOf(await run(importOptions));

    expect(platform.prompted[0]).toContain("no legal acceptance on record");
    expect(error.examples?.[0]?.command).toContain("--skip-legal-checks");
  });

  // `-y` is "import without prompting": the checks reject these users instead.
  test("--yes does not ask, and the checks reject them", async () => {
    const { run, platform, created } = setup({ settings: LEGAL });

    expect(errorOf(await run({ ...importOptions, yes: true })).message).toMatch(
      /2 users would be rejected/,
    );
    expect(platform.prompted).toEqual([]);
    expect(created()).toHaveLength(0);
  });
});

describe("setting up a target first", () => {
  test("signs in through `clerk auth login` when nobody is, then imports", async () => {
    let authorize: URL | undefined;
    const spawn = ({ command, args }: SpawnedCommand) => {
      if (command === "git") return { exitCode: 128 };
      authorize ??= new URL(args.at(-1)!);
      return undefined;
    };
    // No text answers: `--input` names the file, and login's paste-back
    // prompt would take a leftover one as the URL it pasted.
    const { run, platform, created } = setup({
      spawn,
      texts: [],
      racedTexts: [PASTE_REDIRECT_PROMPT],
    });

    // The browser opens with the authorize URL; the user approves.
    const approve: DriveOptions["during"] = () =>
      Effect.gen(function* () {
        while (!authorize) yield* Effect.sleep(1);
        const url = authorize;
        const callback = new URL(url.searchParams.get("redirect_uri")!);
        callback.searchParams.set("code", "code_1");
        callback.searchParams.set("state", url.searchParams.get("state")!);
        yield* Effect.promise(() => platform.deliver(new Request(callback.href)));
      });

    const exit = await run(
      { input: "export.json", source: "clerk", app: "app_1", yes: true },
      { during: approve },
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(captured.err).toContain("Not logged in. Signing in first...");
    // The key came from the application the sign-in can now read.
    const bapiKeys = platform.requests
      .filter((r) => new URL(r.url).origin === BAPI_URL)
      .map((r) => r.headers.authorization);
    expect(new Set(bapiKeys)).toEqual(new Set(["Bearer sk_test_from_app"]));
    expect(created()).toHaveLength(2);
  });

  test("links the directory through `clerk link` when it is not, then imports", async () => {
    const { run, platform, created } = setup({
      env: { CLERK_PLATFORM_API_KEY: "ak_test" },
      selects: ["app_1"],
    });

    const exit = await run({ input: "export.json", source: "clerk", yes: true });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(captured.err).toContain("This directory isn't linked to a Clerk application.");
    const config = JSON.parse(platform.files[CONFIG_PATH]!) as {
      profiles: Record<string, Profile>;
    };
    expect(config.profiles[CWD]?.appId).toBe("app_1");
    expect(created()).toHaveLength(2);
  });
});

/** A `POST /v1/users` for `sourceId` that Clerk refuses, as a taken address would be. */
const refuseCreateOf =
  (sourceId: string) =>
  (request: RecordedRequest): Response | undefined =>
    request.method === "POST" &&
    new URL(request.url).pathname === "/v1/users" &&
    request.body.includes(`"${sourceId}"`)
      ? jsonResponse({ errors: [{ message: "taken", code: "form_identifier_exists" }] }, 422)
      : undefined;

/** Everything the run printed, to stderr or in the frame. */
const printed = () => Bun.stripANSI(captured.err + ui.out);

// A yes at the prompt is consent to this run, so the retry it suggests runs
// as printed, like `runs <id>`'s continue.
test("after a yes at the prompt, the suggested retry carries --yes", async () => {
  await setup({ intercept: refuseCreateOf("u2") }).run(importOptions);

  expect(printed()).toMatch(/--yes` to retry them/);
});

// The envelope names the source, so asking would only invite a wrong answer.
test("does not ask for a source when the file names its own", async () => {
  const id = "20260901-000000-abcd";
  const file = `${RUNS_DIR}/${id}/export.json`;
  const contents = JSON.stringify({
    clerkMigrate: 1,
    source: "clerk",
    exportedAt: "2026-09-01T00:00:00.000Z",
    runId: id,
    users: EXPORT,
  });
  const record: RunRecord = {
    id,
    kind: "export",
    status: "complete",
    startedAt: "2026-09-01T00:00:00.000Z",
    finishedAt: "2026-09-01T00:00:01.000Z",
    target: { platform: "clerk" },
    source: "clerk",
    file: { path: file, sha256: createHash("sha256").update(contents).digest("hex") },
    counts: { total: 2, exported: 2 },
  };
  const { run, platform, created } = setup({
    files: { [file]: contents, [`${RUNS_DIR}/${id}/run.json`]: JSON.stringify(record) },
  });

  const exit = await run({ input: id, secretKey: "sk_test_x" });

  expect(Exit.isSuccess(exit)).toBe(true);
  expect(platform.prompted).toEqual(["Import 2 users?"]);
  expect(created()).toHaveLength(2);
});

// `CLERK_MODE=human` with no terminal: the prompt would fail to open one and spin.
describe("with no terminal", () => {
  const available = spyOn(terminal, "available");

  beforeEach(() => {
    available.mockReturnValue(false);
  });

  afterEach(() => {
    available.mockReset();
  });

  afterAll(() => {
    available.mockRestore();
  });

  test("refuses for consent rather than prompting", async () => {
    const { run, platform, created } = setup({ stdinIsTerminal: false });

    const exit = await run(importOptions);

    expect(errorOf(exit).message).toMatch(/--yes/);
    expect(platform.prompted).toEqual([]);
    expect(created()).toHaveLength(0);
  });
});

describe("firebase hash parameters", () => {
  const firebaseUser = (localId: string, email: string) => ({
    localId,
    email,
    passwordHash: "SGFzaA==",
    salt: "U2FsdA==",
  });

  // `-y` is "import without prompting", at a terminal too.
  test("-y never asks for them, and names the flags instead", async () => {
    const { run, platform, created } = setup({
      exported: { users: [firebaseUser("fb1", "a@x.dev")] },
    });

    const exit = await run({ ...importOptions, source: "firebase", yes: true });

    expect(errorOf(exit).message).toMatch(
      /--firebase-signer-key --firebase-salt-separator --firebase-rounds --firebase-mem-cost/,
    );
    expect(platform.prompted).toEqual([]);
    expect(created()).toHaveLength(0);
  });

  // The suggested retry runs with --yes, which never asks again.
  test("parameters entered at the prompt go into the retry the import suggests", async () => {
    const { run } = setup({
      exported: { users: [firebaseUser("fb1", "a@x.dev"), firebaseUser("fb2", "b@x.dev")] },
      // Firebase reports neither email verified: the reserve question, then consent.
      confirms: [true, true],
      passwords: ["c2lnbmVy"],
      text: async ({ message }) =>
        message.includes("salt separator") ? "c2VwYXJhdG9y" : message === "rounds" ? "8" : "14",
      // fb2's create fails, so the run ends partial and suggests the retry.
      intercept: refuseCreateOf("fb2"),
    });

    await run({ ...importOptions, source: "firebase" });

    expect(printed()).toContain(
      "--firebase-signer-key SIGNER_KEY --firebase-salt-separator SALT_SEPARATOR --firebase-rounds ROUNDS --firebase-mem-cost MEM_COST",
    );
    expect(printed()).not.toContain("c2lnbmVy");
  });
});

describe("unverified identifiers", () => {
  const withUnverified = [
    { id: "u1", primary_email_address: "a@x.dev" },
    { id: "u2", primary_email_address: "b@x.dev", unverified_email_addresses: "c@x.dev" },
  ];
  const RESERVE_QUESTION =
    "1 user has an email or phone the auth platform never verified. Create them reserved (usable for sign-in, locked to the user) instead of unverified? A reserved one another user already holds rejects its user, not just that address.";

  /** A run whose reserve question gets `reserve`, and every other question a yes. */
  const setupReserve = (reserve: boolean, options: SetupOptions = {}) => {
    const world = setup({
      exported: withUnverified,
      confirm: async (message) => (message.includes("never verified") ? reserve : true),
      ...options,
    });
    const statuses = () =>
      world
        .created()
        .map(
          (r) =>
            (JSON.parse(r.body) as Record<string, unknown>).email_address_identification_status,
        );
    /** The confirmations asked since the last call. */
    let seen = 0;
    const asked = () => {
      const fresh = world.platform.prompted.slice(seen);
      seen = world.platform.prompted.length;
      return fresh;
    };
    /** Request count before the latest run, so later assertions read only its creates. */
    let mark = 0;
    const createdSince = () => world.created().slice(mark);
    const statusesSince = () => statuses().slice(mark);
    /** Rewrites the only run as one a crash stopped after creating u1. */
    const interruptAfterU1 = (patch: Partial<RunRecord> = {}) => {
      const [record] = world.runs();
      const dir = `${RUNS_DIR}/${record!.id}`;
      const { finishedAt: _finishedAt, ...unfinished } = record!;
      world.platform.files[`${dir}/run.json`] = JSON.stringify({ ...unfinished, ...patch });
      const lines = world.platform.files[`${dir}/users.ndjson`]!.split("\n");
      world.platform.files[`${dir}/users.ndjson`] =
        lines.filter((line) => line.includes('"u1"')).join("\n") + "\n";
      mark = world.created().length;
      asked();
    };
    return { ...world, statuses, asked, interruptAfterU1, createdSince, statusesSince };
  };

  test("asks whether to reserve them, before consent, and a yes creates them reserved", async () => {
    const { run, platform, statuses } = setupReserve(true);

    await run(importOptions);

    expect(platform.prompted).toEqual([RESERVE_QUESTION, "Import 2 users?"]);
    expect(statuses()).toEqual([undefined, ["verified", "reserved"]]);
  });

  // A human said yes, and the continue runs under -y, which never asks.
  test("a continued run creates the rest in the mode it recorded, without asking", async () => {
    const { run, asked, interruptAfterU1, statusesSince } = setupReserve(true);
    await run(importOptions);
    interruptAfterU1();

    await run({ ...importOptions, yes: true });

    expect(asked()).toEqual([]);
    expect(statusesSince()).toEqual([["verified", "reserved"]]);
  });

  test("refuses --reserve-unverified on a continue of a run that kept them unverified", async () => {
    const { run, interruptAfterU1, createdSince } = setupReserve(false);
    await run(importOptions);
    interruptAfterU1();

    const exit = await run({ ...importOptions, yes: true, reserveUnverified: true });

    expect(errorOf(exit).message).toMatch(
      /created its users' unverified emails and phones unverified/,
    );
    expect(createdSince()).toHaveLength(0);
  });

  test("a run recorded before the mode was asks again", async () => {
    const { run, asked, interruptAfterU1, runs } = setupReserve(true);
    await run(importOptions);
    interruptAfterU1({ reserveUnverified: undefined });

    await run(importOptions);

    expect(asked().some((message) => message.includes("never verified"))).toBe(true);
    // Recorded, so a later `-y` continue reserves the rest as this one did.
    expect(runs()[0]?.reserveUnverified).toBe(true);
  });

  test("a no keeps them unverified, attached after the user exists", async () => {
    const { run, platform, statuses } = setupReserve(false);

    await run(importOptions);

    expect(statuses()).toEqual([undefined, undefined]);
    expect(platform.requests.some((r) => new URL(r.url).pathname === "/v1/email_addresses")).toBe(
      true,
    );
  });

  // `-y` is consent to write, not a yes to making unconfirmed addresses usable.
  test("--yes does not ask, and keeps them unverified", async () => {
    const { run, platform, statuses } = setupReserve(true);

    await run({ ...importOptions, yes: true });

    expect(platform.prompted).toEqual([]);
    expect(statuses()).toEqual([undefined, undefined]);
  });

  // A yes at the prompt is a choice; the re-run the refusal suggests must
  // keep it, or it would reject the users it let through.
  test("a yes carries into the command a refusal suggests", async () => {
    const { run } = setupReserve(true, {
      exported: [
        ...withUnverified,
        {
          id: "u3",
          primary_email_address: "d@x.dev",
          password_digest: "d",
          password_hasher: "rot13",
        },
      ],
    });

    const error = errorOf(await run(importOptions));

    expect(error.examples?.map((example) => example.command)).toEqual([
      "clerk migrate import export.json --source clerk --reserve-unverified --secret-key <key> --allow-partial --yes",
    ]);
  });

  test("--reserve-unverified does not ask, and creates them reserved", async () => {
    const { run, platform, statuses } = setupReserve(true);

    await run({ ...importOptions, reserveUnverified: true });

    expect(platform.prompted).toEqual(["Import 2 users?"]);
    expect(statuses()).toEqual([undefined, ["verified", "reserved"]]);
  });
});

describe("telemetry", () => {
  // The send marks its notice shown in the CLI config, on the real disk.
  let telemetryConfigDir: string;

  beforeEach(() => {
    telemetryConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-telemetry-"));
    _setConfigDir(telemetryConfigDir);
  });

  afterEach(() => {
    fs.rmSync(telemetryConfigDir, { recursive: true, force: true });
  });

  /** Runs an import in a telemetry context, failing as the global handler would. */
  const send = async (world: ReturnType<typeof setup>, options: MigrateRunOptions) =>
    (
      await captureTelemetryPayload(
        "migrate import",
        async () => {
          const exit = await world.run(options);
          const failure = failureOf(exit);
          if (failure) throw new CommandFailure(toFailure(failure));
        },
        { captureError: true },
      )
    ).payload;

  test("a source picked at the prompt is recorded", async () => {
    const world = setup();

    const payload = await send(world, { input: "export.json", secretKey: "sk_test_x" });

    expect(world.platform.prompted).toContain("Which platform did this file come from?");
    expect(payload).toMatchObject({ migrate_source: "clerk", stage: "done" });
  });

  test("declining at the confirm prompt is an abort at migrate_confirm", async () => {
    const payload = await send(setup({ confirms: [false] }), importOptions);

    expect(payload).toMatchObject({ outcome: "abort", stage: "migrate_confirm" });
  });
});
