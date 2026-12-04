/**
 * `clerk migrate export betterauth` — read users out of a Better Auth database.
 *
 * Ported from the standalone migration-tool's `src/export/betterauth.ts`, on
 * the `Bun.sql`/`bun:sqlite` client.
 *
 * Better Auth's schema depends on which plugins are enabled, so the columns
 * are **detected from the schema** rather than asked for: the username plugin
 * adds `username`, admin adds `banned`, phone-number adds `phoneNumber`,
 * anonymous adds `isAnonymous`, and
 * so on. Selecting a column that is not there fails the whole query, and
 * asking the user which plugins they run is a question their database can
 * already answer.
 *
 * Passwords live on the `account` row for the credential provider, not on the
 * user, which is why the export joins.
 */

import { Effect } from "effect";
import { Log } from "../../../lib/log.ts";
import { Output } from "../../../lib/ui.ts";
import type { UserLine } from "../lib/run-store.ts";
import { printTarget } from "../lib/target.ts";
import { exportValue, withDbClient, type DbClient, type DbQueryError } from "../lib/db.ts";
import { finishExport, runExport, startExportRun } from "./shared.ts";
import {
  promptDbUrl,
  resolveDbUrl,
  type DbExportOptions,
  type ResolveConfig,
} from "./db-options.ts";
import { withInputRetry } from "../lib/input-retry.ts";

/** Columns a Better Auth plugin adds to the user table. */
export const PLUGIN_COLUMNS = [
  "username",
  "displayUsername",
  "phoneNumber",
  "phoneNumberVerified",
  "role",
  "banned",
  "banReason",
  "banExpires",
  "twoFactorEnabled",
  "isAnonymous",
] as const;

export type PluginColumn = (typeof PLUGIN_COLUMNS)[number];

/** Columns every Better Auth install has. */
const CORE_COLUMNS = ["id", "email", "emailVerified", "name", "createdAt", "updatedAt"] as const;

/** How one Better Auth database names its tables and columns. */
export type BetterAuthSchema = {
  userTable: string;
  accountTable: string;
  /**
   * The column for a field. Better Auth's Drizzle generator writes snake_case
   * (`email_verified`) unless the project sets `camelCase: true`; its Kysely
   * and Prisma setups keep camelCase.
   */
  column: (field: string) => string;
  /**
   * The same for the account table. Better Auth maps each model's fields on
   * its own, so its casing is read from that table rather than assumed.
   */
  accountColumn: (field: string) => string;
  /** The plugin columns this database has. */
  plugins: Set<PluginColumn>;
};

