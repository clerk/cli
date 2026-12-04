import { describe, expect, it } from "@effect/vitest";
import { Cause, Clock, Effect, Exit } from "effect";
import { FetchHttpClient } from "effect/http";
import { toFailure } from "../../../lib/errors.ts";
import { EXIT_CODE } from "../../../startup/errors.ts";
import type { Failure } from "../../../startup/failure.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type FakePlatformOptions,
  type RecordedRequest,
} from "../../../test/lib/platform.ts";
import { captureLog } from "../../../test/lib/effect.ts";
import type { UserLine } from "../lib/run-store.ts";
import { drive as driveProgram, assumeYes } from "../test-helpers.ts";
import {
  type Auth0ExportOptions,
  buildAuth0Export,
  exportAuth0Program,
  fetchAllAuth0Users,
  fetchAuth0Token,
  isAuth0Domain,
  mapAuth0UserToExport,
  normalizeAuth0Domain,
  resolveAuth0Credentials,
  withoutRedirects,
} from "./auth0.ts";

const CWD = "/project";
const CONFIG_DIR = "/fake-clerk";
/** Where runs land for the project at `CWD`. */
const RUNS_DIR = `${CWD}/.clerk/migrate`;

const CREDENTIALS = { domain: "t.auth0.com", clientId: "cid", clientSecret: "csec" };

const auth0User = (i: number, overrides: Record<string, unknown> = {}) => ({
  user_id: `auth0|a${i}`,
  email: `a${i}@x.dev`,
  email_verified: true,
  given_name: `Given${i}`,
  family_name: `Family${i}`,
  ...overrides,
});

/** Answers the token exchange plus one page of users per entry in `pages`. */
function fakeAuth0(pages: Record<string, unknown>[][], token: Response | null = null) {
  let page = 0;
  return (request: RecordedRequest): Response => {
    if (request.url.includes("/oauth/token")) {
      return token ?? jsonResponse({ access_token: "tok" });
    }
    return jsonResponse({
      users: pages[page++] ?? [],
      total: pages.reduce((sum, p) => sum + p.length, 0),
    });
  };
}

/** A fake platform outside any git checkout, and a way to run programs on it. */
function setup(options: FakePlatformOptions = {}) {
  const platform = fakePlatform({
    spawn: notARepo,
    ...options,
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, ...options.env },
  });
  const drive = <A, E>(
    program: Parameters<typeof driveProgram<A, E>>[0],
    mode: "human" | "agent" = "agent",
  ) => driveProgram(program, platform.layer, { mode });
  return { platform, drive };
}

/** A reported failure, with the fields any kind may carry readable without narrowing. */
type ReportedFailure = Failure & { exitCode?: number };

/** What a failed program reports to the global handler. */
const errorOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit)) as ReportedFailure;

/** The value a program succeeded with. */
function valueOf<A, E>(exit: Exit.Exit<A, E>): A {
  if (Exit.isFailure(exit)) throw new Error(`expected success, got: ${errorOf(exit).message}`);
  return exit.value;
}

const resolve = (
  options: Auth0ExportOptions,
  env: Record<string, string> = {},
  mode: "human" | "agent" = "agent",
) => setup({ env }).drive(resolveAuth0Credentials(options), mode);

const fetchUsers = (respond: FakePlatformOptions["respond"]) => {
  const { platform, drive } = setup({ respond });
  const result = drive(fetchAllAuth0Users({ credentials: CREDENTIALS, token: "tok" }));
  return { requests: platform.requests, result };
};

describe("normalizeAuth0Domain", () => {
  it.each([
    ["t.auth0.com", "t.auth0.com"],
    ["https://t.auth0.com", "t.auth0.com"],
    ["http://t.auth0.com/", "t.auth0.com"],
    ["  t.auth0.com  ", "t.auth0.com"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizeAuth0Domain(input)).toBe(expected);
  });
});

// The client secret goes to this host, so anything that could make URL parsing
// pick a different one is refused.
describe("isAuth0Domain", () => {
  it.each(["t.auth0.com", "https://t.auth0.com/", "login.example.com"])("accepts %s", (domain) => {
    expect(isAuth0Domain(domain)).toBe(true);
  });

  it.each([
    "t.auth0.com@attacker.example",
    "t.auth0.com/path",
    "t.auth0.com:8443",
    "t.auth0.com?x=1",
    "localhost",
  ])("refuses %s", (domain) => {
    expect(isAuth0Domain(domain)).toBe(false);
  });
});

