/**
 * `clerk migrate export [platform]` — the registrant for the export group.
 *
 * Kept free of Effect, like every registrant: each platform's handler loads
 * through a dynamic import in its action. The bare `export` picker lives in
 * `picker.ts`.
 */

import type { Command } from "@commander-js/extra-typings";
import { attributeName, command, option } from "../../../startup/command-spec.ts";
import { throwUsageError } from "../../../startup/errors.ts";
import { setTelemetryMigrateSource, setTelemetryStage } from "../../../startup/telemetry.ts";
import { RUNS_DIR_DESCRIPTION, RUNS_DIR_FLAG } from "../lib/runs-dir.ts";
import type { Auth0ExportOptions } from "./auth0.ts";
import type { ClerkExportOptions } from "./clerk.ts";
import type { DbExportOptions } from "./db-options.ts";
import type { FirebaseExportOptions } from "./firebase.ts";
import type { WorkOsExportOptions } from "./workos.ts";

// Loaded on demand so other commands don't pay Effect's startup cost.
const handlers = {
  picker: async (options: Record<string, unknown>) =>
    (await import("./picker.ts")).exportPicker(options),
  clerk: async (options: ClerkExportOptions) => (await import("./clerk.ts")).exportClerk(options),
  auth0: async (options: Auth0ExportOptions) => (await import("./auth0.ts")).exportAuth0(options),
  supabase: async (options: DbExportOptions) =>
    (await import("./supabase.ts")).exportSupabase(options),
  authjs: async (options: DbExportOptions) => (await import("./authjs.ts")).exportAuthJs(options),
  betterauth: async (options: DbExportOptions) =>
    (await import("./betterauth.ts")).exportBetterAuth(options),
  firebase: async (options: FirebaseExportOptions) =>
    (await import("./firebase.ts")).exportFirebase(options),
  workos: async (options: WorkOsExportOptions) =>
    (await import("./workos.ts")).exportWorkOs(options),
};

/** The platforms that read a database, which share `--db-url`. */
const DB_PLATFORMS = [
  {
    key: "supabase",
    summary: "Export users from a Supabase Postgres database",
    envVar: "SUPABASE_DB_URL",
    dbUrl: "Postgres connection string",
    example: "postgres://postgres:password@db.xxx.supabase.co:5432/postgres",
  },
  {
    key: "authjs",
    summary: "Export users from an Auth.js database",
    envVar: "AUTHJS_DB_URL",
    dbUrl: "Postgres, MySQL, libsql/Turso, or SQLite connection string",
    example: "mysql://user:password@127.0.0.1:3306/authjs",
    flags: [
      [
        "--trust-oauth-emails",
        "Mark the email of a user who signs in with OAuth verified; Auth.js leaves it unverified",
      ],
    ],
  },
  {
    key: "betterauth",
    summary: "Export users from a Better Auth database",
    envVar: "BETTERAUTH_DB_URL",
    dbUrl: "Postgres, MySQL, libsql/Turso, or SQLite connection string",
    example: "./db.sqlite",
  },
] as const;

