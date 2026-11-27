import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, Exit } from "effect";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MigrateError, toFailure } from "../../../lib/errors.ts";
import type { MainServices } from "../../../lib/runtime.ts";
import { EXIT_CODE } from "../../../startup/errors.ts";
import type { Failure } from "../../../startup/failure.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  type FakePlatformOptions,
  type RecordedRequest,
} from "../../../test/lib/platform.ts";
import { driveEffect, realFileSystem } from "../test-helpers.ts";
import {
  createDbClient,
  describeDbError,
  detectDbType,
  redactConnectionString,
  redactDbMessage,
  sqlitePath,
  DbQueryError,
  withDbClient,
  type DbClient,
} from "./db.ts";

let workDir: string;
let dbPath: string;

/** Runs `program` on the real disk, with `options` answering any HTTP. */
const drive = <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  options: FakePlatformOptions = {},
) => driveEffect(program, fakePlatform({ fileSystem: realFileSystem(), ...options }).layer);

/** What the global handler reports for a failed run. */
type Reported = Failure & { message: string; exitCode?: number };
const reported = <A, E>(exit: Exit.Exit<A, E>): Reported => toFailure(failureOf(exit)) as Reported;

/** The value of a run, or a throw carrying what the handler would print. */
async function run<A, E>(
  program: Effect.Effect<A, E, MainServices>,
  options: FakePlatformOptions = {},
): Promise<A> {
  const exit = await drive(program, options);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Object.assign(new Error(reported(exit).message), { failure: reported(exit) });
}

/** Opens a client on `connectionString`, runs `work`, and closes it. */
const withClient = <A, E>(
  connectionString: string,
  work: (client: DbClient) => Effect.Effect<A, E>,
  options: FakePlatformOptions = {},
) =>
  run(
    Effect.flatMap(createDbClient(connectionString), (client) =>
      work(client).pipe(Effect.ensuring(client.close)),
    ),
    options,
  );

beforeAll(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-db-")));
  dbPath = path.join(workDir, "test.sqlite");

  const db = new Database(dbPath, { create: true });
  db.run(`CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, "emailVerified" INTEGER)`);
  db.run(`INSERT INTO "user" VALUES (?, ?, ?)`, ["u1", "a@x.dev", 1]);
  db.run(`INSERT INTO "user" VALUES (?, ?, ?)`, ["u2", "b@x.dev", 0]);
  db.close();
});

afterAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe("detectDbType", () => {
  test.each([
    ["postgres://u:p@h/db", "postgres"],
    ["postgresql://u:p@h/db", "postgres"],
    ["POSTGRES://u:p@h/db", "postgres"],
    ["mysql://u:p@h/db", "mysql"],
    ["mysql2://u:p@h/db", "mysql"],
    ["./db.sqlite", "sqlite"],
    ["libsql://app-org.turso.io", "sqlite"],
    ["file:./db.sqlite", "sqlite"],
    ["/abs/path.db", "sqlite"],
    ["  postgres://u:p@h/db  ", "postgres"],
  ])("%s -> %s", (input, expected) => {
    expect(detectDbType(input)).toBe(expected as never);
  });
});

describe("redactConnectionString", () => {
  test.each([
    ["postgres://user:secret@host:5432/db", "postgres://***@host:5432/db"],
    ["mysql://root:hunter2@127.0.0.1:3306/app", "mysql://***@127.0.0.1:3306/app"],
    ["postgres://host/db", "postgres://host/db"],
    ["postgres-x://u:secret@host/db", "postgres-x://***@host/db"],
    ["libsql://app.turso.io?authToken=secret", "libsql://app.turso.io?authToken=***"],
    ["postgres://u@host/db?password=secret", "postgres://***@host/db?password=***"],
    [
      "postgres://host/db?sslmode=require&password=secret",
      "postgres://host/db?sslmode=require&password=***",
    ],
  ])("%s -> %s", (input, expected) => {
    expect(redactConnectionString(input)).toBe(expected);
  });

  // An unencoded `@` in the password is the most common mistake, and it is
  // exactly when the string ends up in an error message. Matching the first
  // `@` would leave the rest of the password visible.
  test("redacts a password containing an unencoded @", () => {
    const redacted = redactConnectionString("postgres://user:pa@ss@host/db");
    expect(redacted).toBe("postgres://***@host/db");
    expect(redacted).not.toContain("ss");
  });

  test("redacts a password containing a colon", () => {
    expect(redactConnectionString("postgres://user:a:b:c@host/db")).toBe("postgres://***@host/db");
  });

  test.each([["./db.sqlite"], ["/var/data/app.db"], ["file:./local.sqlite"]])(
    "leaves the credential-free path %s alone",
    (input) => {
      expect(redactConnectionString(input)).toBe(input);
    },
  );
});