describe("resolveAuth0Credentials", () => {
  it.effect("refuses a domain that would send the secret to another host", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* resolve(
        {},
        {
          AUTH0_DOMAIN: "t.auth0.com@attacker.example",
          AUTH0_CLIENT_ID: "c",
          AUTH0_CLIENT_SECRET: "s",
        },
      );
      expect(errorOf(exit).message).toMatch(/is not an Auth0 domain/);
    }),
  );

  it.effect("prefers flags", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const resolved = valueOf(
        yield* resolve(
          { domain: "flag.auth0.com", clientId: "f", clientSecret: "s" },
          { AUTH0_DOMAIN: "env.auth0.com" },
        ),
      );
      expect(resolved.domain).toBe("flag.auth0.com");
    }),
  );

  it.effect("a blank flag falls back to the environment, trimmed", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const resolved = valueOf(
        yield* resolve(
          { domain: " ", clientId: "  ", clientSecret: "" },
          { AUTH0_DOMAIN: "env.auth0.com ", AUTH0_CLIENT_ID: "c", AUTH0_CLIENT_SECRET: " s" },
        ),
      );
      expect(resolved).toMatchObject({ domain: "env.auth0.com", clientId: "c", clientSecret: "s" });
    }),
  );

  it.effect("falls back to the environment", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const resolved = valueOf(
        yield* resolve(
          {},
          {
            AUTH0_DOMAIN: "env.auth0.com",
            AUTH0_CLIENT_ID: "e",
            AUTH0_CLIENT_SECRET: "s",
          },
        ),
      );
      expect(resolved).toEqual({ domain: "env.auth0.com", clientId: "e", clientSecret: "s" });
    }),
  );

  it.effect("normalizes a domain that came with a scheme", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const resolved = valueOf(
        yield* resolve({ domain: "https://t.auth0.com/", clientId: "c", clientSecret: "s" }),
      );
      expect(resolved.domain).toBe("t.auth0.com");
    }),
  );

  // `-y` is "do not prompt", at a terminal too.
  it.effect("does not ask for missing credentials under -y", () =>
    Effect.gen(function* () {
      yield* captureLog;
      yield* assumeYes();
      const exit = yield* resolve({}, {}, "human");
      expect(errorOf(exit).message).toMatch(/cannot prompt here/);
    }),
  );

  it.effect("asks for whichever credentials are missing at a terminal", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { drive, platform } = setup({ texts: ["cid"], passwords: [" csec "] });
      const resolved = valueOf(
        yield* drive(resolveAuth0Credentials({ domain: "https://t.auth0.com" }), "human"),
      );
      expect(resolved).toEqual(CREDENTIALS);
      expect(platform.prompted).toEqual([
        "Machine-to-machine client ID",
        "Machine-to-machine client secret",
      ]);
      expect(captured.err).toContain("Auth0 needs a machine-to-machine application with the");
    }),
  );

  it.effect("asks for a credential whose variable is set but empty", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive, platform } = setup({
        env: { AUTH0_DOMAIN: "", AUTH0_CLIENT_ID: "cid", AUTH0_CLIENT_SECRET: "csec" },
        texts: ["t.auth0.com"],
      });
      const resolved = valueOf(yield* drive(resolveAuth0Credentials({}), "human"));
      expect(resolved).toEqual(CREDENTIALS);
      expect(platform.prompted).toEqual(["Auth0 tenant domain (e.g. my-tenant.us.auth0.com)"]);
    }),
  );

  it.effect("names a credential whose variable is set but empty as missing", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* resolve(
        {},
        { AUTH0_DOMAIN: "t.auth0.com", AUTH0_CLIENT_ID: "", AUTH0_CLIENT_SECRET: "s" },
      );
      expect(errorOf(exit).message).toMatch(/Missing: --client-id \(or AUTH0_CLIENT_ID\)\./);
    }),
  );

  // Agent mode is the signal there is nobody to ask.
  it.effect("names every missing credential at once rather than one at a time", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* resolve({});
      expect(errorOf(exit).message).toMatch(
        /--domain \(or AUTH0_DOMAIN\), --client-id \(or AUTH0_CLIENT_ID\), --client-secret \(or AUTH0_CLIENT_SECRET\)/,
      );
      expect(errorOf(exit).exitCode).toBe(EXIT_CODE.USAGE);
    }),
  );

  it.effect("names only what is actually missing", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* resolve({ domain: "t.auth0.com", clientId: "c" });
      expect(errorOf(exit).message).toMatch(
        /Missing: --client-secret \(or AUTH0_CLIENT_SECRET\)\./,
      );
    }),
  );
});