/** `export [platform]` under the `migrate` group. */
export const migrateExportCommand = command("export", {
  description: "Export users from an auth platform, ready for `clerk migrate import`",
  examples: [
    { command: "clerk migrate export", description: "Pick a platform interactively" },
    {
      command: "clerk migrate export clerk",
      description: "Export from a Clerk instance into a new run",
    },
    {
      command: "clerk migrate export auth0 --domain my-tenant.us.auth0.com --client-id …",
      description: "Export from an Auth0 tenant; asks for the secret, masked",
    },
  ],
  options: {
    runsDir: option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION),
    json: option("--json", "Print the result as JSON; never prompts"),
  },
  // The export is one JSON document, and the import reads a file by its
  // extension: an envelope written to users.ndjson could not be imported by
  // run ID. Checked before anything is read.
  before: ({ options, path }) => {
    const { output } = options;
    if (typeof output === "string" && !output.toLowerCase().endsWith(".json")) {
      throwUsageError(
        `--output must end in .json: the export is one JSON document, and \`clerk migrate import\` reads a file by its extension. Got ${output}.`,
      );
    }
    // The bare picker records both once a platform is chosen.
    if (path !== "migrate export") {
      // Always a built-in platform's key: each is a subcommand of its own.
      setTelemetryMigrateSource(path.split(" ").at(-1)!);
      setTelemetryStage("migrate_export_read");
    }
  },
  action: async (_args, _options, context) => handlers.picker({ ...context.options }),
  subcommands: [
    command("clerk", {
      description: "Export users from a Clerk instance",
      options: {
        output: option("-o, --output <path>", "Write the export here instead of the run folder"),
        yes: option("-y, --yes", "Do not prompt: fail on a rejected credential"),
        runsDir: option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION),
        json: option("--json", "Print the result as JSON; never prompts"),
        secretKey: option("--secret-key <key>", "Backend API secret key to use"),
        app: option("--app <id>", "Application ID to target (works from any directory)"),
        instance: option(
          "--instance <id>",
          "Instance to target (dev, prod, or a full instance ID)",
        ),
      },
      examples: [
        {
          command: "clerk migrate export clerk",
          description: "Prompts for the instance to export from",
        },
        {
          command: "clerk migrate export clerk --secret-key sk_live_… --output prod-users.json",
          description: "Name the source instance outright, skipping the picker",
        },
      ],
      action: async (_args, _options, context) =>
        handlers.clerk(context.options as Parameters<typeof handlers.clerk>[0]),
    }),
    command("auth0", {
      description: "Export users from an Auth0 tenant",
      options: {
        domain: option(
          "--domain <domain>",
          "Auth0 tenant domain, e.g. my-tenant.us.auth0.com, not a custom domain",
        ),
        clientId: option("--client-id <id>", "Machine-to-machine application client ID"),
        clientSecret: option(
          "--client-secret <secret>",
          "Machine-to-machine application client secret",
        ),
        output: option("-o, --output <path>", "Write the export here instead of the run folder"),
        yes: option("-y, --yes", "Do not prompt: fail on a rejected credential"),
        runsDir: option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION),
        json: option("--json", "Print the result as JSON; never prompts"),
      },
      examples: [
        {
          command: "clerk migrate export auth0 --domain my-tenant.us.auth0.com --client-id …",
          description:
            "Export with the secret entered at a masked prompt, or from AUTH0_CLIENT_SECRET",
        },
        {
          command: "clerk migrate export auth0",
          description: "Read AUTH0_DOMAIN, AUTH0_CLIENT_ID, and AUTH0_CLIENT_SECRET, or prompt",
        },
      ],
      action: async (_args, _options, context) =>
        handlers.auth0(context.options as Parameters<typeof handlers.auth0>[0]),
    }),
    command("firebase", {
      description: "Export users from a Firebase project",
      options: {
        serviceAccount: option(
          "--service-account <key>",
          "Path to the service account key file, not its JSON, which shows in `ps`",
        ),
        output: option("-o, --output <path>", "Write the export here instead of the run folder"),
        yes: option("-y, --yes", "Do not prompt: fail on a rejected credential"),
        runsDir: option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION),
        json: option("--json", "Print the result as JSON; never prompts"),
      },
      examples: [
        {
          command: "clerk migrate export firebase --service-account ./service-account.json",
          description: "Export using a downloaded service account key",
        },
      ],
      action: async (_args, _options, context) =>
        handlers.firebase(context.options as Parameters<typeof handlers.firebase>[0]),
    }),
    command("workos", {
      description: "Export users from a WorkOS tenant",
      options: {
        apiKey: option("--api-key <key>", "WorkOS secret API key, the one starting `sk_`"),
        withIdentities: option(
          "--with-identities",
          "Also record each user's OAuth providers — one extra request per user",
        ),
        noWithIdentities: option(
          "--no-with-identities",
          "Skip the OAuth provider fan-out without being asked",
        ),
        output: option("-o, --output <path>", "Write the export here instead of the run folder"),
        yes: option(
          "-y, --yes",
          "Do not prompt: fail on a rejected credential, and skip the OAuth provider fan-out unless --with-identities",
        ),
        runsDir: option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION),
        json: option("--json", "Print the result as JSON; never prompts"),
      },
      examples: [
        {
          command: "clerk migrate export workos --api-key sk_…",
          description: "Export with an explicit API key",
        },
        {
          command: "clerk migrate export workos",
          description: "Read WORKOS_API_KEY, or prompt",
        },
      ],
      action: async (_args, _options, context) =>
        handlers.workos(context.options as Parameters<typeof handlers.workos>[0]),
    }),
    // Each takes exactly one connection string, so they are built from a
    // table rather than near-identical blocks.
    ...DB_PLATFORMS.map((platform) =>
      command(platform.key, {
        description: platform.summary,
        options: {
          dbUrl: option("--db-url <url>", platform.dbUrl),
          output: option("-o, --output <path>", "Write the export here instead of the run folder"),
          yes: option("-y, --yes", "Do not prompt: fail on a rejected credential"),
          runsDir: option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION),
          json: option("--json", "Print the result as JSON; never prompts"),
          ...("flags" in platform
            ? Object.fromEntries(
                platform.flags.map(([flag, description]) => [
                  attributeName(option(flag, description)),
                  option(flag, description),
                ]),
              )
            : {}),
        },
        examples: [
          {
            command: `clerk migrate export ${platform.key} --db-url "${platform.example}"`,
            description: "Export from an explicit database",
          },
          {
            command: `clerk migrate export ${platform.key}`,
            description: `Read ${platform.envVar}, or prompt`,
          },
        ],
        action: async (_args, _options, context) =>
          handlers[platform.key](context.options as DbExportOptions),
      }),
    ),
  ],
});

