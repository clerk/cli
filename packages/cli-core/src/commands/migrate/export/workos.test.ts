import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// Colour is on or off depending on the runner, so rows are compared bare.
import { stripVTControlCharacters as stripAnsi } from "node:util";
import type { UserLine } from "../lib/run-store.ts";
import { formatSection } from "./shared.ts";
import { CliError, EXIT_CODE } from "../../../lib/errors.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
import { setAssumeYes } from "../lib/assume-yes.ts";
import {
  buildIdentityReport,
  buildWorkOsExport,
  exportWorkOs,
  fetchAllWorkOsIdentities,
  fetchAllWorkOsUsers,
  fetchWorkOsIdentities,
  fetchWorkOsPage,
  mapWorkOsUserToExport,
  resolveWithIdentities,
  resolveWorkOsApiKey,
  type WorkOsIdentity,
} from "./workos.ts";

const captured = useCaptureLog();

const API_KEY = "sk_test";
// A digest the `workos` source keeps, so the coverage row counts it.
const BCRYPT = `$2b$10$${"a".repeat(53)}`;

let workDir: string;
let originalCwd: string;
let originalFetch: typeof globalThis.fetch;
let requests: string[];

let originalMode: string | undefined;

beforeAll(() => {
  originalMode = process.env.CLERK_MODE;
  originalCwd = process.cwd();
  originalFetch = globalThis.fetch;
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-expworkos-")));
  process.chdir(workDir);
});

afterAll(() => {
  if (originalMode === undefined) delete process.env.CLERK_MODE;
  else process.env.CLERK_MODE = originalMode;
  globalThis.fetch = originalFetch;
  process.chdir(originalCwd);
  fs.rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  // Tests that need a prompt set human mode themselves; without this a leaked
  // "human" from an earlier test stops a later one on the destination prompt.
  process.env.CLERK_MODE = "agent";
  requests = [];
  fs.rmSync(path.join(workDir, ".clerk"), { recursive: true, force: true });
  fs.rmSync(path.join(workDir, "exports"), { recursive: true, force: true });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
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
 * Stubs one users page per entry in `pages`, chaining the cursor, plus an
 * identities response per user id in `identities`.
 */
function stubWorkOs(
  pages: Record<string, unknown>[][],
  identities: Record<string, WorkOsIdentity[] | "fail"> = {},
) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input.toString();
    requests.push(url);

    const identityMatch = /\/users\/([^/]+)\/identities/.exec(url);
    if (identityMatch) {
      const entry = identities[identityMatch[1] as string];
      if (entry === "fail") return new Response("nope", { status: 500 });
      return Response.json(entry ?? []);
    }

    const after = new URL(url).searchParams.get("after");
    const index = after ? Number(after.replace("cursor", "")) : 0;
    const isLast = index >= pages.length - 1;
    return Response.json({
      data: pages[index] ?? [],
      list_metadata: { after: isLast ? null : `cursor${index + 1}` },
    });
  }) as unknown as typeof fetch;
}

/**
 * Wraps the stubbed fetch so the first `times` requests matching `pattern`
 * answer 429, with a short Retry-After so the backoff takes milliseconds.
 */
function throttle(pattern: RegExp, times: number) {
  const served = globalThis.fetch;
  let throttled = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (pattern.test(input.toString()) && throttled < times) {
      throttled++;
      requests.push(input.toString());
      return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0.01" } });
    }
    return served(input, init);
  }) as unknown as typeof fetch;
}

