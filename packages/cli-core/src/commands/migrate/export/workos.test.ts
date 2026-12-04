import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Cause, Clock, Effect, Exit } from "effect";
// Colour is on or off depending on the runner, so rows are compared bare.
import { stripVTControlCharacters as stripAnsi } from "node:util";
import { toFailure } from "../../../lib/errors.ts";
import type { MainServices } from "../../../lib/runtime.ts";
import { _setConfigDir } from "../../../startup/config.ts";
import { EXIT_CODE } from "../../../startup/errors.ts";
import type { Failure } from "../../../startup/failure.ts";
import { _resetMode } from "../../../startup/mode.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type FakePlatformOptions,
  type RecordedRequest,
} from "../../../test/lib/platform.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
import { setAssumeYes } from "../lib/assume-yes.ts";
import type { UserLine } from "../lib/run-store.ts";
import { driveEffect } from "../test-helpers.ts";
import { formatSection } from "./shared.ts";
import {
  buildIdentityReport,
  buildWorkOsExport,
  exportWorkOsProgram,
  fetchAllWorkOsIdentities,
  fetchAllWorkOsUsers,
  fetchWorkOsIdentities,
  fetchWorkOsPage,
  mapWorkOsUserToExport,
  resolveWithIdentities,
  resolveWorkOsApiKey,
  type WorkOsExportOptions,
  type WorkOsIdentity,
} from "./workos.ts";

const captured = useCaptureLog();

const API_KEY = "sk_test";
const CWD = "/project";
const CONFIG_DIR = "/fake-clerk";
/** Where runs land for the project at `CWD`. */
const RUNS_DIR = `${CWD}/.clerk/migrate`;

type Respond = (request: RecordedRequest) => Response | undefined;

beforeEach(() => {
  _setConfigDir(CONFIG_DIR);
});

afterEach(() => {
  _setConfigDir(undefined);
  _resetMode();
});

const workosUser = (i: number, overrides: Record<string, unknown> = {}) => ({
  id: `user_0${i}`,
  email: `a${i}@x.dev`,
  email_verified: true,
  first_name: `Given${i}`,
  last_name: `Family${i}`,
  ...overrides,
});

/**
 * A fake WorkOS: one users page per entry in `pages`, chaining the cursor,
 * plus an identities response per user id in `identities`.
 */
const workOs =
  (
    pages: Record<string, unknown>[][],
    identities: Record<string, WorkOsIdentity[] | "fail"> = {},
  ): Respond =>
  (request) => {
    const url = request.url;
    const identityMatch = /\/users\/([^/]+)\/identities/.exec(url);
    if (identityMatch) {
      const entry = identities[identityMatch[1] as string];
      if (entry === "fail") return new Response("nope", { status: 500 });
      return jsonResponse(entry ?? []);
    }

    const after = new URL(url).searchParams.get("after");
    const index = after ? Number(after.replace("cursor", "")) : 0;
    const isLast = index >= pages.length - 1;
    return jsonResponse({
      data: pages[index] ?? [],
      list_metadata: { after: isLast ? null : `cursor${index + 1}` },
    });
  };

/** Every request answered 401, as a revoked key would be. */
const rejected: Respond = () => jsonResponse({ message: "Unauthorized" }, 401);

/**
 * Wraps `served` so the first `times` requests matching `pattern` answer 429,
 * with a short Retry-After so the backoff takes milliseconds.
 */
function throttle(served: Respond, pattern: RegExp, times: number): Respond {
  let throttled = 0;
  return (request) => {
    if (pattern.test(request.url) && throttled < times) {
      throttled++;
      return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0.01" } });
    }
    return served(request);
  };
}

/**
 * A fake platform answering with `respond`, outside any git checkout, so
 * runs land in `RUNS_DIR`.
 */
function setup(
  options: Omit<FakePlatformOptions, "respond" | "spawn"> & { respond?: Respond } = {},
) {
  const platform = fakePlatform({ ...options, spawn: notARepo });
  const drive = <A, E>(
    program: Effect.Effect<A, E, MainServices>,
    mode: "human" | "agent" = "agent",
  ) => driveEffect(program, platform.layer, { mode });
  /** The URL of every request sent, in order. */
  const requests = () => platform.requests.map((request) => request.url);
  return { platform, drive, requests };
}

