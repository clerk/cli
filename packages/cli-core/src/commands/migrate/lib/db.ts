/**
 * One query interface over Postgres, MySQL, and SQLite.
 *
 * Rewritten from the standalone migration-tool's `src/lib/db.ts`, which used
 * `pg`, `mysql2`, and `better-sqlite3`. None of those belong in a statically
 * compiled binary — `better-sqlite3` is a native addon outright — so this runs
 * on `Bun.sql` (Postgres and MySQL) and `bun:sqlite`, both built into the
 * runtime. That swap is the entire reason the `engines.bun` floor exists.
 *
 * **Placeholders are not unified.** `Bun.sql` passes the query through to each
 * server as written, so Postgres wants `$1` and MySQL wants `?` — verified
 * against both. Rather than rewrite SQL strings (Postgres uses `?` as a JSONB
 * operator, so a naive rewriter would corrupt real queries), callers ask the
 * client for the placeholder and the identifier quoting they need. They already
 * build per-dialect SQL for table casing, so this adds no new branching.
 */

import { Database } from "bun:sqlite";
import { SQL } from "bun";
import { Duration, Effect, Option, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import { optionalEnv } from "../../../lib/environment.ts";
import { UsageError } from "../../../lib/errors.ts";
import { ClerkHttpClient, isOkStatus } from "../../../lib/fetch.ts";

export type DbType = "postgres" | "mysql" | "sqlite";

/**
 * A driver value as the export file carries it: a `Date` as ISO 8601, and
 * one that holds no real date as absent. A MySQL zero date may come back as an
 * Invalid Date, whose `toISOString()` throws.
 */
export function exportValue(value: unknown): unknown {
  if (!(value instanceof Date)) return value;
  return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
}

/**
 * A statement the database (or the libsql server) refused or could not run.
 * Not a failure the CLI reports as is: {@link withDbClient} and the exports
 * turn it into one carrying the hint for it, with credentials removed.
 */
export class DbQueryError extends Schema.TaggedError<DbQueryError>()("DbQueryError", {
  cause: Schema.Defect(),
}) {}

export interface DbClient {
  readonly dbType: DbType;
  query<T extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Effect.Effect<T[], DbQueryError>;
  /** The bind placeholder for the 1-indexed `position`. */
  placeholder(position: number): string;
  /** Quotes an identifier for this dialect. */
  quote(identifier: string): string;
  /** Closes the connection; a failure to close is ignored. */
  readonly close: Effect.Effect<void>;
}

/** The environment a connection reads: Turso's token variables. */
export type DbEnv = Record<string, string | undefined>;

const queryError = (cause: unknown) => new DbQueryError({ cause });

/** The driver's own error, as the hints and messages read it. */
const causeOf = (error: unknown): unknown => (error instanceof DbQueryError ? error.cause : error);

/**
 * Reads the database type from a connection string.
 *
 * Anything that is not a recognized URL scheme is treated as a SQLite path,
 * matching how the standalone tool behaved and how users actually pass
 * `./db.sqlite`. `libsql://` (Turso) is SQLite too — it only differs in how
 * the rows are fetched, so callers that branch on the dialect want "sqlite".
 */
export function detectDbType(connectionString: string): DbType {
  const lower = connectionString.trim().toLowerCase();
  if (lower.startsWith("postgresql://") || lower.startsWith("postgres://")) return "postgres";
  if (lower.startsWith("mysql://") || lower.startsWith("mysql2://")) return "mysql";
  return "sqlite";
}

/** True for a remote libsql/Turso URL, which is read over HTTP rather than opened. */
export function isLibsqlUrl(connectionString: string): boolean {
  return /^libsql:\/\//i.test(connectionString.trim());
}

/**
 * Replaces any credentials in a connection string with `***`.
 *
 * Connection strings reach the CLI on the command line and end up in error
 * messages and `--verbose` output. Bun's own errors do not echo them, and
 * nothing here should either.
 */
export function redactConnectionString(connectionString: string): string {
  // Greedy up to the LAST `@`: an unencoded `@` in the password is the most
  // common connection-string mistake, and matching the first one would leave
  // the rest of the password in the message. Everything before the final `@`
  // is userinfo, so redacting all of it is always safe.
  // Non-URL forms (SQLite paths) have no `://` and are left alone.
  // Turso carries its credential as `?authToken=`, not as userinfo, and a
  // `?password=` (which Bun.SQL ignores) still must not be printed.
  return connectionString
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)(.*)@/i, "$1***@")
    .replace(/([?&](?:authToken|password)=)[^&]*/gi, "$1***");
}

