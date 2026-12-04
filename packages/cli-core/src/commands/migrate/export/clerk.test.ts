import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { toFailure } from "../../../lib/errors.ts";
import { captureLog } from "../../../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../../test/lib/platform.ts";
import type { RunRecord, UserLine } from "../lib/run-store.ts";
import { drive } from "../test-helpers.ts";
import {
  buildClerkExport,
  type ClerkExportOptions,
  exportClerkProgram,
  fetchAllClerkUsers,
  mapClerkUserToExport,
} from "./clerk.ts";

const CWD = "/project";
const CONFIG_DIR = "/fake-clerk";
const BAPI_URL = "https://api.clerk.test";
/** Where runs land for the project at `CWD`. */
const RUNS_DIR = `${CWD}/.clerk/migrate`;

const pathOf = (request: RecordedRequest) => new URL(request.url).pathname;

/** The instance the export names before paging through it. */
const instanceResponse = () =>
  jsonResponse({ object: "instance", id: "ins_src", environment_type: "production" });

/** Answers `GET /v1/users` from `pages`, one page per call. */
function pagesOf(pages: unknown[][]) {
  let call = 0;
  return (request: RecordedRequest): Response => {
    // The export names the instance it reads before paging through it.
    if (pathOf(request) === "/v1/instance") return instanceResponse();
    return jsonResponse(pages[call++] ?? []);
  };
}

/**
 * The fake platform an export runs on: a fake Clerk answering `respond`, and
 * an in-memory disk outside any git checkout.
 */
function setup(respond: FakePlatformOptions["respond"]) {
  const platform = fakePlatform({
    env: { CLERK_BACKEND_API_URL: BAPI_URL, CLERK_CONFIG_DIR: CONFIG_DIR },
    respond,
    spawn: notARepo,
  });

  /** Every `GET /v1/users` URL, in order. */
  const requests = () =>
    platform.requests.filter((request) => pathOf(request) === "/v1/users").map((r) => r.url);

  const fetchAll = () =>
    drive(fetchAllClerkUsers({ secretKey: "sk_test_x" }), platform.layer, { mode: "agent" });

  // Tests that need a prompt or the human-only output say so; agent mode
  // otherwise, so nothing stops at a question.
  const run = (options: ClerkExportOptions, mode: "human" | "agent" = "agent") =>
    drive(exportClerkProgram({ cwd: CWD, ...options }), platform.layer, { mode });

  /** The runs in the project, newest first. */
  const runsIn = (): RunRecord[] =>
    Object.entries(platform.files)
      .filter(([file]) => file.startsWith(`${RUNS_DIR}/`) && file.endsWith("/run.json"))
      .map(([, contents]) => JSON.parse(contents) as RunRecord)
      .sort((a, b) => b.id.localeCompare(a.id));

  /** The envelope the one export run in this project wrote. */
  const onlyExportFile = () => {
    const runs = runsIn();
    expect(runs).toHaveLength(1);
    return JSON.parse(platform.files[`${RUNS_DIR}/${runs[0]!.id}/export.json`]!) as {
      source: string;
      users: Record<string, unknown>[];
    };
  };

  return { platform, requests, fetchAll, run, runsIn, onlyExportFile };
}

/** The value a successful exit carries; fails the test otherwise. */
function valueOf<A, E>(exit: Exit.Exit<A, E>): A {
  if (Exit.isFailure(exit))
    throw new Error(`expected success, got ${toFailure(failureOf(exit)).message}`);
  return exit.value;
}

const user = (overrides: Record<string, unknown> = {}) => ({
  id: "user_1",
  primary_email_address_id: "idn_1",
  email_addresses: [
    { id: "idn_1", email_address: "a@x.dev", verification: { status: "verified" } },
  ],
  phone_numbers: [],
  ...overrides,
});