/** A reported failure, with the fields any kind may carry readable without narrowing. */
type ReportedFailure = Failure & { code?: string | null; exitCode?: number };

const errorOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit)) as ReportedFailure;

/** The value a program succeeded with; a failure fails the test with its message. */
function valueOf<A, E>(exit: Exit.Exit<A, E>): A {
  if (Exit.isFailure(exit)) throw new Error(`expected success: ${errorOf(exit).message}`);
  return exit.value;
}

describe("resolveWorkOsApiKey", () => {
  test("prefers the flag", async () => {
    const { drive } = setup({ env: { WORKOS_API_KEY: "sk_env" } });
    expect(valueOf(await drive(resolveWorkOsApiKey({ apiKey: "sk_flag" })))).toBe("sk_flag");
  });

  test("falls back to the environment", async () => {
    const { drive } = setup({ env: { WORKOS_API_KEY: "sk_env" } });
    expect(valueOf(await drive(resolveWorkOsApiKey({})))).toBe("sk_env");
  });

  test("a blank flag falls back to the environment", async () => {
    const { drive } = setup({ env: { WORKOS_API_KEY: "sk_env" } });
    expect(valueOf(await drive(resolveWorkOsApiKey({ apiKey: "  " })))).toBe("sk_env");
  });

  test("names the flag and the variable when neither supplied one", async () => {
    const exit = await setup().drive(resolveWorkOsApiKey({}));
    expect(errorOf(exit).message).toMatch(/Missing: --api-key \(or WORKOS_API_KEY\)\./);
    expect(errorOf(exit).exitCode).toBe(EXIT_CODE.USAGE);
  });

  test("does not prompt under --json, even with a human at the TTY", async () => {
    const exit = await setup().drive(resolveWorkOsApiKey({ json: true }), "human");
    expect(errorOf(exit).message).toMatch(/cannot prompt here/);
  });

  // `-y` is "do not prompt", at a terminal too, as for every other export.
  test("does not prompt for a missing key under -y", async () => {
    setAssumeYes(true);
    try {
      const exit = await setup().drive(resolveWorkOsApiKey({}), "human");
      expect(errorOf(exit).message).toMatch(/cannot prompt here/);
    } finally {
      setAssumeYes(false);
    }
  });

  test("asks for the key at a terminal, and trims the answer", async () => {
    const { drive } = setup({ passwords: ["  sk_typed  "] });
    expect(valueOf(await drive(resolveWorkOsApiKey({}), "human"))).toBe("sk_typed");
    expect(captured.err).toContain("WorkOS needs a secret API key");
  });
});