/** `emailVerified` → `email_verified`, as Better Auth's Drizzle generator does it. */
function toSnakeCase(field: string): string {
  return field
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

/**
 * Every column of a table, or an empty set when there is no such table.
 *
 * SQLite has no `information_schema`, so it goes through `PRAGMA` — and the
 * PRAGMA takes the table name inline rather than as a bind parameter.
 */
const tableColumns = Effect.fn("migrate.betterauth.tableColumns")(function* (
  client: DbClient,
  table: string,
) {
  if (client.dbType === "sqlite") {
    const rows = yield* client.query<{ name: string }>(`PRAGMA table_info(${client.quote(table)})`);
    return new Set(rows.map((row) => row.name));
  }
  if (client.dbType === "postgres") {
    // `to_regclass` resolves the name through the whole search_path, as the
    // export's unqualified SELECT will. `current_schema()` is only the first
    // schema there that exists, which misses tables in `public` whenever a
    // schema named after the role comes first.
    const rows = yield* client.query<{ column_name: string }>(
      `SELECT attname AS column_name FROM pg_attribute
       WHERE attrelid = to_regclass(quote_ident(${client.placeholder(1)}::text))
         AND attnum > 0 AND NOT attisdropped`,
      [table],
    );
    return new Set(rows.map((row) => row.column_name));
  }
  const rows = yield* client.query<{ column_name?: string; COLUMN_NAME?: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_name = ${client.placeholder(1)} AND table_schema = DATABASE()`,
    [table],
  );
  // MySQL 8 answers with an upper-case column label.
  return new Set(rows.map((row) => row.column_name ?? row.COLUMN_NAME ?? ""));
});

/** Table names to try, in order: Better Auth's default, then `usePlural: true`. */
const TABLE_CANDIDATES = [
  ["user", "account"],
  ["users", "accounts"],
] as const;

/**
 * A field's column: as named when the table has it, else its snake_case form
 * when the table has that, else the table's general guess. Better Auth maps
 * each field on its own, so one table can mix the two; a column that is truly
 * missing still fails the query, which names it.
 */
function resolveColumn(columns: Set<string>, snake: boolean): (field: string) => string {
  return (field) => {
    if (columns.has(field)) return field;
    const snaked = toSnakeCase(field);
    return columns.has(snaked) || snake ? snaked : field;
  };
}

/**
 * Asks the database how it names Better Auth's tables and columns, and which
 * plugin columns it has. Selecting a column that is not there fails the whole
 * query, so nothing is assumed.
 */
export const detectSchema = Effect.fn("migrate.betterauth.detectSchema")(function* (
  client: DbClient,
): Effect.fn.Return<BetterAuthSchema, DbQueryError> {
  for (const [userTable, accountTable] of TABLE_CANDIDATES) {
    const columns = yield* tableColumns(client, userTable);
    // A table without Better Auth's verified column is some other `user`
    // table, so the plural one is tried next.
    if (!columns.has("emailVerified") && !columns.has("email_verified")) continue;
    const snake = !columns.has("emailVerified");
    const column = resolveColumn(columns, snake);
    const plugins = new Set(PLUGIN_COLUMNS.filter((field) => columns.has(column(field))));
    // No account table: keep the user table's casing, and let the query's
    // "no such table" error say what is missing.
    const accountColumns = yield* tableColumns(client, accountTable);
    const accountSnake =
      accountColumns.size === 0
        ? snake
        : !accountColumns.has("userId") && accountColumns.has("user_id");
    const accountColumn = resolveColumn(accountColumns, accountSnake);
    return { userTable, accountTable, column, accountColumn, plugins };
  }
  // No table found: the query names the default, and its "no such table"
  // error carries the hint.
  return {
    userTable: "user",
    accountTable: "account",
    column: (field) => field,
    accountColumn: (field) => field,
    plugins: new Set(),
  };
});

/**
 * Builds the SELECT, including only the plugin columns that exist. Each column
 * comes back under its camelCase name, however the database spells it.
 *
 * @param schema - From {@link detectSchema}.
 */
export function buildBetterAuthQuery(client: DbClient, schema: BetterAuthSchema): string {
  const q = (identifier: string) => client.quote(identifier);
  const { column, accountColumn } = schema;
  const select = (field: string) =>
    column(field) === field ? `u.${q(field)}` : `u.${q(column(field))} AS ${q(field)}`;
  const selected = [
    ...CORE_COLUMNS.map(select),
    ...PLUGIN_COLUMNS.filter((field) => schema.plugins.has(field)).map(select),
  ];

  // LEFT JOIN, not INNER: a user who only ever signed in with OAuth has no
  // credential account, and dropping them would silently shrink the export.
  return (
    `SELECT ${selected.join(", ")}, a.${q("password")} AS ${q("password_hash")} ` +
    `FROM ${q(schema.userTable)} u ` +
    `LEFT JOIN ${q(schema.accountTable)} a ON a.${q(accountColumn("userId"))} = u.${q("id")} ` +
    `AND a.${q(accountColumn("providerId"))} = 'credential' ` +
    `ORDER BY u.${q("id")} ASC`
  );
}

type BetterAuthRow = Record<string, unknown> & { id?: unknown };

/** Renames the schema's camelCase onto what the betterauth transformer reads. */
const FIELD_ALIASES: Record<string, string> = {
  id: "user_id",
  emailVerified: "email_verified",
  phoneNumber: "phone_number",
  phoneNumberVerified: "phone_number_verified",
  displayUsername: "display_username",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

export function buildBetterAuthExport(
  rows: BetterAuthRow[],
  record: (line: UserLine) => void = () => {},
) {
  const users: Record<string, unknown>[] = [];
  const counts = { email: 0, emailVerified: 0, password: 0, name: 0, username: 0, phone: 0 };

  // The join returns a row per credential account, and nothing in Better
  // Auth's schema stops a user having two. Rows that agree are one user. Rows
  // with different hashes cannot be settled here, so that user is exported
  // without a password rather than given whichever hash came first: dropped,
  // as the import drops a hash it cannot use, not left behind.
  const byId = new Map<string, { row: BetterAuthRow; accounts: number; hashes: Set<unknown> }>();
  for (const row of rows) {
    const userId = String(row.id ?? "");
    const entry = byId.get(userId) ?? { row, accounts: 0, hashes: new Set() };
    entry.accounts++;
    if (row.password_hash !== null && row.password_hash !== undefined) {
      entry.hashes.add(row.password_hash);
      entry.row = row;
    }
    byId.set(userId, entry);
  }

  let conflicts = 0;
  for (const [userId, { row, accounts, hashes }] of byId) {
    const conflicting = hashes.size > 1;
    if (conflicting) conflicts++;

    const user: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(row)) {
      if (value === null || value === undefined) continue;
      if (conflicting && key === "password_hash") continue;
      const exported = exportValue(value);
      if (exported !== undefined) user[FIELD_ALIASES[key] ?? key] = exported;
    }
    // The source maps this to `passwordDropped`, which the checks count.
    if (conflicting) user.password_dropped = true;

    if (row.email) counts.email++;
    // From the exported value: a date that holds none is left out of it.
    if (user.email_verified) counts.emailVerified++;
    if (row.password_hash && !conflicting) counts.password++;
    if (row.name) counts.name++;
    if (row.username) counts.username++;
    if (row.phoneNumber) counts.phone++;

    users.push(user);
    record({
      sourceId: userId,
      status: "exported",
      ...(conflicting
        ? {
            reason: `${accounts} credential accounts with different password hashes; exported without a password`,
          }
        : {}),
    });
  }

  return {
    users,
    /** Users exported without a password, for {@link conflictWarning}. */
    conflicts,
    coverage: [
      { label: "have an email address", count: counts.email },
      { label: "have a verified email", count: counts.emailVerified },
      { label: "have a password hash", count: counts.password },
      { label: "have a name", count: counts.name },
      { label: "have a username", count: counts.username },
      { label: "have a phone number", count: counts.phone },
    ],
  };
}

/** What the export says about users whose credential accounts disagree on the hash. */
export function conflictWarning(conflicts: number): string {
  return (
    `Exported ${conflicts} user${conflicts === 1 ? "" : "s"} without a password: more than one credential ` +
    "account with different password hashes. They reset it, or sign in another way; keep one account each in Better Auth and export again to bring the password."
  );
}

const BETTERAUTH_DB = {
  platform: "betterauth",
  envVar: "BETTERAUTH_DB_URL",
  prompt: "Better Auth database connection string",
  hint: "Postgres, MySQL, libsql://… or a SQLite file — whichever your Better Auth install uses.",
} as const satisfies ResolveConfig;

export const exportBetterAuthProgram = Effect.fn("migrate.export.betterauth")(function* (
  options: DbExportOptions,
) {
  const log = yield* Log;
  const output = yield* Output;
  const dbUrl = yield* resolveDbUrl(options, BETTERAUTH_DB);

  return yield* output.withGutter(
    "Exporting users from Better Auth",
    Effect.gen(function* () {
      if (!options.json) yield* printTarget({ platform: "betterauth" });
      const {
        value: { rows, plugins },
      } = yield* withInputRetry(
        dbUrl,
        promptDbUrl(BETTERAUTH_DB),
        (connectionString) =>
          output.withSpinner(
            "Reading the user table...",
            withDbClient(connectionString, "betterauth", (client) =>
              Effect.gen(function* () {
                const schema = yield* detectSchema(client);
                const rows = yield* client.query<BetterAuthRow>(
                  buildBetterAuthQuery(client, schema),
                );
                return { rows, plugins: schema.plugins };
              }),
            ),
          ),
        options,
      );

      yield* log.info(
        plugins.size > 0
          ? `Detected plugin columns: ${[...plugins].join(", ")}.`
          : "No plugin columns detected; exporting the core user fields.",
      );

      const run = yield* startExportRun(options, { platform: "betterauth" });
      const lines: UserLine[] = [];
      const { users, coverage, conflicts } = buildBetterAuthExport(rows, (line) =>
        lines.push(line),
      );
      for (const line of lines) yield* run.append(line);
      if (conflicts > 0) yield* log.warn(conflictWarning(conflicts));
      return yield* finishExport({ run, options, users, coverage });
    }),
  );
});

export async function exportBetterAuth(options: DbExportOptions): Promise<void> {
  await runExport(exportBetterAuthProgram(options));
}