describe("redactDbMessage", () => {
  test.each([
    ["the whole URL", "failed: postgres://u:pw%40x@h/db", "failed: postgres://***@h/db"],
    ["the password, raw", 'auth failed for "pw%40x"', 'auth failed for "***"'],
    ["the password, decoded", 'auth failed for "pw@x"', 'auth failed for "***"'],
  ])("redacts %s", (_label, message, expected) => {
    expect(redactDbMessage(message, "postgres://u:pw%40x@h/db")).toBe(expected);
  });

  test("redacts a libsql token from the URL or the environment", () => {
    expect(redactDbMessage("token abc is bad", "libsql://h.turso.io?authToken=abc")).toBe(
      "token *** is bad",
    );
    expect(
      redactDbMessage("token envtok is bad", "libsql://h.turso.io", { TURSO_AUTH_TOKEN: "envtok" }),
    ).toBe("token *** is bad");
  });

  test("leaves a message with no credentials alone", () => {
    expect(redactDbMessage("no such table: user", "./db.sqlite")).toBe("no such table: user");
  });
});

describe("sqlitePath", () => {
  test.each([
    ["./db.sqlite", "./db.sqlite"],
    ["file:./db.sqlite", "./db.sqlite"],
    ["file:/abs/db.sqlite", "/abs/db.sqlite"],
    ["./db.sqlite?mode=ro", "./db.sqlite"],
    ["  ./db.sqlite  ", "./db.sqlite"],
  ])("%s -> %s", (input, expected) => {
    expect(sqlitePath(input)).toBe(expected);
  });
});