describe("resolveWorkOsApiKey", () => {
  test("prefers the flag", async () => {
    expect(await resolveWorkOsApiKey({ apiKey: "sk_flag" }, {})).toBe("sk_flag");
  });

  test("falls back to the environment", async () => {
    expect(await resolveWorkOsApiKey({}, { WORKOS_API_KEY: "sk_env" })).toBe("sk_env");
  });

  test("a blank flag falls back to the environment", async () => {
    expect(await resolveWorkOsApiKey({ apiKey: "  " }, { WORKOS_API_KEY: "sk_env" })).toBe(
      "sk_env",
    );
  });

  // Tests run non-TTY, the same signal an agent gives.
  test("names the flag and the variable when neither supplied one", async () => {
    await expect(resolveWorkOsApiKey({}, {})).rejects.toThrow(
      /Missing: --api-key \(or WORKOS_API_KEY\)\./,
    );
  });

  test("does not prompt under --json, even with a human at the TTY", async () => {
    process.env.CLERK_MODE = "human";
    await expect(resolveWorkOsApiKey({ json: true }, {})).rejects.toThrow(/cannot prompt here/);
  });

  // `-y` is "do not prompt", at a terminal too, as for every other export.
  test("does not prompt for a missing key under -y", async () => {
    process.env.CLERK_MODE = "human";
    setAssumeYes(true);
    try {
      await expect(resolveWorkOsApiKey({}, {})).rejects.toThrow(/cannot prompt here/);
    } finally {
      setAssumeYes(false);
    }
  });
});

describe("fetchWorkOsPage", () => {
  test("asks for the documented page size", async () => {
    stubWorkOs([[]]);
    await fetchWorkOsPage(API_KEY);
    expect(requests[0]).toContain("limit=100");
  });

  test("explains a rejection instead of surfacing a raw status", async () => {
    globalThis.fetch = (async () =>
      Response.json({ message: "Unauthorized" }, { status: 401 })) as unknown as typeof fetch;

    await expect(fetchWorkOsPage(API_KEY)).rejects.toThrow(
      /WorkOS returned 401 listing users: Unauthorized/,
    );
  });

  // The usual cause is a publishable key, or a key from the other environment.
  test("points at the key itself", async () => {
    globalThis.fetch = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    await expect(fetchWorkOsPage(API_KEY)).rejects.toThrow(/secret key/);
  });
});

describe("fetchAllWorkOsUsers", () => {
  test("follows the cursor until it comes back null", async () => {
    stubWorkOs([
      Array.from({ length: 100 }, (_, i) => workosUser(i)),
      Array.from({ length: 4 }, (_, i) => workosUser(100 + i)),
    ]);

    const all = await fetchAllWorkOsUsers({ apiKey: API_KEY });

    expect(all).toHaveLength(104);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("after=cursor1");
  });

  // A 429 used to end the export and drop the pages already read.
  test("backs off on a 429 while paging, and carries on", async () => {
    stubWorkOs([[workosUser(0)], [workosUser(1)]]);
    throttle(/after=cursor1/, 2);

    const all = await fetchAllWorkOsUsers({ apiKey: API_KEY });

    expect(all).toHaveLength(2);
    expect(requests.filter((url) => url.includes("after=cursor1"))).toHaveLength(3);
  });

  test("stops with the reason once paging runs out of retries", async () => {
    stubWorkOs([[workosUser(0)], [workosUser(1)]]);
    throttle(/after=cursor1/, 100);

    await expect(fetchAllWorkOsUsers({ apiKey: API_KEY })).rejects.toThrow(
      /WorkOS kept rate-limiting the API \(429, 5 retries\)\. Nothing was exported\./,
    );
  });

  // Cursor pagination has no record ceiling, so a full page that happens to be
  // the last one must not read as "there is more".
  test("stops on a full final page", async () => {
    stubWorkOs([Array.from({ length: 100 }, (_, i) => workosUser(i))]);
    expect(await fetchAllWorkOsUsers({ apiKey: API_KEY })).toHaveLength(100);
    expect(requests).toHaveLength(1);
  });

  test("stops when WorkOS hands back the cursor it was given", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      requests.push(input.toString());
      return Response.json({ data: [workosUser(0)], list_metadata: { after: "stuck" } });
    }) as unknown as typeof fetch;

    await expect(fetchAllWorkOsUsers({ apiKey: API_KEY })).rejects.toThrow(
      /same pagination cursor twice \(stuck\)/,
    );
    expect(requests).toHaveLength(2);
  });

  test("reuses a page already fetched rather than asking twice", async () => {
    stubWorkOs([[workosUser(0)]]);
    const firstPage = await fetchWorkOsPage(API_KEY);
    requests = [];

    expect(await fetchAllWorkOsUsers({ apiKey: API_KEY, firstPage })).toHaveLength(1);
    expect(requests).toHaveLength(0);
  });
});