describe("fetchAuth0Token", () => {
  const token = (response: Response | null = null) => {
    const { platform, drive } = setup({ respond: fakeAuth0([[]], response) });
    return { requests: platform.requests, exit: drive(fetchAuth0Token(CREDENTIALS)) };
  };

  it.effect("exchanges client credentials for the Management API audience", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { requests, exit } = token();

      expect(valueOf(yield* exit)).toBe("tok");
      expect(requests[0]?.url).toBe("https://t.auth0.com/oauth/token");
      expect(requests[0]?.headers["content-type"]).toBe("application/json");
      expect(JSON.parse(requests[0]?.body ?? "")).toEqual({
        grant_type: "client_credentials",
        client_id: "cid",
        client_secret: "csec",
        audience: "https://t.auth0.com/api/v2/",
      });
    }),
  );

  it.effect("explains a rejection instead of surfacing a raw status", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit } = token(
        new Response(JSON.stringify({ error_description: "Wrong client secret" }), { status: 401 }),
      );

      expect(errorOf(yield* exit).message).toMatch(
        /Auth0 rejected the credentials \(401\): Wrong client secret/,
      );
    }),
  );

  // An outage is not a bad credential: no re-prompt, and exit 1, not 2.
  it.effect("a 5xx is an outage, not a rejected credential", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const error = errorOf(yield* token(new Response("{}", { status: 503 })).exit);
      expect(error.message).toContain("Auth0 did not issue a token (503)");
      expect(error.exitCode).not.toBe(EXIT_CODE.USAGE);
    }),
  );

  it.effect("does not follow a redirect with the client secret", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit } = token(
        new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } }),
      );
      expect(errorOf(yield* exit).message).toMatch(/did not issue a token \(307\)/);
    }),
  );

  it.effect("mentions the read:users scope, the usual cause", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit } = token(new Response("{}", { status: 403 }));
      expect(errorOf(yield* exit).message).toMatch(/read:users/);
    }),
  );

  it.effect(
    "refuses a token granted without read:users, so the credentials are asked for again",
    () =>
      Effect.gen(function* () {
        yield* captureLog;
        const error = errorOf(
          yield* token(jsonResponse({ access_token: "tok", scope: "read:clients" })).exit,
        );
        expect(error.message).toContain("without the `read:users` scope");
        expect(error.exitCode).toBe(EXIT_CODE.USAGE);
      }),
  );

  it.effect("takes a token whose scope includes read:users", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit } = token(
        jsonResponse({ access_token: "tok", scope: "read:clients read:users" }),
      );
      expect(valueOf(yield* exit)).toBe("tok");
    }),
  );

  it.effect("names the tenant's own domain when the credentials are rejected", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit } = token(new Response("{}", { status: 401 }));
      expect(errorOf(yield* exit).message).toMatch(/not a custom domain/);
    }),
  );

  it.effect("fails when a 200 carries no token", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const error = errorOf(yield* token(jsonResponse({})).exit);
      expect(error.kind).toBe("cli");
      expect(error.exitCode).toBe(EXIT_CODE.USAGE);
    }),
  );
});

// A followed 307/308 would resend the client secret or bearer token.
describe("withoutRedirects", () => {
  it.effect("sends with fetch's redirect mode set to manual", () =>
    Effect.gen(function* () {
      const init = yield* withoutRedirects(
        Effect.gen(function* () {
          return yield* FetchHttpClient.RequestInit;
        }),
      );
      expect(init.redirect).toBe("manual");
    }),
  );
});