/**
 * A driver's error message with every credential from `connectionString`
 * replaced by `***`.
 *
 * {@link redactConnectionString} covers the string we print; this covers what
 * the server or driver says back, which can quote the URL, the password, or a
 * libsql token. A short password can blank an unrelated word too, and a
 * mangled message is the better failure.
 */
export function redactDbMessage(
  message: string,
  connectionString: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const trimmed = connectionString.trim();
  let redacted = message.split(trimmed).join(redactConnectionString(trimmed));

  const secrets = new Set<string>();
  try {
    const url = new URL(trimmed);
    for (const value of [
      url.password,
      url.searchParams.get("authToken"),
      url.searchParams.get("password"),
    ]) {
      if (!value) continue;
      secrets.add(value);
      try {
        secrets.add(decodeURIComponent(value));
      } catch {
        // Not valid percent-encoding: the raw form is the only one there is.
      }
    }
  } catch {
    // A SQLite path is not a URL, and carries no credentials.
  }
  if (isLibsqlUrl(trimmed)) {
    for (const value of [env.TURSO_AUTH_TOKEN, env.LIBSQL_AUTH_TOKEN]) {
      if (value) secrets.add(value);
    }
  }

  // Longest first, so a secret that contains another is replaced whole.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    redacted = redacted.split(secret).join("***");
  }
  return redacted;
}

/** Strips a `file:` prefix and any URL query, leaving a filesystem path. */
export function sqlitePath(connectionString: string): string {
  const trimmed = connectionString.trim();
  const withoutScheme = trimmed.startsWith("file:") ? trimmed.slice("file:".length) : trimmed;
  return withoutScheme.split("?")[0] ?? withoutScheme;
}

const QUOTING: Record<DbType, (identifier: string) => string> = {
  // Doubling the delimiter is the escape in every dialect here, so an
  // identifier containing one cannot break out of the quotes.
  postgres: (identifier) => `"${identifier.replace(/"/g, '""')}"`,
  sqlite: (identifier) => `"${identifier.replace(/"/g, '""')}"`,
  mysql: (identifier) => `\`${identifier.replace(/`/g, "``")}\``,
};

function bunSqlClient(connectionString: string, dbType: "postgres" | "mysql"): DbClient {
  const sql = new SQL(connectionString);

  return {
    dbType,
    query: <T extends Record<string, unknown>>(query: string, params: unknown[] = []) =>
      Effect.tryPromise({
        try: async () => {
          const rows: unknown = await sql.unsafe(query, params);
          return (Array.isArray(rows) ? rows : []) as T[];
        },
        catch: queryError,
      }),
    placeholder: dbType === "postgres" ? (position) => `${position}` : () => "?",
    quote: QUOTING[dbType],
    close: Effect.promise(async () => sql.close().catch(() => undefined)),
  };
}

/**
 * One value in Hrana's wire format, the protocol libsql servers speak.
 *
 * Integers arrive as strings so 64-bit values survive JSON.
 */
type HranaValue = { type: string; value?: string | number; base64?: string };

function decodeHrana(value: HranaValue): unknown {
  switch (value.type) {
    case "null":
      return null;
    case "integer": {
      const raw = String(value.value ?? "0");
      const asNumber = Number(raw);
      // Past 2^53 a number would silently lose digits; ids can get that big.
      return Number.isSafeInteger(asNumber) ? asNumber : BigInt(raw);
    }
    case "float":
      return Number(value.value);
    case "blob":
      // bun:sqlite hands back bytes for a BLOB, so this does too.
      return Buffer.from(value.base64 ?? "", "base64");
    default:
      return value.value ?? null;
  }
}