describe("mapClerkUserToExport", () => {
  it("writes the field names the clerk transformer reads", () => {
    expect(
      mapClerkUserToExport(user({ first_name: "Ada", last_name: "L", username: "ada" })),
    ).toMatchObject({
      id: "user_1",
      primary_email_address: "a@x.dev",
      first_name: "Ada",
      last_name: "L",
      username: "ada",
    });
  });

  // `migrate import` puts the first entry on POST /v1/users and attaches the rest
  // afterwards, so a reordered list would change which address signs the user in.
  it("keeps the primary identifier out of the additional list", () => {
    const mapped = mapClerkUserToExport(
      user({
        email_addresses: [
          { id: "idn_1", email_address: "a@x.dev", verification: { status: "verified" } },
          { id: "idn_2", email_address: "b@x.dev", verification: { status: "verified" } },
        ],
      }),
    );
    expect(mapped.primary_email_address).toBe("a@x.dev");
    expect(mapped.verified_email_addresses).toEqual(["b@x.dev"]);
  });

  it("separates unverified identifiers", () => {
    const mapped = mapClerkUserToExport(
      user({
        email_addresses: [
          { id: "idn_1", email_address: "a@x.dev", verification: { status: "verified" } },
          { id: "idn_2", email_address: "c@x.dev", verification: { status: "unverified" } },
        ],
      }),
    );
    expect(mapped.unverified_email_addresses).toEqual(["c@x.dev"]);
    expect(mapped.verified_email_addresses).toBeUndefined();
  });

  // Verify-at-sign-up off lets a primary stay unverified. Exported as primary,
  // the import would create it verified.
  it("keeps an unverified primary unverified, and promotes a verified one", () => {
    const mapped = mapClerkUserToExport(
      user({
        email_addresses: [
          { id: "idn_1", email_address: "a@x.dev", verification: { status: "unverified" } },
          { id: "idn_2", email_address: "b@x.dev", verification: { status: "verified" } },
        ],
      }),
    );
    expect(mapped.primary_email_address).toBe("b@x.dev");
    expect(mapped.unverified_email_addresses).toEqual(["a@x.dev"]);
  });

  // The import puts the old Clerk ID in external_id, so the app's own value
  // would otherwise be lost.
  it("moves external_id into private metadata, keeping what is there", () => {
    const mapped = mapClerkUserToExport(
      user({ external_id: "acct_9", private_metadata: { tier: "gold" } }),
    );
    expect(mapped.private_metadata).toEqual({ tier: "gold", clerkExternalId: "acct_9" });
  });

  it("promotes the first verified address when none is flagged primary", () => {
    const mapped = mapClerkUserToExport(
      user({
        primary_email_address_id: null,
        email_addresses: [
          { id: "idn_1", email_address: "a@x.dev", verification: { status: "verified" } },
          { id: "idn_2", email_address: "b@x.dev", verification: { status: "verified" } },
        ],
      }),
    );
    expect(mapped.primary_email_address).toBe("a@x.dev");
    expect(mapped.verified_email_addresses).toEqual(["b@x.dev"]);
  });

  it("maps phone numbers the same way", () => {
    const mapped = mapClerkUserToExport(
      user({
        primary_phone_number_id: "pn_1",
        phone_numbers: [
          { id: "pn_1", phone_number: "+15555550100", verification: { status: "verified" } },
          { id: "pn_2", phone_number: "+15555550101", verification: { status: "unverified" } },
        ],
      }),
    );
    expect(mapped.primary_phone_number).toBe("+15555550100");
    expect(mapped.unverified_phone_numbers).toEqual(["+15555550101"]);
  });

  it("converts BAPI's Unix-millisecond timestamps to RFC3339", () => {
    const mapped = mapClerkUserToExport(user({ created_at: 1704067200000 }));
    expect(mapped.created_at).toBe("2024-01-01T00:00:00.000Z");
  });

  it("omits empty metadata rather than writing empty objects", () => {
    const mapped = mapClerkUserToExport(
      user({ public_metadata: {}, private_metadata: { plan: "pro" } }),
    );
    expect("public_metadata" in mapped).toBe(false);
    expect(mapped.private_metadata).toEqual({ plan: "pro" });
  });

  it("carries the account-state fields the import accepts", () => {
    const mapped = mapClerkUserToExport(
      user({
        banned: true,
        create_organization_enabled: false,
        create_organizations_limit: 3,
        delete_self_enabled: true,
      }),
    );
    expect(mapped).toMatchObject({
      banned: true,
      create_organization_enabled: false,
      create_organizations_limit: 3,
      delete_self_enabled: true,
    });
  });
});