describe("fetchAllAuth0Users", () => {
  it.effect("pages until a short page arrives", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { requests, result } = fetchUsers(
        fakeAuth0([
          Array.from({ length: 100 }, (_, i) => auth0User(i)),
          Array.from({ length: 4 }, (_, i) => auth0User(100 + i)),
        ]),
      );

      const { users: all, truncated } = valueOf(yield* result);

      expect(all).toHaveLength(104);
      expect(truncated).toBe(false);
      expect(requests[0]?.url).toContain("page=0");
      expect(requests[1]?.url).toContain("page=1");
      expect(requests).toHaveLength(2);
    }),
  );

  // Offset pages: paging past a short one would skip the records after it.
  // The export says it is short instead of passing for complete.
  it.effect("a short page before the total ends it, and says the export is short", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { requests, result } = fetchUsers(
        fakeAuth0([
          Array.from({ length: 100 }, (_, i) => auth0User(i)),
          Array.from({ length: 50 }, (_, i) => auth0User(100 + i)),
          Array.from({ length: 30 }, (_, i) => auth0User(150 + i)),
        ]),
      );

      const { users: all, truncated } = valueOf(yield* result);

      expect(all).toHaveLength(150);
      expect(truncated).toBe(true);
      expect(requests).toHaveLength(2);
      expect(captured.err).toContain("Auth0 reported 180 users but returned 150");
    }),
  );

  it.effect("backs off on a 429, honouring Retry-After, and carries on", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let calls = 0;
      const { platform, drive } = setup({
        respond: () => {
          calls++;
          if (calls === 1) {
            return new Response("Too Many Requests", {
              status: 429,
              headers: { "retry-after": "1" },
            });
          }
          return jsonResponse({ users: [auth0User(0)], total: 1 });
        },
      });

      const { users: all, elapsed } = valueOf(
        yield* drive(
          Effect.gen(function* () {
            const started = yield* Clock.currentTimeMillis;
            const result = yield* fetchAllAuth0Users({ credentials: CREDENTIALS, token: "tok" });
            return { ...result, elapsed: (yield* Clock.currentTimeMillis) - started };
          }),
        ),
      );

      expect(all).toHaveLength(1);
      expect(platform.requests).toHaveLength(2);
      expect(elapsed).toBeGreaterThanOrEqual(1000);
    }),
  );

  it.effect("gives up after repeated 429s, saying nothing was exported", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = fetchUsers(() => new Response("Too Many Requests", { status: 429 }));
      const error = errorOf(yield* result);
      expect(error.message).toMatch(
        /Auth0 kept rate-limiting the Management API \(429, \d+ retries\)/,
      );
      expect(error.exitCode).toBe(EXIT_CODE.GENERAL);
    }),
  );

  // A sign-up mid-export can shift a page and repeat a user.
  it.effect("asks for a stable order, and exports a repeated user once", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { requests, result } = fetchUsers(
        fakeAuth0([
          Array.from({ length: 100 }, (_, i) => auth0User(i)),
          [auth0User(99), auth0User(100)],
        ]),
      );

      const { users: all } = valueOf(yield* result);

      expect(requests[0]?.url).toContain("sort=created_at%3A1");
      expect(requests[0]?.headers.authorization).toBe("Bearer tok");
      expect(all.map((user) => user.user_id).filter((id) => id === "auth0|a99")).toHaveLength(1);
      expect(all).toHaveLength(101);
    }),
  );

  // Offset 1000 is past what this endpoint serves.
  it.effect("never asks for a page past offset 1000", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { requests, result } = fetchUsers(
        fakeAuth0(
          Array.from({ length: 12 }, (_, page) =>
            Array.from({ length: 100 }, (_, i) => auth0User(page * 100 + i)),
          ),
        ),
      );

      valueOf(yield* result);

      expect(requests).toHaveLength(10);
      expect(requests.at(-1)?.url).toContain("page=9");
    }),
  );

  it.effect("ends on a short page when Auth0 sends no total", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const pages = [Array.from({ length: 100 }, (_, i) => auth0User(i)), [auth0User(100)]];
      let page = 0;
      const { requests, result } = fetchUsers(() => jsonResponse({ users: pages[page++] ?? [] }));

      const { users: all } = valueOf(yield* result);

      expect(all).toHaveLength(101);
      expect(requests).toHaveLength(2);
    }),
  );

  it.effect("asks for totals and the documented page size", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { requests, result } = fetchUsers(fakeAuth0([[]]));
      valueOf(yield* result);
      expect(requests[0]?.url).toContain("per_page=100");
      expect(requests[0]?.url).toContain("include_totals=true");
    }),
  );

  // Auth0 caps offset pagination at 1000. Returning the first thousand quietly
  // would read as "that is everyone".
  it.effect("stops at Auth0's 1000-record ceiling and says so", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { result } = fetchUsers(
        fakeAuth0(
          Array.from({ length: 12 }, (_, page) =>
            Array.from({ length: 100 }, (_, i) => auth0User(page * 100 + i)),
          ),
        ),
      );

      const { users: all, truncated } = valueOf(yield* result);

      expect(all).toHaveLength(1000);
      expect(truncated).toBe(true);
      expect(captured.err).toContain("only pages through the first 1000 users");
      expect(captured.err).toContain("bulk user export job");
    }),
  );

  // Auth0 reports a larger tenant's total as 1000, so 1000 of 1000 cannot be
  // told apart from 1000 of 50,000.
  it.effect("a total of exactly 1000 may hide more, and says so", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { result } = fetchUsers(
        fakeAuth0(
          Array.from({ length: 10 }, (_, page) =>
            Array.from({ length: 100 }, (_, i) => auth0User(page * 100 + i)),
          ),
        ),
      );

      const { users: all, truncated } = valueOf(yield* result);

      expect(all).toHaveLength(1000);
      expect(truncated).toBe(true);
      expect(captured.err).toContain("so there may be more");
    }),
  );

  it.effect("does not follow a redirect with the bearer token", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = fetchUsers(
        () =>
          new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }),
      );

      expect(errorOf(yield* result).message).toMatch(/Auth0 returned 302 listing users/);
    }),
  );

  // As `response.json()` does: the parse error itself, as an unexpected failure.
  it.effect("a user listing that is not JSON fails as the parse", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = fetchUsers((request) =>
        request.url.includes("/oauth/token")
          ? jsonResponse({ access_token: "tok" })
          : new Response("<html>", { status: 200 }),
      );

      const exit = yield* result;
      if (Exit.isSuccess(exit)) throw new Error("expected a failure");
      const defect = Cause.squash(exit.cause);
      expect(defect).toBeInstanceOf(SyntaxError);
      expect((defect as Error).message).toBe("JSON Parse error: Unrecognized token '<'");
    }),
  );

  it.effect("raises a clear error on a failed page request", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = fetchUsers(() => new Response("nope", { status: 500 }));

      expect(errorOf(yield* result).message).toMatch(/Auth0 returned 500 listing users/);
    }),
  );
});