function encodeHrana(param: unknown): HranaValue {
  if (param === null || param === undefined) return { type: "null" };
  if (typeof param === "bigint") return { type: "integer", value: param.toString() };
  if (typeof param === "boolean") return { type: "integer", value: param ? "1" : "0" };
  if (typeof param === "number") {
    return Number.isInteger(param)
      ? { type: "integer", value: String(param) }
      : { type: "float", value: param };
  }
  if (param instanceof Uint8Array) {
    return { type: "blob", base64: Buffer.from(param).toString("base64") };
  }
  return { type: "text", value: String(param) };
}

/**
 * Talks to a libsql server (Turso) over its HTTP pipeline endpoint.
 *
 * `bun:sqlite` opens local files and cannot reach a remote database, and
 * `@libsql/client` ships native optional dependencies that do not survive
 * `bun build --compile`. The protocol is one POST per statement, so it is
 * fewer lines to speak it directly than to carry the dependency.
 *
 * The token comes from `?authToken=` on the URL — the form the Turso CLI
 * prints — or from `TURSO_AUTH_TOKEN`/`LIBSQL_AUTH_TOKEN`. A self-hosted sqld
 * with auth disabled needs neither, so a missing token is not an error here.
 */
const LIBSQL_TIMEOUT_MS = 120_000;

function libsqlClient(
  connectionString: string,
  http: ClerkHttpClient["Service"],
  env: DbEnv,
): DbClient {
  const url = new URL(connectionString.trim());
  const token = url.searchParams.get("authToken") || env.TURSO_AUTH_TOKEN || env.LIBSQL_AUTH_TOKEN;
  const endpoint = `https://${url.host}/v2/pipeline`;
  const client = http.client("libsql");

  type Pipeline = {
    results?: {
      type: string;
      error?: { message?: string };
      response?: { result?: { cols?: { name?: string }[]; rows?: HranaValue[][] } };
    }[];
  };

  const send = (query: string, params: unknown[]) =>
    Effect.gen(function* () {
      const request = HttpClientRequest.post(endpoint).pipe(
        HttpClientRequest.acceptJson,
        token ? HttpClientRequest.bearerToken(token) : (self) => self,
        // `close` keeps every request stateless: no baton to carry forward.
        HttpClientRequest.bodyJsonUnsafe({
          requests: [
            { type: "execute", stmt: { sql: query, args: params.map(encodeHrana) } },
            { type: "close" },
          ],
        }),
      );
      const response = yield* client.execute(request);
      if (!isOkStatus(response)) {
        return yield* Effect.fail(new Error(`libsql request failed: ${response.status}`));
      }
      return (yield* response.json) as Pipeline;
    }).pipe(
      // Generous, since one unpaginated SELECT can be a whole users table.
      Effect.timeoutOrElse({
        duration: Duration.millis(LIBSQL_TIMEOUT_MS),
        orElse: () => Effect.fail(new Error("libsql request timed out")),
      }),
      Effect.mapError(queryError),
    );

  return {
    dbType: "sqlite",
    query: <T extends Record<string, unknown>>(query: string, params: unknown[] = []) =>
      Effect.flatMap(send(query, params), (body) => {
        const first = body.results?.[0];
        if (!first || first.type === "error") {
          return Effect.fail(
            queryError(new Error(first?.error?.message ?? "libsql returned no result")),
          );
        }
        const cols = first.response?.result?.cols ?? [];
        const rows = first.response?.result?.rows ?? [];
        return Effect.succeed(
          rows.map(
            (row) =>
              Object.fromEntries(
                row.map((value, index) => [cols[index]?.name ?? String(index), decodeHrana(value)]),
              ) as T,
          ),
        );
      }),
    placeholder: () => "?",
    quote: QUOTING.sqlite,
    close: Effect.void,
  };
}