describe("fetchWorkOsPage", () => {
  test("asks for the documented page size", async () => {
    const { drive, requests } = setup({ respond: workOs([[]]) });
    valueOf(await drive(fetchWorkOsPage(API_KEY)));
    expect(requests()[0]).toContain("limit=100");
  });

  test("sends the key as a bearer token", async () => {
    const { drive, platform } = setup({ respond: workOs([[]]) });
    valueOf(await drive(fetchWorkOsPage(API_KEY)));
    expect(platform.requests[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`);
  });

  test("explains a rejection instead of surfacing a raw status", async () => {
    const exit = await setup({ respond: rejected }).drive(fetchWorkOsPage(API_KEY));
    expect(errorOf(exit).message).toMatch(/WorkOS returned 401 listing users: Unauthorized/);
    expect(errorOf(exit).exitCode).toBe(EXIT_CODE.USAGE);
  });

  // The usual cause is a publishable key, or a key from the other environment.
  test("points at the key itself", async () => {
    const exit = await setup({ respond: () => new Response("{}", { status: 401 }) }).drive(
      fetchWorkOsPage(API_KEY),
    );
    expect(errorOf(exit).message).toMatch(/secret key/);
  });

  // An outage is not fixed by another key, so it is not a usage error.
  test("reports a server error as a plain failure", async () => {
    const exit = await setup({
      respond: () => new Response("<html>down</html>", { status: 503 }),
    }).drive(fetchWorkOsPage(API_KEY));
    expect(errorOf(exit).message).toMatch(/WorkOS returned 503 listing users: <html>down<\/html>/);
    expect(errorOf(exit).exitCode).toBe(EXIT_CODE.GENERAL);
  });

  // As `response.json()` does: the parse error itself, not an empty page.
  test("a page that is not JSON fails as the parse", async () => {
    const exit = await setup({
      respond: () => new Response("<html>proxy</html>", { status: 200 }),
    }).drive(fetchWorkOsPage(API_KEY));
    if (Exit.isSuccess(exit)) throw new Error("expected a failure");
    const defect = Cause.squash(exit.cause);
    expect(defect).toBeInstanceOf(SyntaxError);
    expect((defect as Error).message).toBe("JSON Parse error: Unrecognized token '<'");
  });
});

describe("fetchAllWorkOsUsers", () => {
  test("follows the cursor until it comes back null", async () => {
    const { drive, requests } = setup({
      respond: workOs([
        Array.from({ length: 100 }, (_, i) => workosUser(i)),
        Array.from({ length: 4 }, (_, i) => workosUser(100 + i)),
      ]),
    });

    const all = valueOf(await drive(fetchAllWorkOsUsers({ apiKey: API_KEY })));

    expect(all).toHaveLength(104);
    expect(requests()).toHaveLength(2);
    expect(requests()[1]).toContain("after=cursor1");
  });

  // A 429 used to end the export and drop the pages already read.
  test("backs off on a 429 while paging, and carries on", async () => {
    const { drive, requests } = setup({
      respond: throttle(workOs([[workosUser(0)], [workosUser(1)]]), /after=cursor1/, 2),
    });

    const all = valueOf(await drive(fetchAllWorkOsUsers({ apiKey: API_KEY })));

    expect(all).toHaveLength(2);
    expect(requests().filter((url) => url.includes("after=cursor1"))).toHaveLength(3);
  });

  test("stops with the reason once paging runs out of retries", async () => {
    const exit = await setup({
      respond: throttle(workOs([[workosUser(0)], [workosUser(1)]]), /after=cursor1/, 100),
    }).drive(fetchAllWorkOsUsers({ apiKey: API_KEY }));

    expect(errorOf(exit).message).toMatch(
      /WorkOS kept rate-limiting the API \(429, 5 retries\)\. Nothing was exported\./,
    );
    expect(errorOf(exit).exitCode).toBe(EXIT_CODE.GENERAL);
  });

  // Cursor pagination has no record ceiling, so a full page that happens to be
  // the last one must not read as "there is more".
  test("stops on a full final page", async () => {
    const { drive, requests } = setup({
      respond: workOs([Array.from({ length: 100 }, (_, i) => workosUser(i))]),
    });
    expect(valueOf(await drive(fetchAllWorkOsUsers({ apiKey: API_KEY })))).toHaveLength(100);
    expect(requests()).toHaveLength(1);
  });

  test("stops when WorkOS hands back the cursor it was given", async () => {
    const { drive, requests } = setup({
      respond: () => jsonResponse({ data: [workosUser(0)], list_metadata: { after: "stuck" } }),
    });

    const exit = await drive(fetchAllWorkOsUsers({ apiKey: API_KEY }));

    expect(errorOf(exit).message).toMatch(/same pagination cursor twice \(stuck\)/);
    expect(requests()).toHaveLength(2);
  });

  // A non-TTY run gets no spinner, so it is told where paging has got to every
  // ten pages; a human run sees the spinner instead.
  test.each<["human" | "agent", boolean]>([
    ["agent", true],
    ["human", false],
  ])("in %s mode, prints a progress line every ten pages: %p", async (mode, prints) => {
    const { drive } = setup({
      respond: workOs(Array.from({ length: 11 }, (_, page) => [workosUser(page)])),
    });

    expect(valueOf(await drive(fetchAllWorkOsUsers({ apiKey: API_KEY }), mode))).toHaveLength(11);
    expect(captured.err.includes("Fetched 11 users from WorkOS so far...")).toBe(prints);
  });

  test("reuses a page already fetched rather than asking twice", async () => {
    const { drive, requests } = setup({ respond: workOs([[workosUser(0)]]) });
    const firstPage = valueOf(await drive(fetchWorkOsPage(API_KEY)));
    expect(requests()).toHaveLength(1);

    expect(valueOf(await drive(fetchAllWorkOsUsers({ apiKey: API_KEY, firstPage })))).toHaveLength(
      1,
    );
    expect(requests()).toHaveLength(1);
  });
});

describe("resolveWithIdentities", () => {
  test("is on when the flag asked for it", async () => {
    expect(valueOf(await setup().drive(resolveWithIdentities({ withIdentities: true }, 10)))).toBe(
      true,
    );
  });

  // The fan-out is one request per user and nothing it returns can be
  // imported, so it is never the default.
  test("is off without the flag when there is nobody to ask", async () => {
    expect(valueOf(await setup().drive(resolveWithIdentities({}, 10)))).toBe(false);
  });

  test("is off when `--no-with-identities` said so, even under -y", async () => {
    setAssumeYes(true);
    try {
      expect(
        valueOf(await setup().drive(resolveWithIdentities({ withIdentities: false }, 10))),
      ).toBe(false);
    } finally {
      setAssumeYes(false);
    }
  });

  // One request per user, for nothing the import can use: `-y` takes the
  // prompt's default rather than committing to it unasked.
  test("is off under -y, which takes the prompt's default", async () => {
    setAssumeYes(true);
    try {
      expect(valueOf(await setup().drive(resolveWithIdentities({}, 10), "human"))).toBe(false);
    } finally {
      setAssumeYes(false);
    }
  });

  test("is off under --json, even with a human at the TTY", async () => {
    expect(valueOf(await setup().drive(resolveWithIdentities({ json: true }, 10), "human"))).toBe(
      false,
    );
  });

  test("does not ask when there are no users to ask about", async () => {
    expect(valueOf(await setup().drive(resolveWithIdentities({}, 0), "human"))).toBe(false);
  });

  test("asks a human at the terminal", async () => {
    const { drive } = setup({ confirms: [true] });
    expect(valueOf(await drive(resolveWithIdentities({}, 10), "human"))).toBe(true);
  });
});

describe("fetchAllWorkOsIdentities", () => {
  test("collects each user's providers", async () => {
    const { drive } = setup({
      respond: workOs([[]], {
        user_00: [{ provider: "GoogleOAuth", idp_id: "g1", type: "OAuth" }],
        user_01: [],
      }),
    });

    const { identities, failed } = valueOf(
      await drive(
        fetchAllWorkOsIdentities({ apiKey: API_KEY, users: [workosUser(0), workosUser(1)] }),
      ),
    );

    expect(identities.get("user_00")).toEqual([
      { provider: "GoogleOAuth", idp_id: "g1", type: "OAuth" },
    ]);
    expect(identities.get("user_01")).toEqual([]);
    expect(failed).toBe(0);
  });

  // "Lookup failed" and "has no providers" are different facts, and flattening
  // the first into the second would put a wrong number in the report.
  test("leaves a failed lookup absent rather than empty, and counts it", async () => {
    const { drive } = setup({ respond: workOs([[]], { user_00: "fail", user_01: [] }) });

    const { identities, failed } = valueOf(
      await drive(
        fetchAllWorkOsIdentities({ apiKey: API_KEY, users: [workosUser(0), workosUser(1)] }),
      ),
    );

    expect(identities.has("user_00")).toBe(false);
    expect(identities.get("user_01")).toEqual([]);
    expect(failed).toBe(1);
  });

  // Main's lookup threw on the parse, which counted as one failed lookup.
  test("counts an identities answer that is not JSON as a failed lookup", async () => {
    const served = workOs([[]], { user_01: [] });
    const { drive } = setup({
      respond: (request) =>
        request.url.includes("user_00/identities")
          ? new Response("<html>proxy</html>", { status: 200 })
          : served(request),
    });

    const { identities, failed } = valueOf(
      await drive(
        fetchAllWorkOsIdentities({ apiKey: API_KEY, users: [workosUser(0), workosUser(1)] }),
      ),
    );

    expect(identities.has("user_00")).toBe(false);
    expect(identities.get("user_01")).toEqual([]);
    expect(failed).toBe(1);
  });

  // A 429 used to count the user as not readable on the first try.
  test("backs off on a 429 rather than counting the user as not readable", async () => {
    const { drive } = setup({
      respond: throttle(
        workOs([[]], { user_00: [{ provider: "GitHubOAuth", idp_id: "g", type: "OAuth" }] }),
        /user_00\/identities/,
        2,
      ),
    });

    const { identities, failed } = valueOf(
      await drive(fetchAllWorkOsIdentities({ apiKey: API_KEY, users: [workosUser(0)] })),
    );

    expect(identities.get("user_00")).toHaveLength(1);
    expect(failed).toBe(0);
  });

  test("counts a user not readable only once its retries run out", async () => {
    const { drive } = setup({
      respond: throttle(workOs([[]], { user_01: [] }), /user_00\/identities/, 100),
    });

    const { identities, failed } = valueOf(
      await drive(
        fetchAllWorkOsIdentities({ apiKey: API_KEY, users: [workosUser(0), workosUser(1)] }),
      ),
    );

    expect(identities.has("user_00")).toBe(false);
    expect(identities.get("user_01")).toEqual([]);
    expect(failed).toBe(1);
  });
});

test("fetchWorkOsIdentities keeps the user ID inside its path segment", async () => {
  const { drive, requests } = setup({ respond: workOs([[]]) });
  valueOf(await drive(fetchWorkOsIdentities(API_KEY, "user_01/../x?y#z")));
  expect(requests()[0]).toBe(
    "https://api.workos.com/user_management/users/user_01%2F..%2Fx%3Fy%23z/identities",
  );
});

// A key revoked partway would otherwise mark every later user unreadable and
// let the export finish as if it had worked.
test("fetchAllWorkOsIdentities stops on a rejected key rather than counting it", async () => {
  const { drive, requests } = setup({ respond: rejected });
  const users = Array.from({ length: 50 }, (_, i) => workosUser(i));

  const exit = await drive(fetchAllWorkOsIdentities({ apiKey: API_KEY, users }));

  expect(errorOf(exit).exitCode).toBe(EXIT_CODE.USAGE);
  expect(requests().length).toBeLessThan(users.length);
});

// At 20 a second, 400 queued users would otherwise spend 20 seconds taking
// paced turns only to be skipped.
test("fetchAllWorkOsIdentities stops at once on a rejected key, without pacing the rest", async () => {
  const { drive } = setup({ respond: rejected });
  const users = Array.from({ length: 400 }, (_, i) => workosUser(i));

  const elapsed = valueOf(
    await drive(
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        yield* Effect.result(fetchAllWorkOsIdentities({ apiKey: API_KEY, users }));
        return (yield* Clock.currentTimeMillis) - started;
      }),
    ),
  );

  expect(elapsed).toBeLessThan(3000);
});

test("fetchAllWorkOsIdentities counts a user with no id as failed", async () => {
  const { drive } = setup({ respond: workOs([[]], { user_00: [] }) });

  const { identities, failed } = valueOf(
    await drive(
      fetchAllWorkOsIdentities({
        apiKey: API_KEY,
        users: [workosUser(0), { ...workosUser(1), id: undefined }],
      }),
    ),
  );

  expect(identities.size).toBe(1);
  expect(failed).toBe(1);
});

describe("buildIdentityReport", () => {
  const rowsOf = (section: Parameters<typeof formatSection>[0]) =>
    formatSection(section).map((row) => stripAnsi(row).trimEnd());

  test("ranks providers by use, and counts users with none", () => {
    const section = buildIdentityReport(
      [workosUser(0), workosUser(1), workosUser(2), workosUser(3)],
      new Map([
        ["user_00", [{ provider: "GoogleOAuth" }]],
        ["user_01", [{ provider: "GoogleOAuth" }, { provider: "MicrosoftOAuth" }]],
        ["user_02", []],
        ["user_03", []],
      ]),
      0,
    );

    expect(section.title).toBe("OAuth providers");
    // Plain values for --json; the terminal pads and dims them.
    expect(section.items).toEqual([
      { label: "GoogleOAuth", count: 2 },
      { label: "MicrosoftOAuth", count: 1 },
      { label: "no OAuth provider", count: 2 },
    ]);
    expect(rowsOf(section)).toEqual([
      "  GoogleOAuth        2 users",
      "  MicrosoftOAuth     1 user",
      "  no OAuth provider  2 users",
    ]);
  });

  // Counting a failed lookup as "no provider" would understate social sign-in.
  test("reports unreadable lookups on their own row, with the caveat", () => {
    const section = buildIdentityReport(
      [workosUser(0), workosUser(1)],
      new Map([["user_01", []]]),
      1,
    );

    const rows = rowsOf(section);
    expect(rows).toContain("  not readable       1 user");
    expect(rows).toContain("  no OAuth provider  1 user");
    expect(rows.at(-1)).toContain("no `identities` field in the export, rather than an empty one");
  });

  test("says nothing about unreadable lookups when there were none", () => {
    const section = buildIdentityReport([workosUser(0)], new Map([["user_00", []]]), 0);
    expect(rowsOf(section)).toEqual(["  no OAuth provider  1 user"]);
  });
});

describe("mapWorkOsUserToExport", () => {
  test("keeps the fields the workos transformer maps from", () => {
    expect(mapWorkOsUserToExport(workosUser(0, { created_at: "2025-01-01" }))).toEqual({
      id: "user_00",
      email: "a0@x.dev",
      first_name: "Given0",
      last_name: "Family0",
      created_at: "2025-01-01",
      email_verified: true,
    });
  });

  // Dropping a false flag would import an unconfirmed address as verified.
  test("keeps email_verified when it is false", () => {
    expect(mapWorkOsUserToExport(workosUser(0, { email_verified: false })).email_verified).toBe(
      false,
    );
  });

  test("drops tenant fields the import has no use for", () => {
    const mapped = mapWorkOsUserToExport(
      workosUser(0, {
        locale: "en-GB",
        profile_picture_url: "https://x.dev/a.png",
        last_sign_in_at: "2026-01-01",
        updated_at: "2026-01-01",
      }),
    );
    for (const noise of ["locale", "profile_picture_url", "last_sign_in_at", "updated_at"]) {
      expect(noise in mapped).toBe(false);
    }
  });

  test("keeps the tenant's own external_id", () => {
    expect(mapWorkOsUserToExport(workosUser(0, { external_id: "cust_1" })).external_id).toBe(
      "cust_1",
    );
  });

  test("omits empty metadata", () => {
    expect("metadata" in mapWorkOsUserToExport(workosUser(0, { metadata: {} }))).toBe(false);
    expect(mapWorkOsUserToExport(workosUser(0, { metadata: { plan: "pro" } })).metadata).toEqual({
      plan: "pro",
    });
  });

  test("carries identities only when they were fetched", () => {
    expect("identities" in mapWorkOsUserToExport(workosUser(0))).toBe(false);
    expect(mapWorkOsUserToExport(workosUser(0), [{ provider: "GoogleOAuth" }]).identities).toEqual([
      { provider: "GoogleOAuth" },
    ]);
  });
});

describe("buildWorkOsExport", () => {
  test("counts coverage and records each user", () => {
    const lines: UserLine[] = [];
    const { users, coverage } = buildWorkOsExport(
      [workosUser(0), workosUser(1, { first_name: undefined })],
      (line) => lines.push(line),
    );

    expect(users).toHaveLength(2);
    const byLabel = Object.fromEntries(coverage.map((c) => [c.label, c.count]));
    expect(byLabel["have an email address"]).toBe(2);
    expect(byLabel["have a first name"]).toBe(1);

    expect(lines.map((line) => line.status)).toEqual(["exported", "exported"]);
  });

  // Always shown, always zero: seeing it before the import is the point.
  test("reports the password row even though it can only ever be zero", () => {
    const { coverage } = buildWorkOsExport([workosUser(0)]);
    expect(coverage.at(-1)).toEqual({
      label: "have a password (WorkOS returns none)",
      count: 0,
    });
  });

  // Providers get their own block: a coverage row means "N of M users have
  // this field", and a provider count can exceed M.
  test("keeps providers out of the coverage table", () => {
    const { coverage } = buildWorkOsExport(
      [workosUser(0)],
      undefined,
      new Map([["user_00", [{ provider: "GoogleOAuth" }]]]),
    );
    expect(coverage.some((row) => row.label.toLowerCase().includes("oauth"))).toBe(false);
  });
});

/** Runs an export against `respond`, from `CWD`. */
function exportWith(
  respond: Respond,
  options: WorkOsExportOptions,
  mode: "human" | "agent" = "agent",
) {
  const world = setup({ respond });
  const result = world.drive(exportWorkOsProgram({ ...options, cwd: CWD }), mode);
  /** The envelope at `file`, or the one export run's when unset. */
  const envelope = (file?: string) => {
    const paths = Object.keys(world.platform.files).filter((p) =>
      file ? p === `${CWD}/${file}` : p.startsWith(`${RUNS_DIR}/`) && p.endsWith("/export.json"),
    );
    expect(paths).toHaveLength(1);
    return JSON.parse(world.platform.files[paths[0] as string] as string) as {
      source: string;
      users: Record<string, unknown>[];
    };
  };
  return { ...world, result, envelope };
}

describe("exportWorkOs", () => {
  test("writes the default path and reports coverage", async () => {
    const { result, envelope } = exportWith(workOs([[workosUser(0)]]), { apiKey: API_KEY });

    valueOf(await result);

    expect(envelope()).toMatchObject({ source: "workos" });
    expect(envelope().users[0]?.id).toBe("user_00");
    expect(captured.err).toContain("Field coverage");
  });

  test("names the command that consumes the file", async () => {
    // --output answers the destination prompt, and --with-identities answers
    // the providers question, so human mode stops on neither.
    const { result } = exportWith(
      workOs([[workosUser(0)]]),
      { apiKey: API_KEY, output: "exports/mine.json", withIdentities: true },
      "human",
    );
    valueOf(await result);
    expect(captured.err).toMatch(/clerk migrate import \d{8}-\d{6}-[0-9a-f]{4}/);
  });

  test("--output controls the destination", async () => {
    const { result, envelope } = exportWith(workOs([[workosUser(0)]]), {
      apiKey: API_KEY,
      output: "tenant.json",
    });

    valueOf(await result);

    expect(envelope("tenant.json").users).toHaveLength(1);
  });

  test("skips the per-user identity fan-out unless asked", async () => {
    const { result, requests } = exportWith(workOs([[workosUser(0), workosUser(1)]]), {
      apiKey: API_KEY,
      output: "plain.json",
    });

    valueOf(await result);

    expect(requests().filter((url) => url.includes("/identities"))).toHaveLength(0);
  });

  test("--with-identities records each user's providers in the file", async () => {
    const { result, envelope } = exportWith(
      workOs([[workosUser(0)]], { user_00: [{ provider: "GoogleOAuth", idp_id: "g1" }] }),
      { apiKey: API_KEY, output: "rich.json", withIdentities: true },
    );

    valueOf(await result);

    expect(envelope("rich.json").users[0]?.identities).toEqual([
      { provider: "GoogleOAuth", idp_id: "g1" },
    ]);
  });

  // Finding this out after the import means nobody can sign in.
  test("says plainly that no credentials are in the file", async () => {
    const { result } = exportWith(workOs([[workosUser(0)]]), {
      apiKey: API_KEY,
      output: "warned.json",
    });
    valueOf(await result);
    expect(captured.err).toContain("does not return password hashes or TOTP secrets");
  });

  // Rejected before anything is read, so no run is left behind.
  test("leaves no run behind when the key is rejected", async () => {
    const { result, platform } = exportWith(rejected, { apiKey: API_KEY });

    const exit = await result;

    expect(errorOf(exit).message).toMatch(/WorkOS returned 401 listing users/);
    expect(Object.keys(platform.files).some((p) => p.startsWith(RUNS_DIR))).toBe(false);
  });
});

describe("fetchWorkOsIdentities", () => {
  test("accepts the bare array the endpoint returns", async () => {
    const { drive } = setup({ respond: workOs([[]], { user_00: [{ provider: "GoogleOAuth" }] }) });
    expect(valueOf(await drive(fetchWorkOsIdentities(API_KEY, "user_00")))).toEqual([
      { provider: "GoogleOAuth" },
    ]);
  });

  // A move to WorkOS's usual envelope must not read as "no providers".
  test("accepts a { data } envelope too", async () => {
    const { drive } = setup({
      respond: () => jsonResponse({ data: [{ provider: "AppleOAuth" }] }),
    });
    expect(valueOf(await drive(fetchWorkOsIdentities(API_KEY, "user_00")))).toEqual([
      { provider: "AppleOAuth" },
    ]);
  });
});