/** Registers `export [platform]` under the `migrate` group. */
export function registerMigrateExport(migrateCommand: Command<[], Record<string, unknown>>): void {
  const exportCommand = migrateCommand
    .command("export")
    .description("Export users from an auth platform, ready for `clerk migrate import`")
    .setExamples([
      { command: "clerk migrate export", description: "Pick a platform interactively" },
      {
        command: "clerk migrate export clerk",
        description: "Export from a Clerk instance into a new run",
      },
      {
        command: "clerk migrate export auth0 --domain my-tenant.us.auth0.com --client-id …",
        description: "Export from an Auth0 tenant; asks for the secret, masked",
      },
    ])
    .option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION)
    .option("--json", "Print the result as JSON; never prompts")
    .action(async (_opts, cmd) =>
      handlers.picker(cmd.optsWithGlobals() as Record<string, unknown>),
    );

  // The export is one JSON document, and the import reads a file by its
  // extension: an envelope written to users.ndjson could not be imported by
  // run ID. Checked before anything is read.
  exportCommand.hook("preAction", (_thisCommand, actionCommand) => {
    const { output } = actionCommand.opts() as { output?: unknown };
    if (typeof output === "string" && !output.toLowerCase().endsWith(".json")) {
      throwUsageError(
        `--output must end in .json: the export is one JSON document, and \`clerk migrate import\` reads a file by its extension. Got ${output}.`,
      );
    }
    // The bare picker records both once a platform is chosen.
    if (actionCommand !== exportCommand) {
      // Always a built-in platform's key: each is a subcommand of its own.
      setTelemetryMigrateSource(actionCommand.name());
      setTelemetryStage("migrate_export_read");
    }
  });

  exportCommand
    .command("clerk")
    .description("Export users from a Clerk instance")
    .option("-o, --output <path>", "Write the export here instead of the run folder")
    .option("-y, --yes", "Do not prompt: fail on a rejected credential")
    .option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION)
    .option("--json", "Print the result as JSON; never prompts")
    .option("--secret-key <key>", "Backend API secret key to use")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .setExamples([
      {
        command: "clerk migrate export clerk",
        description: "Prompts for the instance to export from",
      },
      {
        command: "clerk migrate export clerk --secret-key sk_live_… --output prod-users.json",
        description: "Name the source instance outright, skipping the picker",
      },
    ])
    .action(async (_opts, cmd) =>
      handlers.clerk(cmd.optsWithGlobals() as Parameters<typeof handlers.clerk>[0]),
    );

  exportCommand
    .command("auth0")
    .description("Export users from an Auth0 tenant")
    .option(
      "--domain <domain>",
      "Auth0 tenant domain, e.g. my-tenant.us.auth0.com, not a custom domain",
    )
    .option("--client-id <id>", "Machine-to-machine application client ID")
    .option("--client-secret <secret>", "Machine-to-machine application client secret")
    .option("-o, --output <path>", "Write the export here instead of the run folder")
    .option("-y, --yes", "Do not prompt: fail on a rejected credential")
    .option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION)
    .option("--json", "Print the result as JSON; never prompts")
    .setExamples([
      {
        command: "clerk migrate export auth0 --domain my-tenant.us.auth0.com --client-id …",
        description:
          "Export with the secret entered at a masked prompt, or from AUTH0_CLIENT_SECRET",
      },
      {
        command: "clerk migrate export auth0",
        description: "Read AUTH0_DOMAIN, AUTH0_CLIENT_ID, and AUTH0_CLIENT_SECRET, or prompt",
      },
    ])
    .action(async (_opts, cmd) =>
      handlers.auth0(cmd.optsWithGlobals() as Parameters<typeof handlers.auth0>[0]),
    );

  exportCommand
    .command("firebase")
    .description("Export users from a Firebase project")
    .option(
      "--service-account <key>",
      "Path to the service account key file, not its JSON, which shows in `ps`",
    )
    .option("-o, --output <path>", "Write the export here instead of the run folder")
    .option("-y, --yes", "Do not prompt: fail on a rejected credential")
    .option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION)
    .option("--json", "Print the result as JSON; never prompts")
    .setExamples([
      {
        command: "clerk migrate export firebase --service-account ./service-account.json",
        description: "Export using a downloaded service account key",
      },
    ])
    .action(async (_opts, cmd) =>
      handlers.firebase(cmd.optsWithGlobals() as Parameters<typeof handlers.firebase>[0]),
    );

  exportCommand
    .command("workos")
    .description("Export users from a WorkOS tenant")
    .option("--api-key <key>", "WorkOS secret API key, the one starting `sk_`")
    .option(
      "--with-identities",
      "Also record each user's OAuth providers — one extra request per user",
    )
    .option("--no-with-identities", "Skip the OAuth provider fan-out without being asked")
    .option("-o, --output <path>", "Write the export here instead of the run folder")
    .option(
      "-y, --yes",
      "Do not prompt: fail on a rejected credential, and skip the OAuth provider fan-out unless --with-identities",
    )
    .option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION)
    .option("--json", "Print the result as JSON; never prompts")
    .setExamples([
      {
        command: "clerk migrate export workos --api-key sk_…",
        description: "Export with an explicit API key",
      },
      {
        command: "clerk migrate export workos",
        description: "Read WORKOS_API_KEY, or prompt",
      },
    ])
    .action(async (_opts, cmd) =>
      handlers.workos(cmd.optsWithGlobals() as Parameters<typeof handlers.workos>[0]),
    );

  // Each takes exactly one connection string, so they are registered from a
  // table rather than near-identical blocks.
  for (const platform of DB_PLATFORMS) {
    const command = exportCommand
      .command(platform.key)
      .description(platform.summary)
      .option("--db-url <url>", platform.dbUrl)
      .option("-o, --output <path>", "Write the export here instead of the run folder")
      .option("-y, --yes", "Do not prompt: fail on a rejected credential")
      .option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION)
      .option("--json", "Print the result as JSON; never prompts");
    for (const [flag, description] of "flags" in platform ? platform.flags : []) {
      command.option(flag, description);
    }
    command
      .setExamples([
        {
          command: `clerk migrate export ${platform.key} --db-url "${platform.example}"`,
          description: "Export from an explicit database",
        },
        {
          command: `clerk migrate export ${platform.key}`,
          description: `Read ${platform.envVar}, or prompt`,
        },
      ])
      .action(async (_opts, cmd) =>
        handlers[platform.key](cmd.optsWithGlobals() as DbExportOptions),
      );
  }
}