function sqliteClient(database: Database): DbClient {
  return {
    dbType: "sqlite",
    query: <T extends Record<string, unknown>>(query: string, params: unknown[] = []) =>
      // bun:sqlite is synchronous; the Effect keeps one interface for callers.
      Effect.try({
        try: () => database.query(query).all(...(params as never[])) as T[],
        catch: queryError,
      }),
    placeholder: () => "?",
    quote: QUOTING.sqlite,
    close: Effect.sync(() => database.close()),
  };
}

/** Turso's token variables, which a libsql connection reads when its URL has none. */
const dbEnv = Effect.gen(function* () {
  const env: DbEnv = {};
  for (const name of ["TURSO_AUTH_TOKEN", "LIBSQL_AUTH_TOKEN"]) {
    const value = yield* optionalEnv(name);
    if (Option.isSome(value)) env[name] = value.value;
  }
  return env;
});

/** Opens the client for `connectionString`, without proving it works. */
const openClient = (
  connectionString: string,
  dbType: DbType,
  env: DbEnv,
): Effect.Effect<DbClient, DbQueryError, ClerkHttpClient> =>
  Effect.gen(function* () {
    if (isLibsqlUrl(connectionString)) {
      return libsqlClient(connectionString, yield* ClerkHttpClient, env);
    }
    if (dbType === "sqlite") {
      return sqliteClient(
        yield* Effect.try({
          try: () => new Database(sqlitePath(connectionString), { readonly: true }),
          catch: queryError,
        }),
      );
    }
    return yield* Effect.try({
      try: () => bunSqlClient(connectionString, dbType),
      catch: queryError,
    });
  });

/**
 * Connects to the database a connection string names.
 *
 * Fails with a usage error naming the (redacted) connection string and what
 * to check: a string the server refuses is the operator's to fix.
 *
 * @param platform - Tailors the failure hint; the same "Connection closed"
 *   means something different on Supabase than on a local SQLite file.
 */
export const createDbClient = Effect.fn("migrate.createDbClient")(function* (
  connectionString: string,
  platform?: DbPlatform,
) {
  const env = yield* dbEnv;
  const dbType = detectDbType(connectionString);
  return yield* Effect.gen(function* () {
    const client = yield* openClient(connectionString, dbType, env);
    // bun:sqlite opens lazily, so a missing file would not surface until the
    // first real query — long after the "connecting" spinner has stopped.
    yield* client.query("SELECT 1").pipe(Effect.tapError(() => client.close));
    return client;
  }).pipe(
    Effect.mapError((error) => connectionError(causeOf(error), connectionString, platform, env)),
  );
});

export type DbPlatform = "supabase" | "betterauth" | "authjs";

/**
 * Turns a driver error into something a user can act on.
 *
 * Rewritten rather than ported: the standalone tool matched on `pg`'s
 * `ENOTFOUND`/`ETIMEDOUT`, which `Bun.sql` never emits. Bun reports both an
 * unreachable host and a closed port as `ERR_*_CONNECTION_CLOSED` with the
 * message "Connection closed" — exactly the case where a bare driver error
 * helps least.
 */
