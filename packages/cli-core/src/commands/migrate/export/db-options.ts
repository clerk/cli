/**
 * Resolving a `--db-url` for the database-backed exports.
 *
 * Shared by the database-backed exports: each takes one connection string,
 * from a flag, an environment variable, or a prompt.
 */

import { CliError, throwUsageError } from "../../../lib/errors.ts";
import { dim } from "../../../startup/color.ts";
import { log } from "../../../lib/log.ts";
import { password as passwordPrompt } from "../../../lib/prompts.ts";
import { withSpinner } from "../../../lib/spinner.ts";
import { isAgent, isHuman } from "../../../startup/mode.ts";
import {
  createDbClient,
  describeDbError,
  detectDbType,
  isLibsqlUrl,
  redactConnectionString,
  redactDbMessage,
  type DbClient,
  type DbPlatform,
  type DbType,
} from "../lib/db.ts";
import { isAssumeYes } from "../lib/assume-yes.ts";
import { withInputRetry } from "../lib/input-retry.ts";

export type DbExportOptions = {
  dbUrl?: string;
  output?: string;
  /** Where runs are kept; overrides `CLERK_MIGRATE_DIR`. */
  runsDir?: string;
  /** Print the result as JSON on stdout; never prompts. */
  json?: boolean;
};

export type ResolveConfig = {
  platform: DbPlatform;
  /** Environment variable checked when `--db-url` is absent. */
  envVar: string;
  prompt: string;
  /** Extra guidance shown before prompting. */
  hint?: string;
  /** The one dialect the platform's database speaks: any other is refused before connecting. */
  dialect?: DbType;
};

const DIALECTS: Record<DbType, { label: string; expected: string }> = {
  postgres: { label: "Postgres", expected: "postgres://… or postgresql://…" },
  mysql: { label: "MySQL", expected: "mysql://…" },
  sqlite: { label: "SQLite", expected: "libsql://… or a SQLite file path" },
};

/** The connection strings `config` accepts, for messages. */
function expectedUrl(config: ResolveConfig): string {
  return config.dialect
    ? DIALECTS[config.dialect].expected
    : "postgres://…, mysql://…, libsql://… or a SQLite file path";
}

/**
 * Why `config` cannot use a connection string that parses: it names a dialect
 * the platform's database doesn't speak, which would connect, then fail with
 * nothing exported. Undefined when it can.
 */
export function dialectRefusal(
  config: ResolveConfig,
  connectionString: string,
): string | undefined {
  if (!config.dialect) return undefined;
  const dialect = isLibsqlUrl(connectionString) ? "sqlite" : detectDbType(connectionString);
  if (dialect === config.dialect) return undefined;
  return `\`clerk migrate export ${config.platform}\` reads a ${DIALECTS[config.dialect].label} database: pass ${expectedUrl(config)}`;
}

/** Refuses a connection string the platform's database cannot be, before connecting. */
function assertDialect(config: ResolveConfig, connectionString: string): void {
  const refused = dialectRefusal(config, connectionString);
  if (!refused) return;
  throwUsageError(
    `${refused}. Nothing was exported.${config.hint ? `\nFind it under ${config.hint}` : ""}`,
  );
}

const URL_SCHEME = /^(postgresql|postgres|mysql|mysql2|libsql):\/\//i;

/**
 * True when the string parses as a URL with a host.
 *
 * A hostname is required: `postgres://` alone parses as a valid URL, and
 * accepting it only defers the failure into the driver.
 */
function parsesAsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    // A bare `%` in the password parses, then fails the driver's decode with a
    // cryptic "URI error"; treat it as unparsed so it gets encoded.
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return url.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * Percent-encodes the credentials when the raw string will not parse as a URL.
 *
 * Dashboards hand out `postgres://user:[YOUR-PASSWORD]@host/db` and people
 * paste their real password in verbatim. A `#`, `@`, `/`, or `^` in it makes the
 * whole string unparseable — here and later inside `Bun.SQL` — so encode it for
 * them rather than bouncing a paste they cannot even see (the prompt is
 * masked). Strings that already parse are returned untouched, so a password
 * that was correctly encoded is never double-encoded.
 */
export function normalizeConnectionString(value: string): string {
  const trimmed = value.trim();
  if (!URL_SCHEME.test(trimmed) || parsesAsUrl(trimmed)) return trimmed;

  // Greedy up to the LAST `@`: everything before it is userinfo, so an
  // unencoded `@` inside the password does not split the string early.
  const match = /^([a-z0-9+]+:\/\/)(.*)@([^@]*)$/i.exec(trimmed);
  if (!match) return trimmed;

  const [, scheme = "", userinfo = "", rest = ""] = match;
  const separator = userinfo.indexOf(":");
  const user = separator === -1 ? userinfo : userinfo.slice(0, separator);
  const secret = separator === -1 ? undefined : userinfo.slice(separator + 1);
  const credentials =
    secret === undefined
      ? encodeURIComponent(user)
      : `${encodeURIComponent(user)}:${encodeURIComponent(secret)}`;

  const encoded = `${scheme}${credentials}@${rest}`;
  return parsesAsUrl(encoded) ? encoded : trimmed;
}