describe("resolveWithIdentities", () => {
  test("is on when the flag asked for it", async () => {
    expect(await resolveWithIdentities({ withIdentities: true }, 10)).toBe(true);
  });

  // The fan-out is one request per user and nothing it returns can be
  // imported, so it is never the default.
  test("is off without the flag when there is nobody to ask", async () => {
    expect(await resolveWithIdentities({}, 10)).toBe(false);
  });

  test("is off when `--no-with-identities` said so, even under -y", async () => {
    setAssumeYes(true);
    try {
      expect(await resolveWithIdentities({ withIdentities: false }, 10)).toBe(false);
    } finally {
      setAssumeYes(false);
    }
  });

  // One request per user, for nothing the import can use: `-y` takes the
  // prompt's default rather than committing to it unasked.
  test("is off under -y, which takes the prompt's default", async () => {
    process.env.CLERK_MODE = "human";
    setAssumeYes(true);
    try {
      expect(await resolveWithIdentities({}, 10)).toBe(false);
    } finally {
      setAssumeYes(false);
    }
  });

  test("is off under --json, even with a human at the TTY", async () => {
    process.env.CLERK_MODE = "human";
    expect(await resolveWithIdentities({ json: true }, 10)).toBe(false);
  });

  test("does not ask when there are no users to ask about", async () => {
    process.env.CLERK_MODE = "human";
    expect(await resolveWithIdentities({}, 0)).toBe(false);
  });
});

describe("fetchAllWorkOsIdentities", () => {
  test("collects each user's providers", async () => {
    stubWorkOs([[]], {
      user_00: [{ provider: "GoogleOAuth", idp_id: "g1", type: "OAuth" }],
      user_01: [],
    });

    const { identities, failed } = await fetchAllWorkOsIdentities({
      apiKey: API_KEY,
      users: [workosUser(0), workosUser(1)],
    });

    expect(identities.get("user_00")).toEqual([
      { provider: "GoogleOAuth", idp_id: "g1", type: "OAuth" },
    ]);
    expect(identities.get("user_01")).toEqual([]);
    expect(failed).toBe(0);
  });

  // "Lookup failed" and "has no providers" are different facts, and flattening
  // the first into the second would put a wrong number in the report.
  test("leaves a failed lookup absent rather than empty, and counts it", async () => {
    stubWorkOs([[]], { user_00: "fail", user_01: [] });

    const { identities, failed } = await fetchAllWorkOsIdentities({
      apiKey: API_KEY,
      users: [workosUser(0), workosUser(1)],
    });

    expect(identities.has("user_00")).toBe(false);
    expect(identities.get("user_01")).toEqual([]);
    expect(failed).toBe(1);
  });

  // A 429 used to count the user as not readable on the first try.
  test("backs off on a 429 rather than counting the user as not readable", async () => {
    stubWorkOs([[]], { user_00: [{ provider: "GitHubOAuth", idp_id: "g", type: "OAuth" }] });
    throttle(/user_00\/identities/, 2);

    const { identities, failed } = await fetchAllWorkOsIdentities({
      apiKey: API_KEY,
      users: [workosUser(0)],
    });

    expect(identities.get("user_00")).toHaveLength(1);
    expect(failed).toBe(0);
  });

  test("counts a user not readable only once its retries run out", async () => {
    stubWorkOs([[]], { user_01: [] });
    throttle(/user_00\/identities/, 100);

    const { identities, failed } = await fetchAllWorkOsIdentities({
      apiKey: API_KEY,
      users: [workosUser(0), workosUser(1)],
    });

    expect(identities.has("user_00")).toBe(false);
    expect(identities.get("user_01")).toEqual([]);
    expect(failed).toBe(1);
  });
});

test("fetchWorkOsIdentities keeps the user ID inside its path segment", async () => {
  stubWorkOs([[]]);
  await fetchWorkOsIdentities(API_KEY, "user_01/../x?y#z");
  expect(requests[0]).toBe(
    "https://api.workos.com/user_management/users/user_01%2F..%2Fx%3Fy%23z/identities",
  );
});

