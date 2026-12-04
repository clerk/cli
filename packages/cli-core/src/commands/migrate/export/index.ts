/**
 * `clerk migrate export [platform]`: the export group. Bare `export` runs
 * the picker in `picker.ts`; each platform is a subcommand of its own.
 */

import { Effect } from "effect";
import { Command, Flag } from "effect/cli";
import { booleanFlag, optional, stringFlag, switchFlag } from "../../../lib/command.ts";
import { throwUsageError } from "../../../startup/errors.ts";
import { setTelemetryMigrateSource, setTelemetryStage } from "../../../startup/telemetry.ts";
import {
  jsonFlag,
  migrateAction,
  outputFlag,
  runsDirFlag,
  type SetupFlags,
  targetingFlags,
  yesFlag,
} from "../setup.ts";
import type { AuthJsDbExportOptions } from "./authjs.ts";
import type { DbExportOptions } from "./db-options.ts";

const json = () => jsonFlag("Print the result as JSON; never prompts");
const yes = () => yesFlag("Do not prompt: fail on a rejected credential");

/**
 * The export is one JSON document, and the import reads a file by its
 * extension: an envelope written to users.ndjson could not be imported by run
 * ID. Checked before anything is read. A platform's export records it as the
 * source; the bare picker records both once a platform is chosen.
 */
function exportSetup(platform: string, output: string | undefined): void {
  if (typeof output === "string" && !output.toLowerCase().endsWith(".json")) {
    throwUsageError(
      `--output must end in .json: the export is one JSON document, and \`clerk migrate import\` reads a file by its extension. Got ${output}.`,
    );
  }
  setTelemetryMigrateSource(platform);
  setTelemetryStage("migrate_export_read");
}

/**
 * Bare `export` runs the picker. The group's flags go before or after the
 * platform; `withSharedFlags` adds them to the picker's input at runtime.
 */
const exportBase = Command.make(
  "export",
  {},
  migrateAction("migrate export", async (input) =>
    (await import("./picker.ts")).exportPicker(input),
  ),
).pipe(Command.withSharedFlags({ runsDir: runsDirFlag(), json: json() }));

/** A platform's handler: the export setup, then `run`. */
const exportAction =
  <A extends SetupFlags & { readonly output?: string | undefined }>(
    platform: string,
    run: (input: A) => Promise<void>,
  ) =>
  (input: Omit<A, "runsDir" | "json">) =>
    Effect.flatMap(exportBase, (shared) =>
      migrateAction(`migrate export ${platform}`, async (given: A) => {
        exportSetup(platform, given.output);
        await run(given);
      })({ ...shared, ...input } as unknown as A),
    );

const clerk = Command.make(
  "clerk",
  { output: outputFlag(), yes: yes(), ...targetingFlags() },
  exportAction("clerk", async (input) => (await import("./clerk.ts")).exportClerk(input)),
).pipe(
  Command.withDescription("Export users from a Clerk instance"),
  Command.withExamples([
    {
      command: "clerk migrate export clerk",
      description: "Prompts for the instance to export from",
    },
    {
      command: "clerk migrate export clerk --secret-key sk_live_… --output prod-users.json",
      description: "Name the source instance outright, skipping the picker",
    },
  ]),
);

const auth0 = Command.make(
  "auth0",
  {
    domain: stringFlag(
      "domain",
      "Auth0 tenant domain, e.g. my-tenant.us.auth0.com, not a custom domain",
    ),
    clientId: stringFlag("client-id", "Machine-to-machine application client ID"),
    clientSecret: stringFlag("client-secret", "Machine-to-machine application client secret"),
    output: outputFlag(),
    yes: yes(),
  },
  exportAction("auth0", async (input) => (await import("./auth0.ts")).exportAuth0(input)),
).pipe(
  Command.withDescription("Export users from an Auth0 tenant"),
  Command.withExamples([
    {
      command: "clerk migrate export auth0 --domain my-tenant.us.auth0.com --client-id …",
      description: "Export with the secret entered at a masked prompt, or from AUTH0_CLIENT_SECRET",
    },
    {
      command: "clerk migrate export auth0",
      description: "Read AUTH0_DOMAIN, AUTH0_CLIENT_ID, and AUTH0_CLIENT_SECRET, or prompt",
    },
  ]),
);