describe("fetchAllClerkUsers", () => {
  it.effect(
    "pages until a short page arrives, each page from the last user of the one before",
    () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { fetchAll, requests } = setup(
          pagesOf([
            Array.from({ length: 500 }, (_, i) => user({ id: `u${i}` })),
            Array.from({ length: 12 }, (_, i) => user({ id: `v${i}` })),
          ]),
        );

        const all = valueOf(yield* fetchAll());

        expect(all).toHaveLength(512);
        expect(requests()).toHaveLength(2);
        expect(requests()[0]).toContain("order_by=%2Bcreated_at");
        expect(requests()[0]).not.toContain("starting_after");
        expect(requests()[1]).toContain("starting_after=u499");
      }),
  );

  // An offset would slide u500 back onto the page already read and skip it.
  it.effect("keeps every user when one already read is deleted mid-export", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const users = Array.from({ length: 600 }, (_, i) => user({ id: `u${i}` }));
      let pages = 0;
      // A server that answers by cursor, and loses u10 after the first page.
      const { fetchAll } = setup((request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/instance") return instanceResponse();
        const rows = pages++ === 0 ? users : users.filter((entry) => entry.id !== "u10");
        const after = url.searchParams.get("starting_after");
        const from = after ? rows.findIndex((entry) => entry.id === after) + 1 : 0;
        return jsonResponse(rows.slice(from, from + 500));
      });

      const all = valueOf(yield* fetchAll());

      expect(all.map((entry) => entry.id)).toContain("u500");
      expect(all).toHaveLength(600);
    }),
  );

  // Clerk refuses a cursor user that is gone; the export must not carry on as if complete.
  it.effect("stops, saying so, when the user it continues from was deleted", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let call = 0;
      const { fetchAll } = setup(() =>
        call++ === 0
          ? jsonResponse(Array.from({ length: 500 }, (_, i) => user({ id: `u${i}` })))
          : jsonResponse(
              { errors: [{ code: "form_param_value_invalid", message: "invalid starting_after" }] },
              422,
            ),
      );

      const exit = yield* fetchAll();

      expect(toFailure(failureOf(exit)).message).toMatch(/Users changed during the export/);
      expect((toFailure(failureOf(exit)) as { exitCode?: number }).exitCode).toBe(1);
    }),
  );

  // A full final page must still trigger one more request, or an instance whose
  // size is an exact multiple of the page size would look short by one page.
  it.effect("makes one more request when the last page is exactly full", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { fetchAll, requests } = setup(
        pagesOf([Array.from({ length: 500 }, (_, i) => user({ id: `u${i}` })), []]),
      );

      const all = valueOf(yield* fetchAll());

      expect(all).toHaveLength(500);
      expect(requests()).toHaveLength(2);
    }),
  );

  it.effect("asks for BAPI's maximum page size", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { fetchAll, requests } = setup(pagesOf([[]]));
      valueOf(yield* fetchAll());
      expect(requests()[0]).toContain("limit=500");
    }),
  );

  it.effect("copes with an instance that has no users", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { fetchAll } = setup(pagesOf([[]]));
      expect(valueOf(yield* fetchAll())).toEqual([]);
    }),
  );
});

describe("buildClerkExport", () => {
  it("counts coverage per field", () => {
    const { coverage } = buildClerkExport([
      user({ id: "u1", first_name: "Ada", password_enabled: true }),
      user({ id: "u2" }),
    ]);

    const byLabel = Object.fromEntries(coverage.map((c) => [c.label, c.count]));
    expect(byLabel["have an email address"]).toBe(2);
    expect(byLabel["have a first name"]).toBe(1);
    expect(byLabel["have a password (not exportable — see below)"]).toBe(1);
  });

  it("records one line per exported user", () => {
    const lines: UserLine[] = [];
    buildClerkExport([user({ id: "u1" }), user({ id: "u2" })], (line) => lines.push(line));

    expect(lines).toEqual([
      { sourceId: "u1", status: "exported" },
      { sourceId: "u2", status: "exported" },
    ]);
  });
});