describe("a libsql client", () => {
  let requests: { url: string; token?: string; userAgent?: string; body: any }[] = [];

  /** Answers every pipeline request with `result`, recording what was sent. */
  function libsql(result: unknown): FakePlatformOptions {
    requests = [];
    return {
      respond: (request: RecordedRequest) => {
        requests.push({
          url: request.url,
          token: request.headers.authorization,
          userAgent: request.headers["user-agent"],
          body: JSON.parse(request.body),
        });
        return jsonResponse({ results: [result, { type: "ok" }] });
      },
    };
  }

  const okRows = (cols: string[], rows: unknown[][]) => ({
    type: "ok",
    response: { type: "execute", result: { cols: cols.map((name) => ({ name })), rows } },
  });

  test("posts to the pipeline endpoint with the URL's token and decodes rows", async () => {
    const platform = libsql(
      okRows(
        ["id", "count", "verified", "missing", "hash"],
        [
          [
            { type: "text", value: "u1" },
            { type: "integer", value: "12" },
            { type: "float", value: 1.5 },
            { type: "null" },
            { type: "blob", base64: Buffer.from("hash").toString("base64") },
          ],
        ],
      ),
    );

    const { rows, dbType } = await withClient(
      "libsql://app-org.turso.io?authToken=t0ken",
      (client) =>
        Effect.map(client.query('SELECT * FROM "user" WHERE id = ?', ["u1"]), (rows) => ({
          rows,
          dbType: client.dbType,
        })),
      platform,
    );

    expect(requests[0]?.url).toBe("https://app-org.turso.io/v2/pipeline");
    expect(requests[0]?.token).toBe("Bearer t0ken");
    // Through ClerkHttpClient, so --verbose, Ctrl-C, and the User-Agent apply.
    expect(requests[0]?.userAgent).toMatch(/^Clerk-CLI\//);
    expect(requests.at(-1)?.body.requests[0].stmt.args).toEqual([{ type: "text", value: "u1" }]);
    expect(rows).toEqual([
      {
        id: "u1",
        count: 12,
        verified: 1.5,
        missing: null,
        hash: Buffer.from("hash"),
      },
    ] as never);
    expect(dbType).toBe("sqlite");
  });

  // A server that echoes the token must not get it printed.
  test("redacts the token from a server error it echoes", async () => {
    const exit = await drive(
      createDbClient("libsql://app-org.turso.io?authToken=t0ken"),
      libsql({ type: "error", error: { message: "bad auth token t0ken for app-org" } }),
    );

    const failure = reported(exit);
    expect(failure.kind).toBe("cli");
    expect(failure.message).not.toContain("t0ken");
    expect(failure.message).toContain("bad auth token *** for app-org");
  });

  test("redacts the token from a query failure after connecting", async () => {
    const exit = await drive(
      withDbClient("libsql://app-org.turso.io?authToken=t0ken", undefined, (client) =>
        // A statement the server refuses, after the connect's probe passed.
        Effect.flatMap(client.query("SELECT 1"), () =>
          Effect.fail(new DbQueryError({ cause: new Error("query rejected for token t0ken") })),
        ),
      ),
      libsql(okRows(["1"], [[{ type: "integer", value: "1" }]])),
    );

    const failure = reported(exit);
    expect(failure.kind).toBe("cli");
    expect(failure.message).toContain("query rejected for token ***");
    expect(failure.message).not.toContain("t0ken");
  });

  test("reports a server-side error", async () => {
    const exit = await drive(
      createDbClient("libsql://app-org.turso.io"),
      libsql({ type: "error", error: { message: "no such table: user" } }),
    );

    expect(reported(exit).kind).toBe("cli");
  });
});

describe("a sqlite client", () => {
  test("connects and queries", async () => {
    const rows = await withClient(dbPath, (client) =>
      client.query<{ id: string }>(`SELECT id FROM "user" ORDER BY id`),
    );
    expect(rows.map((row) => row.id)).toEqual(["u1", "u2"]);
  });

  test("binds parameters", async () => {
    const rows = await withClient(dbPath, (client) =>
      client.query<{ email: string }>(`SELECT email FROM "user" WHERE id = ?`, ["u2"]),
    );
    expect(rows[0]?.email).toBe("b@x.dev");
  });

  test("reports its dialect's placeholder and quoting", async () => {
    const client = await withClient(dbPath, (client) => Effect.succeed(client));
    expect(client.dbType).toBe("sqlite");
    expect(client.placeholder(1)).toBe("?");
    expect(client.quote("user")).toBe('"user"');
  });

  test("accepts a file: URL", async () => {
    expect(
      await withClient(`file:${dbPath}`, (client) => client.query(`SELECT 1 AS n`)),
    ).toHaveLength(1);
  });

  // bun:sqlite opens lazily, so without an explicit probe a missing file would
  // surface at the first real query, long after "connecting" finished.
  test("fails at connect time when the file is missing, not mid-export", async () => {
    const exit = await drive(createDbClient(path.join(workDir, "nope.sqlite")));
    expect(reported(exit)).toMatchObject({ kind: "cli", exitCode: EXIT_CODE.USAGE });
  });

  test("names the file in the failure", async () => {
    const exit = await drive(createDbClient(path.join(workDir, "nope.sqlite")));
    expect(reported(exit).message).toMatch(/Could not open the SQLite file/);
  });
});

describe("withDbClient", () => {
  test("returns the work's value", async () => {
    expect(await run(withDbClient(dbPath, undefined, () => Effect.succeed("done")))).toBe("done");
  });

  test("closes the client even when the work fails", async () => {
    // A leaked handle keeps the process alive after the export has written its
    // file, which reads as a hang.
    await expect(
      run(
        withDbClient(dbPath, undefined, () => Effect.fail(new MigrateError({ message: "boom" }))),
      ),
    ).rejects.toThrow(/boom/);

    // The file is still usable, so nothing is holding it open.
    expect(await run(withDbClient(dbPath, undefined, () => Effect.succeed("reopened")))).toBe(
      "reopened",
    );
  });

  test("attaches a hint to a query failure, not just a connection failure", async () => {
    await expect(
      run(withDbClient(dbPath, undefined, (client) => client.query(`SELECT * FROM missing_table`))),
    ).rejects.toThrow(/expected table was not found/);
  });

  // A schema the export cannot read is a refusal (exit 2), and the advice is
  // about the columns, not the connection.
  test("names the columns for a missing one, and exits 2", async () => {
    const db = new Database(dbPath);
    db.run(
      `CREATE TABLE IF NOT EXISTS "User" (id TEXT, name TEXT, email TEXT, email_verified TEXT)`,
    );
    db.close();

    const error = reported(
      await drive(
        withDbClient(dbPath, "authjs", (client) =>
          client.query(`SELECT no_such_column FROM "User"`),
        ),
      ),
    );

    expect(error.exitCode).toBe(EXIT_CODE.USAGE);
    expect(error.message).toContain("reads `id`, `name`, `email` and `emailVerified`");
    // Prisma's Auth.js schema: a quoted "User" table and camelCase "emailVerified".
    expect(error.message).toContain(
      'SELECT id, full_name AS name, email, "emailVerified" AS email_verified FROM "User"',
    );
    expect(error.message).not.toContain("Check the connection string");
  });

  // Supabase and Better Auth get the generic advice; only Auth.js has its own.
  test("gives the generic column advice outside Auth.js, and exits 2", async () => {
    const error = reported(
      await drive(
        withDbClient(dbPath, "supabase", (client) =>
          client.query(`SELECT no_such_column FROM sqlite_master`),
        ),
      ),
    );

    expect(error.exitCode).toBe(EXIT_CODE.USAGE);
    expect(error.message).toContain("missing a column the export reads");
    expect(error.message).not.toContain("reads `id`, `name`, `email`");
    expect(error.message).not.toContain("Check the connection string");
  });

  test("passes an explained failure through unchanged", async () => {
    const error = reported(
      await drive(
        withDbClient(dbPath, undefined, () =>
          Effect.fail(new MigrateError({ message: "already explained" })),
        ),
      ),
    );
    expect(error).toMatchObject({ message: "already explained", exitCode: EXIT_CODE.GENERAL });
  });
});

describe("describeDbError", () => {
  const withCode = (code: string, message = "") => Object.assign(new Error(message), { code });

  // Bun reports an unreachable host and a closed port identically, as
  // "Connection closed" — precisely where a bare driver error helps least.
  test.each([
    ["ERR_POSTGRES_CONNECTION_CLOSED", "Connection closed"],
    ["ERR_MYSQL_CONNECTION_CLOSED", "Connection closed"],
  ])("turns %s into host/port guidance", (code, message) => {
    expect(describeDbError(withCode(code, message))).toMatch(/Check the host and port/);
  });

  test("gives Supabase the IPv4 add-on hint, which is the usual cause there", () => {
    const hint = describeDbError(
      withCode("ERR_POSTGRES_CONNECTION_CLOSED", "Connection closed"),
      "supabase",
    );
    expect(hint).toMatch(/pooler connection string/);
    expect(hint).toMatch(/IPv4/);
  });

  test.each([
    ['password authentication failed for user "postgres"'],
    ["Access denied for user 'root'@'localhost' (using password: YES)"],
  ])("recognizes the rejected credentials in %p", (message) => {
    expect(describeDbError(new Error(message))).toMatch(/rejected those credentials/);
  });

  test.each([
    ['relation "auth.users" does not exist'],
    ["no such table: user"],
    ["permission denied for table users"],
    ["Table 'app.users' doesn't exist"],
    ["Unknown table 'users'"],
  ])("recognizes the missing table in %p", (message) => {
    expect(describeDbError(new Error(message))).toMatch(/table was not found|cannot read it/);
  });

  test("points Supabase at Auth being enabled and the postgres role", () => {
    const hint = describeDbError(new Error('relation "auth.users" does not exist'), "supabase");
    expect(hint).toMatch(/Supabase Auth is enabled/);
    expect(hint).toMatch(/postgres` role/);
  });

  test("recognizes an unopenable SQLite file", () => {
    expect(describeDbError(new Error("unable to open database file"))).toMatch(
      /Could not open the SQLite file/,
    );
  });

  test("still says something useful for an error it does not recognize", () => {
    expect(describeDbError(new Error("something odd"))).toMatch(/Check the connection string/);
  });

  test("never echoes the error's own text, which could carry a connection string", () => {
    const hint = describeDbError(new Error("failed for postgres://user:secret@host/db"));
    expect(hint).not.toContain("secret");
  });
});