// A key revoked partway would otherwise mark every later user unreadable and
// let the export finish as if it had worked.
test("fetchAllWorkOsIdentities stops on a rejected key rather than counting it", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    requests.push(input.toString());
    return Response.json({ message: "Unauthorized" }, { status: 401 });
  }) as unknown as typeof fetch;
  const users = Array.from({ length: 50 }, (_, i) => workosUser(i));

  const error = (await fetchAllWorkOsIdentities({ apiKey: API_KEY, users }).catch(
    (e: unknown) => e,
  )) as CliError;

  expect(error).toBeInstanceOf(CliError);
  expect(error.exitCode).toBe(EXIT_CODE.USAGE);
  expect(requests.length).toBeLessThan(users.length);
});

// At 20 a second, 400 queued users would otherwise spend 20 seconds taking
// paced turns only to be skipped.
test("fetchAllWorkOsIdentities stops at once on a rejected key, without pacing the rest", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    requests.push(input.toString());
    return Response.json({ message: "Unauthorized" }, { status: 401 });
  }) as unknown as typeof fetch;
  const users = Array.from({ length: 400 }, (_, i) => workosUser(i));

  const started = performance.now();
  await fetchAllWorkOsIdentities({ apiKey: API_KEY, users }).catch(() => {});

  expect(performance.now() - started).toBeLessThan(3000);
});