describe("mapAuth0UserToExport", () => {
  it("keeps the fields the auth0 transformer maps from", () => {
    expect(
      mapAuth0UserToExport(auth0User(0, { phone_number: "+1555", created_at: "2025-01-01" })),
    ).toEqual({
      user_id: "auth0|a0",
      email: "a0@x.dev",
      given_name: "Given0",
      family_name: "Family0",
      phone_number: "+1555",
      created_at: "2025-01-01",
      email_verified: true,
    });
  });

  // Dropping a false flag would import an unconfirmed address as verified.
  it.each([
    ["email_verified", false],
    ["phone_verified", false],
  ])("keeps %s when it is %j", (field, value) => {
    const mapped = mapAuth0UserToExport(auth0User(0, { [field]: value }));
    expect(mapped[field]).toBe(value);
  });

  it("drops tenant internals the import has no use for", () => {
    const mapped = mapAuth0UserToExport(
      auth0User(0, {
        identities: [{ provider: "auth0" }],
        logins_count: 42,
        last_login: "2026-01-01",
        multifactor: ["guardian"],
      }),
    );
    for (const noise of ["identities", "logins_count", "last_login", "multifactor"]) {
      expect(noise in mapped).toBe(false);
    }
  });

  it("keeps blocked only when it is true", () => {
    expect(mapAuth0UserToExport(auth0User(0, { blocked: true })).blocked).toBe(true);
    expect("blocked" in mapAuth0UserToExport(auth0User(0, { blocked: false }))).toBe(false);
  });

  it("keeps name", () => {
    expect(mapAuth0UserToExport(auth0User(0, { name: "Ada Lovelace" })).name).toBe("Ada Lovelace");
  });

  it("omits empty metadata", () => {
    const mapped = mapAuth0UserToExport(
      auth0User(0, { user_metadata: {}, app_metadata: { plan: "pro" } }),
    );
    expect("user_metadata" in mapped).toBe(false);
    expect(mapped.app_metadata).toEqual({ plan: "pro" });
  });
});