export function describeDbError(error: unknown, platform?: DbPlatform): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string })?.code ?? "";

  if (code.includes("CONNECTION_CLOSED") || /connection closed|econnrefused/i.test(message)) {
    if (platform === "supabase") {
      return (
        "Could not reach the database. Check the host and port in the connection string.\n" +
        "Supabase direct connections need the IPv4 add-on — use the pooler connection string\n" +
        "(Dashboard → Connect → Session pooler), or enable IPv4 under Settings → Add-Ons."
      );
    }
    return "Could not reach the database. Check the host and port, and that the server accepts connections from here.";
  }

  // Turso resolves every `*.turso.io` name, so a typo'd database does not fail
  // to connect — it answers 404. "Check the host" would send the reader after
  // the half that is right.
  if (/\b404\b/.test(message)) {
    return (
      "No database at that libsql host. Check the database name in the URL —\n" +
      "`turso db show <name>` prints the URL to use."
    );
  }

  if (/\b401\b|unauthorized|not authorized/i.test(message)) {
    return (
      "The libsql server rejected that token.\n" +
      "Append ?authToken=… to the URL, or set TURSO_AUTH_TOKEN (`turso db tokens create <db>`)."
    );
  }

  if (/password authentication failed|access denied/i.test(message)) {
    return "The database rejected those credentials. Check the user and password in the connection string.";
  }

  // Before the table check: Postgres words a missing column "does not exist" too.
  if (/no such column|column .* does not exist|unknown column/i.test(message)) {
    const needs: Partial<Record<DbPlatform, string>> = {
      authjs:
        "The Auth.js export reads `id`, `name`, `email` and `emailVerified` (or `email_verified`). " +
        'For a schema that renames another column (Prisma `@map("full_name")` on `name`, for one), ' +
        "export the users with your own query that aliases it back, " +
        '`SELECT id, full_name AS name, email, "emailVerified" AS email_verified FROM "User"` on Postgres ' +
        "(MySQL quotes with backticks), and import that file with the authjs source.",
    };
    return (
      needs[platform as DbPlatform] ??
      "The user table is missing a column the export reads. Check the schema matches the platform's default."
    );
  }

  // MySQL says "doesn't exist" and "Unknown table" where Postgres says "does not exist".
  if (
    /does not exist|doesn't exist|unknown table|unknown database|no such table|permission denied/i.test(
      message,
    )
  ) {
    if (platform === "supabase") {
      return (
        "The auth.users table was not readable. It is created automatically when Supabase Auth is enabled.\n" +
        "Check Authentication is enabled, and connect as the `postgres` role rather than an application role."
      );
    }
    return "The expected table was not found, or the user cannot read it. Check the database name and the user's SELECT permission.";
  }

  if (/unable to open database|sqlitecantopen|no such file/i.test(message)) {
    return "Could not open the SQLite file. Check the path, and that the file exists and is readable.";
  }

  return "Check the connection string, that the server is running, and that it is reachable from here.";
}

function connectionError(
  error: unknown,
  connectionString: string,
  platform: DbPlatform | undefined,
  env: DbEnv,
): UsageError {
  const message = redactDbMessage(
    error instanceof Error ? error.message : String(error),
    connectionString,
    env,
  );
  return new UsageError({
    message: `Could not connect to ${redactConnectionString(connectionString)}: ${message}\n\n${describeDbError(error, platform)}`,
  });
}

/**
 * A statement's failure, with the hint for it and every credential from
 * `connectionString` removed.
 */
export function queryFailureMessage(
  error: unknown,
  connectionString: string,
  platform: DbPlatform | undefined,
  env: DbEnv = {},
): string {
  const cause = causeOf(error);
  const message = redactDbMessage(
    cause instanceof Error ? cause.message : String(cause),
    connectionString,
    env,
  );
  return `${message}\n\n${describeDbError(cause, platform)}`;
}

/**
 * Runs `work` against a fresh client and always closes it.
 *
 * A leaked connection keeps the process alive after the export has written its
 * file, which looks like a hang. A query failure carries the same actionable
 * hints as a connection one, as a usage error: a missing table is the most
 * common thing that goes wrong here.
 */
export const withDbClient = <A, E, R>(
  connectionString: string,
  platform: DbPlatform | undefined,
  work: (client: DbClient) => Effect.Effect<A, E | DbQueryError, R>,
): Effect.Effect<A, Exclude<E, DbQueryError> | UsageError, R | ClerkHttpClient> =>
  Effect.acquireUseRelease(
    createDbClient(connectionString, platform),
    (client) =>
      work(client).pipe(
        Effect.catchIf(
          (error): error is DbQueryError => error instanceof DbQueryError,
          (error) =>
            Effect.flatMap(dbEnv, (env) =>
              Effect.fail(
                new UsageError({
                  message: queryFailureMessage(error, connectionString, platform, env),
                }),
              ),
            ),
        ),
      ) as Effect.Effect<A, Exclude<E, DbQueryError> | UsageError, R>,
    (client) => client.close,
  );