const firebase = Command.make(
  "firebase",
  {
    serviceAccount: stringFlag(
      "service-account",
      "Path to the service account key file, not its JSON, which shows in `ps`",
    ),
    output: outputFlag(),
    yes: yes(),
  },
  exportAction("firebase", async (input) => (await import("./firebase.ts")).exportFirebase(input)),
).pipe(
  Command.withDescription("Export users from a Firebase project"),
  Command.withExamples([
    {
      command: "clerk migrate export firebase --service-account ./service-account.json",
      description: "Export using a downloaded service account key",
    },
  ]),
);

const workos = Command.make(
  "workos",
  {
    apiKey: stringFlag("api-key", "WorkOS secret API key, the one starting `sk_`"),
    // `--with-identities` is true, `--no-with-identities` false, neither asks.
    withIdentities: optional(
      booleanFlag("with-identities").pipe(
        Flag.withDescription(
          "Also record each user's OAuth providers — one extra request per user (--no-with-identities skips it without being asked)",
        ),
      ),
    ),
    output: outputFlag(),
    yes: yesFlag(
      "Do not prompt: fail on a rejected credential, and skip the OAuth provider fan-out unless --with-identities",
    ),
  },
  exportAction("workos", async (input) => (await import("./workos.ts")).exportWorkOs(input)),
).pipe(
  Command.withDescription("Export users from a WorkOS tenant"),
  Command.withExamples([
    {
      command: "clerk migrate export workos --api-key sk_…",
      description: "Export with an explicit API key",
    },
    { command: "clerk migrate export workos", description: "Read WORKOS_API_KEY, or prompt" },
  ]),
);

/** The platforms that read a database, which share `--db-url`. */
const DB_PLATFORMS = [
  {
    key: "supabase",
    summary: "Export users from a Supabase Postgres database",
    envVar: "SUPABASE_DB_URL",
    dbUrl: "Postgres connection string",
    example: "postgres://postgres:password@db.xxx.supabase.co:5432/postgres",
    run: async (options: DbExportOptions) =>
      (await import("./supabase.ts")).exportSupabase(options),
  },
  {
    key: "authjs",
    summary: "Export users from an Auth.js database",
    envVar: "AUTHJS_DB_URL",
    dbUrl: "Postgres, MySQL, libsql/Turso, or SQLite connection string",
    example: "mysql://user:password@127.0.0.1:3306/authjs",
    run: async (options: AuthJsDbExportOptions) =>
      (await import("./authjs.ts")).exportAuthJs(options),
  },
  {
    key: "betterauth",
    summary: "Export users from a Better Auth database",
    envVar: "BETTERAUTH_DB_URL",
    dbUrl: "Postgres, MySQL, libsql/Turso, or SQLite connection string",
    example: "./db.sqlite",
    run: async (options: DbExportOptions) =>
      (await import("./betterauth.ts")).exportBetterAuth(options),
  },
] as const;

// Each takes exactly one connection string, so they are built from a table
// rather than near-identical blocks.
const dbCommands = DB_PLATFORMS.map((platform) =>
  Command.make(
    platform.key,
    {
      dbUrl: stringFlag("db-url", platform.dbUrl),
      output: outputFlag(),
      yes: yes(),
      // Only Auth.js stores OAuth emails unverified; the others never read it.
      ...(platform.key === "authjs"
        ? {
            trustOauthEmails: switchFlag(
              "trust-oauth-emails",
              "Mark the email of a user who signs in with OAuth verified; Auth.js leaves it unverified",
            ),
          }
        : {}),
    },
    exportAction(platform.key, platform.run),
  ).pipe(
    Command.withDescription(platform.summary),
    Command.withExamples([
      {
        command: `clerk migrate export ${platform.key} --db-url "${platform.example}"`,
        description: "Export from an explicit database",
      },
      {
        command: `clerk migrate export ${platform.key}`,
        description: `Read ${platform.envVar}, or prompt`,
      },
    ]),
  ),
);

/** `export [platform]` under the `migrate` group. */
export const migrateExportCommand = exportBase.pipe(
  Command.withDescription("Export users from an auth platform, ready for `clerk migrate import`"),
  Command.withExamples([
    { command: "clerk migrate export", description: "Pick a platform interactively" },
    {
      command: "clerk migrate export clerk",
      description: "Export from a Clerk instance into a new run",
    },
    {
      command: "clerk migrate export auth0 --domain my-tenant.us.auth0.com --client-id …",
      description: "Export from an Auth0 tenant; asks for the secret, masked",
    },
  ]),
  Command.withSubcommands([clerk, auth0, firebase, workos, ...dbCommands]),
);