test("fetchAllWorkOsIdentities counts a user with no id as failed", async () => {
  stubWorkOs([[]], { user_00: [] });

  const { identities, failed } = await fetchAllWorkOsIdentities({
    apiKey: API_KEY,
    users: [workosUser(0), { ...workosUser(1), id: undefined }],
  });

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

  // Always shown: seeing zero before the import is the point.
  test("reports the password row at zero, naming the flag, without the CSV", () => {
    const { coverage, unmatchedHashes } = buildWorkOsExport([workosUser(0)]);
    expect(coverage.at(-1)).toEqual({
      label: "have a password hash (needs --password-hashes)",
      count: 0,
    });
    expect(unmatchedHashes).toBe(0);
  });

  test("merges CSV hashes by email, ignoring case, and counts the leftovers", () => {
    const hashes = new Map([
      ["a0@x.dev", BCRYPT],
      ["gone@x.dev", "$2b$10$gone"],
    ]);
    const { users, coverage, unmatchedHashes } = buildWorkOsExport(
      [workosUser(0, { email: "A0@X.dev" }), workosUser(1)],
      undefined,
      undefined,
      hashes,
    );

    expect(users[0]?.password_hash).toBe(BCRYPT);
    expect("password_hash" in (users[1] ?? {})).toBe(false);
    expect(coverage.at(-1)).toEqual({ label: "have a password hash", count: 1 });
    expect(unmatchedHashes).toBe(1);
  });

  // 300/300 followed by 300 resets would hide the gap the row is there to show.
  test("counts only hashes Clerk can verify, and reports the rest", () => {
    const hashes = new Map([
      ["a0@x.dev", BCRYPT],
      ["a1@x.dev", "$bcrypt-ssha$v=1$c2FsdA$aGFzaA"],
    ]);
    const { users, coverage, unverifiableHashes } = buildWorkOsExport(
      [workosUser(0), workosUser(1)],
      undefined,
      undefined,
      hashes,
    );

    expect(users[1]?.password_hash).toBe("$bcrypt-ssha$v=1$c2FsdA$aGFzaA");
    expect(coverage.at(-1)).toEqual({ label: "have a password hash", count: 1 });
    expect(unverifiableHashes).toBe(1);
  });

  // The CSV has no user ID, so a shared email can't say whose hash it is.
  test("refuses an email two WorkOS users share when the CSV has its hash", () => {
    const build = () =>
      buildWorkOsExport(
        [workosUser(0, { email: "A0@x.dev" }), workosUser(1, { email: "a0@x.dev" })],
        undefined,
        undefined,
        new Map([["a0@x.dev", "$2b$10$hash0"]]),
      );
    expect(build).toThrow("Two WorkOS users have the email a0@x.dev");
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

/** The envelope the one export run in this project wrote. */
function onlyExportFile(): string {
  const dir = path.join(workDir, ".clerk", "migrate");
  const entries = fs.readdirSync(dir);
  expect(entries).toHaveLength(1);
  return path.join(dir, entries[0] as string, "export.json");
}

/** The users inside that envelope. */
function exportedUsers(): Record<string, unknown>[] {
  return (
    JSON.parse(fs.readFileSync(onlyExportFile(), "utf-8")) as { users: Record<string, unknown>[] }
  ).users;
}

describe("exportWorkOs", () => {
  test("writes the default path and reports coverage", async () => {
    stubWorkOs([[workosUser(0)]]);

    await exportWorkOs({ apiKey: API_KEY });
    expect(JSON.parse(fs.readFileSync(onlyExportFile(), "utf-8"))).toMatchObject({
      source: "workos",
    });
    const written = exportedUsers();
    expect(written[0]?.id).toBe("user_00");
    expect(captured.err).toContain("Field coverage");
  });

  test("names the command that consumes the file", async () => {
    stubWorkOs([[workosUser(0)]]);
    // The suggestion rides the gutter's Next steps block, which only renders
    // in human mode.
    process.env.CLERK_MODE = "human";
    // --output answers the destination prompt, and --with-identities answers
    // the providers question, so human mode stops on neither.
    await exportWorkOs({ apiKey: API_KEY, output: "exports/mine.json", withIdentities: true });
    expect(captured.err).toMatch(/clerk migrate import \d{8}-\d{6}-[0-9a-f]{4}/);
  });

  test("--output controls the destination", async () => {
    stubWorkOs([[workosUser(0)]]);

    await exportWorkOs({ apiKey: API_KEY, output: "tenant.json" });

    expect(fs.existsSync(path.join(workDir, "tenant.json"))).toBe(true);
  });

  test("skips the per-user identity fan-out unless asked", async () => {
    stubWorkOs([[workosUser(0), workosUser(1)]]);

    await exportWorkOs({ apiKey: API_KEY, output: "plain.json" });

    expect(requests.filter((url) => url.includes("/identities"))).toHaveLength(0);
  });

  test("--with-identities records each user's providers in the file", async () => {
    stubWorkOs([[workosUser(0)]], { user_00: [{ provider: "GoogleOAuth", idp_id: "g1" }] });

    await exportWorkOs({ apiKey: API_KEY, output: "rich.json", withIdentities: true });

    const written = (
      JSON.parse(fs.readFileSync(path.join(workDir, "rich.json"), "utf-8")) as {
        users: Record<string, unknown>[];
      }
    ).users;
    expect(written[0]?.identities).toEqual([{ provider: "GoogleOAuth", idp_id: "g1" }]);
  });

  // Finding this out after the import means nobody can sign in.
  test("says plainly that no credentials are in the file, and how to add them", async () => {
    stubWorkOs([[workosUser(0)]]);
    await exportWorkOs({ apiKey: API_KEY, output: "warned.json" });
    expect(captured.err).toContain("does not return password hashes or TOTP secrets");
    expect(captured.err).toContain("--password-hashes");
  });

  // WorkOS warns that some hashes contain commas.
  test("--password-hashes merges the support CSV into the file", async () => {
    stubWorkOs([[workosUser(0), workosUser(1)]]);
    fs.writeFileSync(
      path.join(workDir, "hashes.csv"),
      'email,password_hash,first_name,last_name\nA0@x.dev,"$pbkdf2$i=600000,d=sha256$c2FsdA$a2V5",Given0,Family0\nstranger@x.dev,$2b$10$x,S,T\n',
    );

    await exportWorkOs({ apiKey: API_KEY, output: "hashed.json", passwordHashes: "hashes.csv" });

    const written = (
      JSON.parse(fs.readFileSync(path.join(workDir, "hashed.json"), "utf-8")) as {
        users: Record<string, unknown>[];
      }
    ).users;
    expect(written[0]?.password_hash).toBe("$pbkdf2$i=600000,d=sha256$c2FsdA$a2V5");
    expect("password_hash" in (written[1] ?? {})).toBe(false);
    // The 3-byte key is short of pbkdf2_sha256's 32, so the import drops it.
    expect(captured.err).toContain("0/2 have a password hash");
    expect(captured.err).toContain("Clerk can't verify the hash format of 1 user in hashes.csv");
    expect(captured.err).toContain("1 email in hashes.csv matched no WorkOS user");
    expect(captured.err).not.toContain("does not return password hashes");
  });

  // Excel's "CSV UTF-8" adds a BOM, and Excel quotes every header.
  test("--password-hashes reads a CSV that starts with a BOM", async () => {
    stubWorkOs([[workosUser(0)]]);
    fs.writeFileSync(
      path.join(workDir, "bom.csv"),
      '﻿"email","password_hash"\n"a0@x.dev","$2b$10$hash0"\n',
    );

    await exportWorkOs({ apiKey: API_KEY, output: "bom.json", passwordHashes: "bom.csv" });

    const written = JSON.parse(fs.readFileSync(path.join(workDir, "bom.json"), "utf-8")) as {
      users: Record<string, unknown>[];
    };
    expect(written.users[0]?.password_hash).toBe("$2b$10$hash0");
  });

  test("--password-hashes refuses an --output that is the CSV itself", async () => {
    // WorkOS may send only one CSV, and a .json name doesn't stop it reading.
    const contents = `email,password_hash\na0@x.dev,${BCRYPT}\n`;
    fs.writeFileSync(path.join(workDir, "hashes.json"), contents);
    fs.symlinkSync("hashes.json", path.join(workDir, "link.json"));
    stubWorkOs([[workosUser(0)]]);

    for (const output of ["hashes.json", "./hashes.json", "link.json"]) {
      const error = await exportWorkOs({
        apiKey: API_KEY,
        output,
        passwordHashes: "hashes.json",
      }).catch((caught: unknown) => caught);
      expect((error as CliError).message).toContain("is the --password-hashes file");
      expect((error as CliError).exitCode).toBe(EXIT_CODE.USAGE);
    }
    expect(fs.readFileSync(path.join(workDir, "hashes.json"), "utf-8")).toBe(contents);
    expect(requests).toHaveLength(0);
  });

  test("--password-hashes skips blank hashes and trims and normalizes emails", async () => {
    // a1's email in the CSV is NFD (e + combining acute); WorkOS returns NFC.
    stubWorkOs([
      [workosUser(0), workosUser(1, { email: "\u00e91@x.dev" }), workosUser(2), workosUser(3)],
    ]);
    fs.writeFileSync(
      path.join(workDir, "mixed.csv"),
      `email,password_hash\na0@x.dev,\ne\u03011@x.dev,${BCRYPT}\n  A2@x.dev  ,${BCRYPT}\na3@x.dev,"  "\n`,
    );

    await exportWorkOs({ apiKey: API_KEY, output: "mixed.json", passwordHashes: "mixed.csv" });

    const written = JSON.parse(fs.readFileSync(path.join(workDir, "mixed.json"), "utf-8")) as {
      users: Record<string, unknown>[];
    };
    expect(written.users.map((user) => user.password_hash)).toEqual([
      undefined,
      BCRYPT,
      BCRYPT,
      undefined,
    ]);
    expect(captured.err).not.toContain("matched no WorkOS user");
  });

  test("--password-hashes reads a CSV whose first row is short", async () => {
    stubWorkOs([[workosUser(0)]]);
    // csv-parser leaves out the cells a short row lacks.
    fs.writeFileSync(
      path.join(workDir, "short.csv"),
      `email,password_hash\nnobody@x.dev\na0@x.dev,${BCRYPT}\n`,
    );

    await exportWorkOs({ apiKey: API_KEY, output: "short.json", passwordHashes: "short.csv" });

    const written = JSON.parse(fs.readFileSync(path.join(workDir, "short.json"), "utf-8")) as {
      users: Record<string, unknown>[];
    };
    expect(written.users[0]?.password_hash).toBe(BCRYPT);
  });

  // Each fails as an input error, before any request: a directory passes the
  // existence check, then fails when the stream reads it.
  test.each([
    ["an unreadable path", "dir.csv", undefined, "Couldn't read the password hash file"],
    ["a CSV without the columns", "cols.csv", "mail,hash\na0@x.dev,x\n", 'no "email" column'],
    ["a CSV with no users", "empty.csv", "email,password_hash\n", "lists no users"],
    [
      "a repeated column",
      "repeat.csv",
      "email,password_hash,email\na0@x.dev,x,a1@x.dev\n",
      'the column "email" twice',
    ],
    [
      "two hashes for one email",
      "dupes.csv",
      "email,password_hash\na0@x.dev,$2b$10$one\nA0@x.dev,$2b$10$two\n",
      "two different password hashes for a0@x.dev",
    ],
  ])("--password-hashes rejects %s", async (_, file, contents, message) => {
    if (contents === undefined) fs.mkdirSync(path.join(workDir, file), { recursive: true });
    else fs.writeFileSync(path.join(workDir, file), contents);
    stubWorkOs([[workosUser(0)]]);
    const error = await exportWorkOs({ apiKey: API_KEY, passwordHashes: file }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).message).toContain(message);
    expect((error as CliError).exitCode).toBe(EXIT_CODE.USAGE);
    expect(requests).toHaveLength(0);
  });

  test("--password-hashes stops before starting a run when two users share a hashed email", async () => {
    const runsDir = path.join(workDir, ".clerk", "migrate");
    const runsBefore = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).length : 0;
    stubWorkOs([[workosUser(0, { email: "a0@x.dev" }), workosUser(1, { email: "A0@x.dev" })]]);
    fs.writeFileSync(path.join(workDir, "shared.csv"), "email,password_hash\na0@x.dev,$2b$10$x\n");

    const error = await exportWorkOs({ apiKey: API_KEY, passwordHashes: "shared.csv" }).catch(
      (caught: unknown) => caught,
    );

    expect((error as CliError).exitCode).toBe(EXIT_CODE.USAGE);
    expect((error as CliError).message).toContain("Two WorkOS users have the email a0@x.dev");
    const runsAfter = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).length : 0;
    expect(runsAfter).toBe(runsBefore);
  });

  test("--password-hashes keeps one hash for a repeated identical row", async () => {
    stubWorkOs([[workosUser(0)]]);
    fs.writeFileSync(
      path.join(workDir, "same.csv"),
      `email,password_hash\na0@x.dev,${BCRYPT}\nA0@x.dev,${BCRYPT}\n`,
    );
    await exportWorkOs({ apiKey: API_KEY, output: "same.json", passwordHashes: "same.csv" });
    expect(captured.err).toContain("1/1 have a password hash");
    expect(captured.err).not.toContain("matched no WorkOS user");
    expect(captured.err).not.toContain("Clerk can't verify the hash format");
  });

  test("--password-hashes fails on a missing file before calling WorkOS", async () => {
    stubWorkOs([[workosUser(0)]]);
    const error = await exportWorkOs({ apiKey: API_KEY, passwordHashes: "nope.csv" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).message).toContain("No password hash file at");
    expect(requests).toHaveLength(0);
  });
});

describe("fetchWorkOsIdentities", () => {
  test("accepts the bare array the endpoint returns", async () => {
    stubWorkOs([[]], { user_00: [{ provider: "GoogleOAuth" }] });
    expect(await fetchWorkOsIdentities(API_KEY, "user_00")).toEqual([{ provider: "GoogleOAuth" }]);
  });

  // A move to WorkOS's usual envelope must not read as "no providers".
  test("accepts a { data } envelope too", async () => {
    globalThis.fetch = (async () =>
      Response.json({ data: [{ provider: "AppleOAuth" }] })) as unknown as typeof fetch;
    expect(await fetchWorkOsIdentities(API_KEY, "user_00")).toEqual([{ provider: "AppleOAuth" }]);
  });
});