describe("exportClerk", () => {
  it.effect("writes the default path and reports coverage", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, onlyExportFile } = setup(pagesOf([[user({ id: "u1", first_name: "Ada" })], []]));

      valueOf(yield* run({ secretKey: "sk_test_x" }));

      const written = onlyExportFile();
      expect(written).toMatchObject({ source: "clerk" });
      expect(written.users).toHaveLength(1);
      expect(written.users[0]?.id).toBe("u1");
      expect(captured.err).toContain("Field coverage");
      expect(captured.err).toContain("Exported 1 user");
    }),
  );

  it.effect("names the command that consumes the file", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setup(pagesOf([[user()], []]));

      valueOf(yield* run({ secretKey: "sk_test_x", output: "exports/mine.json" }, "human"));

      expect(captured.err).toMatch(/clerk migrate import \d{8}-\d{6}-[0-9a-f]{4}/);
    }),
  );

  // The key decides the instance; --instance naming a different one would
  // label a read of one user pool with another's name.
  it.effect("refuses an --instance the key does not address, before reading any user", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests } = setup(pagesOf([[user()], []]));

      const exit = yield* run({ secretKey: "sk_test_x", instance: "dev" });

      expect(toFailure(failureOf(exit)).message).toMatch(
        /--instance dev does not match the key from --secret-key/,
      );
      expect(requests()).toEqual([]);
    }),
  );

  it.effect("names the instance it reads from first, and records it on the run", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, runsIn } = setup(pagesOf([[user()], []]));

      valueOf(yield* run({ secretKey: "sk_test_x" }));

      expect(Bun.stripANSI(captured.err)).toContain("Source: Clerk, production instance ins_src");
      expect(runsIn()[0]).toMatchObject({
        target: {
          platform: "clerk",
          instanceId: "ins_src",
        },
      });
    }),
  );

  it.effect("--output controls the destination, relative to the working directory", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup(pagesOf([[user()], []]));

      valueOf(yield* run({ secretKey: "sk_test_x", output: "somewhere/mine.json" }));

      expect(platform.files[`${CWD}/somewhere/mine.json`]).toBeDefined();
      expect(Object.keys(platform.files).some((file) => file.startsWith(`${CWD}/exports`))).toBe(
        false,
      );
    }),
  );

  // Silence here would be the worst outcome: the operator finds out when
  // nobody can sign in to the destination instance.
  it.effect("says plainly that passwords are not in the file", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setup(pagesOf([[user({ password_enabled: true })], []]));
      valueOf(yield* run({ secretKey: "sk_test_x" }));
      expect(captured.err).toContain("never returns password digests");
    }),
  );

  it.effect("says nothing about passwords when nobody had one", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setup(pagesOf([[user({ password_enabled: false })], []]));
      valueOf(yield* run({ secretKey: "sk_test_x" }));
      expect(captured.err).not.toContain("never returns password digests");
    }),
  );

  // An app keyed on external_id breaks after the move unless it knows.
  it.effect("says an app's external_id moves to private metadata", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setup(
        pagesOf([[user({ id: "u1", external_id: "app-1" }), user({ id: "u2" })], []]),
      );
      valueOf(yield* run({ secretKey: "sk_test_x" }));
      expect(captured.err).toContain("1 user has an external_id");
      expect(captured.err).toContain("private_metadata.clerkExternalId");
    }),
  );

  it.effect("writes an empty file and says so when the instance has no users", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, onlyExportFile } = setup(pagesOf([[]]));

      valueOf(yield* run({ secretKey: "sk_test_x" }));

      expect(captured.err).toContain("No users found to export");
      expect(onlyExportFile().users).toEqual([]);
    }),
  );

  it.effect("an empty export warns but does not suggest importing it", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setup(pagesOf([[]]));

      valueOf(yield* run({ secretKey: "sk_test_x", output: "exports/mine.json" }, "human"));

      expect(captured.err).toContain("No users found to export");
      expect(captured.err).not.toContain("Next steps");
      expect(captured.err).not.toContain("Import them with");
    }),
  );

  it.effect("agent mode suppresses the Next steps block", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setup(pagesOf([[user()], []]));

      valueOf(yield* run({ secretKey: "sk_test_x" }));

      expect(captured.err).toContain("Exported 1 user");
      expect(captured.err).not.toContain("Next steps");
      // The import command still prints, where an agent can read it.
      expect(captured.err).toContain("Import them with");
    }),
  );
});