/** True for something that could plausibly be a connection string. */
export function looksLikeConnectionString(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;

  if (URL_SCHEME.test(trimmed)) return parsesAsUrl(trimmed);

  return (
    trimmed.startsWith("file:") || /\.(sqlite3?|db)$/i.test(trimmed) || trimmed.startsWith("./")
  );
}

/**
 * Resolves the connection string: flag, then environment, then a prompt.
 *
 * Prompted as a password so it is not echoed — a connection string carries the
 * database password inline.
 */
export async function resolveDbUrl(
  options: DbExportOptions,
  config: ResolveConfig,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const fromFlag = options.dbUrl ? normalizeConnectionString(options.dbUrl) : undefined;
  if (fromFlag) {
    if (!looksLikeConnectionString(fromFlag)) {
      throwUsageError(
        `--db-url does not look like a connection string. Expected ${expectedUrl(config)}.\n` +
          "If the password contains @, # or /, URL-encode it.",
      );
    }
    assertDialect(config, fromFlag);
    return fromFlag;
  }

  const raw = env[config.envVar];
  const fromEnv = raw ? normalizeConnectionString(raw) : undefined;
  if (fromEnv) {
    if (looksLikeConnectionString(fromEnv)) {
      assertDialect(config, fromEnv);
      return fromEnv;
    }
    // Falling through silently would make the prompt look unexplained.
    log.warn(`${config.envVar} is not a valid connection string; ignoring it.`);
  }

  // `-y` is "do not prompt": it gets the usage error naming --db-url too.
  if (options.json || isAssumeYes() || isAgent() || !isHuman()) {
    throwUsageError(
      `\`clerk migrate export ${config.platform}\` needs a database connection and cannot prompt here.\n` +
        (fromEnv
          ? `${config.envVar} is set, but isn't a connection string. Fix it, or pass --db-url.`
          : `Pass --db-url, or set ${config.envVar}.`),
      undefined,
      undefined,
      [
        {
          command: `clerk migrate export ${config.platform} --db-url "postgres://user:password@host:5432/db"`,
          description: "Export from Postgres",
        },
      ],
    );
  }

  if (config.hint) log.info(dim(config.hint));

  return promptDbUrl(config);
}

/**
 * Asks for a connection string, masked.
 *
 * Masked because a connection string carries the database password inline. The
 * validator runs on the normalized value, so a password that needed encoding is
 * judged as the driver will see it, not as it was typed.
 */
export async function promptDbUrl(config: ResolveConfig): Promise<string> {
  const answer = await passwordPrompt({
    message: config.prompt,
    // Every retry of a refused connect comes back through here, so a pasted
    // string of the wrong dialect is caught on each one.
    validate: (value) => {
      const candidate = normalizeConnectionString(value ?? "");
      if (!looksLikeConnectionString(candidate)) return `Expected ${expectedUrl(config)}`;
      return dialectRefusal(config, candidate);
    },
  });

  return normalizeConnectionString(answer);
}

/** Describes the target for the run's opening line, credentials removed. */
export function describeTarget(connectionString: string): string {
  const label = isLibsqlUrl(connectionString) ? "libsql" : detectDbType(connectionString);
  return `${label} at ${redactConnectionString(connectionString)}`;
}

/**
 * Connects, asking for the connection string again if the server refuses it,
 * then runs `work` on the client and closes it.
 *
 * Only the connect is retried. Once it has worked, the string is right: a
 * statement timeout or a dropped connection partway through a large read is
 * not fixed by asking for it again, so it fails (exit 1) with the hint for it.
 */
export async function withDbConnection<T>(
  dbUrl: string,
  config: ResolveConfig,
  options: { json?: boolean },
  work: (client: DbClient) => Promise<T>,
): Promise<T> {
  const { value: client, input: connectionString } = await withInputRetry(
    dbUrl,
    async () => promptDbUrl(config),
    async (candidate) =>
      withSpinner("Connecting to the database...", async () =>
        createDbClient(candidate, config.platform),
      ),
    options,
  );
  try {
    return await work(client);
  } catch (error) {
    if (error instanceof CliError) throw error;
    const message = redactDbMessage(
      error instanceof Error ? error.message : String(error),
      connectionString,
    );
    throw new CliError(`${message}\n\n${describeDbError(error, config.platform)}`);
  } finally {
    await client.close().catch(() => {});
  }
}