describe("buildAuth0Export", () => {
  it("counts coverage and records each user", () => {
    const lines: UserLine[] = [];
    const { users, coverage } = buildAuth0Export(
      [auth0User(0), auth0User(1, { given_name: undefined })],
      (line) => lines.push(line),
    );

    expect(users).toHaveLength(2);
    const byLabel = Object.fromEntries(coverage.map((c) => [c.label, c.count]));
    expect(byLabel["have an email address"]).toBe(2);
    expect(byLabel["have a first name"]).toBe(1);

    expect(lines.map((line) => line.status)).toEqual(["exported", "exported"]);
  });

  // Import splits a plain `name`, so coverage counts it the same way, and
  // drops the email Auth0 fills `name` with for database users.
  it("counts the names import would split from `name`", () => {
    const bare = { given_name: undefined, family_name: undefined };
    const { coverage } = buildAuth0Export([
      auth0User(0, { ...bare, name: "Ada Abbott" }),
      auth0User(1, { ...bare, name: "Grace" }),
      auth0User(2, { ...bare, name: "a2@x.dev" }),
    ]);

    const byLabel = Object.fromEntries(coverage.map((c) => [c.label, c.count]));
    expect(byLabel["have a first name"]).toBe(2);
    expect(byLabel["have a last name"]).toBe(1);
  });
});

/** A fake Auth0 tenant, and the export program run against it from `CWD`. */
function setupExport(pages: Record<string, unknown>[][]) {
  const { platform, drive } = setup({ respond: fakeAuth0(pages) });
  const run = (options: Auth0ExportOptions, mode: "human" | "agent" = "agent") =>
    drive(exportAuth0Program({ ...CREDENTIALS, cwd: CWD, ...options }), mode);

  /** The envelope the one export run in this project wrote. */
  const onlyExportFile = () => {
    const files = Object.keys(platform.files).filter(
      (file) => file.startsWith(`${RUNS_DIR}/`) && file.endsWith("/export.json"),
    );
    expect(files).toHaveLength(1);
    return JSON.parse(platform.files[files[0] as string] as string) as {
      source: string;
      users: Record<string, unknown>[];
    };
  };

  return { platform, run, onlyExportFile };
}

describe("exportAuth0", () => {
  it.effect("writes the default path and reports coverage", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, onlyExportFile } = setupExport([[auth0User(0)], []]);

      valueOf(yield* run({}, "human"));

      expect(onlyExportFile()).toMatchObject({ source: "auth0" });
      expect(onlyExportFile().users[0]?.user_id).toBe("auth0|a0");
      expect(captured.err).toContain("Field coverage");
    }),
  );

  it.effect("names the command that consumes the file", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setupExport([[auth0User(0)], []]);
      valueOf(yield* run({ output: "exports/mine.json" }, "human"));
      expect(captured.err).toMatch(/clerk migrate import \d{8}-\d{6}-[0-9a-f]{4}/);
    }),
  );

  // `--json` only decides what goes to stdout: a human terminal still gets the
  // frame and spinners on stderr.
  it.effect("--json at a human terminal still draws the frame", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setupExport([[auth0User(0)], []]);

      valueOf(yield* run({ json: true }, "human"));

      expect(captured.err).toContain("Exporting users from Auth0");
      expect(JSON.parse(captured.out)).toMatchObject({ users: 1 });
    }),
  );

  it.effect("--output controls the destination", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setupExport([[auth0User(0)], []]);

      valueOf(yield* run({ output: "tenant.json" }));

      expect(platform.files[`${CWD}/tenant.json`]).toBeDefined();
    }),
  );

  // Auth0 only releases hashes through a support request; finding that out
  // after the import means nobody can sign in.
  it.effect("says plainly that password hashes are not in the file", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setupExport([[auth0User(0)], []]);
      valueOf(yield* run({}));
      expect(captured.err).toContain("does not return password hashes");
    }),
  );

  it.effect("asks for the credentials again when Auth0 rejects them", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      let tokens = 0;
      const { platform, drive } = setup({
        texts: ["t.auth0.com", "cid"],
        passwords: ["csec"],
        respond: (request) => {
          if (request.url.includes("/oauth/token")) {
            tokens++;
            return tokens === 1
              ? new Response("{}", { status: 401 })
              : jsonResponse({ access_token: "tok" });
          }
          return jsonResponse({ users: [auth0User(0)], total: 1 });
        },
      });

      // The re-ask needs a terminal to read: the fake platform's stdin is one.
      const exit = yield* drive(
        exportAuth0Program({ ...CREDENTIALS, clientSecret: "wrong", cwd: CWD }),
        "human",
      );

      valueOf(exit);
      expect(tokens).toBe(2);
      expect(captured.err).toContain("Auth0 rejected the credentials (401)");
      const sent = platform.requests.filter((r) => r.url.includes("/oauth/token"));
      expect(JSON.parse(sent[1]?.body ?? "").client_secret).toBe("csec");
    }),
  );
});
