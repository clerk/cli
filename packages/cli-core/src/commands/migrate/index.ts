import type { Program } from "../../cli-program.ts";
import { argument, command, option, parsedOption } from "../../startup/command-spec.ts";
import { markMigrateRequests } from "../../startup/fetch.ts";
import { setMode } from "../../startup/mode.ts";
import { parseIntegerOption } from "../../startup/option-parsers.ts";
import { setTelemetryTarget } from "../../startup/telemetry.ts";
import { setAssumeYes } from "./lib/assume-yes.ts";
import { migrateExportCommand, registerMigrateExport } from "./export/index.ts";
import { RUNS_DIR_DESCRIPTION, RUNS_DIR_FLAG } from "./lib/runs-dir.ts";
import { CUSTOM_SOURCES_URL } from "./sources/registry.ts";
import type { MigrateRunOptions } from "./run.ts";
import type { RunsOptions } from "./runs.ts";
import type { SourcesOptions } from "./sources/list.ts";
import type { UndoOptions } from "./undo.ts";

// No `defaultSubcommand`: `import` and `export` are the two directions this
// group moves users in, and neither is implied by the bare group name, so bare
// `clerk migrate` prints help. The flags stay on each subcommand rather than
// on `migrate`: a group's help is a list of subcommands and examples, not a
// merge of everything underneath it.
export const migrateCommand = command("migrate", {
  description: "Migrate users into Clerk from another auth platform or another Clerk instance",
  examples: [
    {
      command: "clerk migrate export supabase",
      description: "Export users from Supabase into a new run",
    },
    {
      command: "clerk migrate import 20260929-141502-a1b2 --dry-run",
      description: "Check an export against the instance, and write nothing",
    },
    {
      command: "clerk migrate import 20260929-141502-a1b2 --yes",
      description: "Import it. Run it again to continue after a failure",
    },
    { command: "clerk migrate runs", description: "List every migration run" },
    {
      command: "clerk migrate undo 20260929-141502-a1b2",
      description: "Delete the users an import created",
    },
    { command: "clerk migrate sources", description: "What each source brings across" },
  ],
  // `-y` is read several layers down (by the credential-retry loop and the
  // import), so it is resolved once here rather than threaded through every
  // call; a subcommand that declares no `-y` resolves to false.
  //
  // `--json` means nobody is reading a prompt, so it runs the command in agent
  // mode: every prompt in this tree already stands down for an agent, with the
  // usage error naming what to pass instead. An explicit `--mode` still wins.
  before: ({ options: opts }) => {
    // So the Backend API logs can tell a migration's creates from `clerk users create`.
    markMigrateRequests();
    setAssumeYes(Boolean(opts.yes));
    if (opts.json && !opts.mode) setMode("agent");
    // A hint, so a run that fails before its target resolves still names it.
    // Aliases like `--instance dev` and app labels are dropped.
    setTelemetryTarget({
      appId: typeof opts.app === "string" ? opts.app : undefined,
      instanceId: typeof opts.instance === "string" ? opts.instance : undefined,
    });
  },
  subcommands: [
    command("import", {
      description: "Import users from an exported JSON or CSV file",
      arguments: {
        input: argument(
          "[file|export-run-id]",
          "The export file, or the ID of the export run that wrote it",
        ),
      },
      options: {
        source: option(
          "--source <key|path>",
          `Where the file came from: a built-in source, or a source you wrote (${CUSTOM_SOURCES_URL}). Not needed for a file from \`clerk migrate export\`, though a source you wrote replaces its own`,
        ),
        dryRun: option(
          "--dry-run",
          "Check the file against the instance, report, and write nothing",
        ),
        allowPartial: option(
          "--allow-partial",
          "Import the users that pass the checks, and skip the rest",
        ),
        newRun: option(
          "--new-run",
          "Start a new run instead of continuing an earlier one of this file",
        ),
        requirePassword: option("--require-password", "Import only users that have a password"),
        skipLegalChecks: option(
          "--skip-legal-checks",
          "Import users with no legal acceptance on record into an instance that requires it",
        ),
        reserveUnverified: option(
          "--reserve-unverified",
          "Create emails and phones the auth platform never verified as reserved (usable for sign-in, locked to the user) instead of unverified",
        ),
        firebaseSignerKey: option(
          "--firebase-signer-key <key>",
          "Firebase base64 signer key (overrides the export file), or CLERK_FIREBASE_SIGNER_KEY (does not)",
        ),
        firebaseSaltSeparator: option(
          "--firebase-salt-separator <separator>",
          "Firebase base64 salt separator, or CLERK_FIREBASE_SALT_SEPARATOR",
        ),
        firebaseRounds: parsedOption(
          "--firebase-rounds <n>",
          "Firebase scrypt rounds, or CLERK_FIREBASE_ROUNDS",
          (value) => parseIntegerOption(value, "--firebase-rounds", { min: 1 }),
        ),
        firebaseMemCost: parsedOption(
          "--firebase-mem-cost <n>",
          "Firebase scrypt memory cost, or CLERK_FIREBASE_MEM_COST",
          (value) => parseIntegerOption(value, "--firebase-mem-cost", { min: 1 }),
        ),
        yes: option("-y, --yes", "Import without prompting"),
        json: option("--json", "Output as JSON; never prompts, so pair it with --yes to import"),
        secretKey: option("--secret-key <key>", "Backend API secret key to use"),
        app: option("--app <id>", "Application ID to target (works from any directory)"),
        instance: option(
          "--instance <id>",
          "Instance to target (dev, prod, or a full instance ID)",
        ),
        runsDir: option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION),
      },
      examples: [
        {
          command: "clerk migrate import 20260929-141502-a1b2 --dry-run",
          description: "Check what an export run wrote, and write nothing",
        },
        {
          command: "clerk migrate import users.json --source supabase --yes",
          description: "Import a file. Run it again to continue after a failure",
        },
        {
          command: "clerk migrate import users.json --source clerk --allow-partial --yes",
          description: "Import a Clerk Dashboard export, skipping users that would be rejected",
        },
        {
          command: "clerk migrate import users.json --source ./my-source.ts --yes",
          description: "Import with a source you wrote",
        },
      ],
      action: async ({ input }, _options, context) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { run } = await import("./run.ts");
        await run({
          ...(context.options as MigrateRunOptions),
          ...(input ? { input } : {}),
        });
      },
    }),
    migrateExportCommand,
    // Flat, not under a noun group: this is the one command in the tree that
    // destroys data in Clerk, and it is worth keeping short and prominent.
    command("undo", {
      description: "Delete the users an import run created",
      arguments: {
        runId: argument("<run-id>", "The import run to undo (see `clerk migrate runs`)"),
      },
      options: {
        dryRun: option("--dry-run", "Show what would be deleted, and delete nothing"),
        yes: option("-y, --yes", "Delete without prompting"),
        includeSignedIn: option(
          "--include-signed-in",
          "With --yes, also delete users who signed in since the import",
        ),
        json: option("--json", "Output as JSON; never prompts, so pair it with --yes to delete"),
        secretKey: option("--secret-key <key>", "Backend API secret key to use"),
        app: option("--app <id>", "Application ID to target (works from any directory)"),
        instance: option(
          "--instance <id>",
          "Instance to target (dev, prod, or a full instance ID)",
        ),
        runsDir: option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION),
      },
      examples: [
        {
          command: "clerk migrate undo 20260929-141502-a1b2 --dry-run",
          description: "Preview what would be deleted",
        },
        {
          command: "clerk migrate undo 20260929-141502-a1b2 --yes",
          description: "Delete without prompting",
        },
      ],
      action: async ({ runId }, _options, context) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { undo } = await import("./undo.ts");
        await undo(runId, context.options as UndoOptions);
      },
    }),
    command("runs", {
      description: "List migration runs, or show one",
      arguments: { runId: argument("[run-id]", "A run to show in full") },
      options: {
        json: option("--json", "Output as JSON"),
        runsDir: option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION),
      },
      examples: [
        { command: "clerk migrate runs", description: "List every run, newest first" },
        {
          command: "clerk migrate runs 20260929-141502-a1b2",
          description: "Show one run: counts, errors, and the users that did not make it",
        },
        { command: "clerk migrate runs --json", description: "Machine-readable listing" },
      ],
      action: async ({ runId }, _options, context) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { runs } = await import("./runs.ts");
        await runs(runId, context.options as RunsOptions);
      },
    }),
    // A compiled binary has no source tree to grep, so the available mappings
    // need a command rather than only appearing in the interactive picker.
    command("sources", {
      description: "List the sources an import can read, or show one in full",
      arguments: {
        source: argument("[source]", "A built-in source, or the path to a source you wrote"),
      },
      options: { json: option("--json", "Output as JSON") },
      examples: [
        { command: "clerk migrate sources", description: "What each source brings across" },
        {
          command: "clerk migrate sources betterauth",
          description: "Where each field lands, how to export, and caveats",
        },
        {
          command: "clerk migrate sources ./my-source.ts",
          description: "Check a source you wrote",
        },
      ],
      action: async ({ source }, _options, context) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { list } = await import("./sources/list.ts");
        await list(source, context.options as SourcesOptions);
      },
    }),
  ],
});

export function registerMigrate(program: Program): void {
  const migrateCommand = program
    .command("migrate")
    .description("Migrate users into Clerk from another auth platform or another Clerk instance")
    .setExamples([
      {
        command: "clerk migrate export supabase",
        description: "Export users from Supabase into a new run",
      },
      {
        command: "clerk migrate import 20260929-141502-a1b2 --dry-run",
        description: "Check an export against the instance, and write nothing",
      },
      {
        command: "clerk migrate import 20260929-141502-a1b2 --yes",
        description: "Import it. Run it again to continue after a failure",
      },
      { command: "clerk migrate runs", description: "List every migration run" },
      {
        command: "clerk migrate undo 20260929-141502-a1b2",
        description: "Delete the users an import created",
      },
      { command: "clerk migrate sources", description: "What each source brings across" },
    ]);

  // `-y` is read several layers down — by the credential-retry loop and the
  // import — so it is resolved once here rather than threaded through every
  // call. Hooks are inherited, so this fires for every
  // subcommand under `migrate`; one that declares no `-y` resolves to false.
  //
  // `--json` means nobody is reading a prompt, so it runs the command in agent
  // mode: every prompt in this tree already stands down for an agent, with the
  // usage error naming what to pass instead. An explicit `--mode` still wins.
  migrateCommand.hook("preAction", (_thisCommand, actionCommand) => {
    // With globals: `export auth0 --json` lands on the export group's own
    // --json, which the subcommand's opts() never sees.
    const opts = actionCommand.optsWithGlobals();
    // So the Backend API logs can tell a migration's creates from `clerk users create`.
    markMigrateRequests();
    setAssumeYes(Boolean(opts.yes));
    if (opts.json && !opts.mode) setMode("agent");
    // A hint, so a run that fails before its target resolves still names it.
    // Aliases like `--instance dev` and app labels are dropped.
    setTelemetryTarget({
      appId: typeof opts.app === "string" ? opts.app : undefined,
      instanceId: typeof opts.instance === "string" ? opts.instance : undefined,
    });
  });

  // Named, not `isDefault`. `import` and `export` are the two directions this
  // group moves users in, and neither is implied by the bare group name.
  // Bare `clerk migrate` prints help.
  //
  // The flags stay here rather than on `migrate`, matching how `config` keeps
  // its own on `pull`/`patch`/`put` — a group's help is a list of subcommands
  // and examples, not a merge of everything underneath it.
  migrateCommand
    .command("import")
    .description("Import users from an exported JSON or CSV file")
    .argument("[file|export-run-id]", "The export file, or the ID of the export run that wrote it")
    .option(
      "--source <key|path>",
      `Where the file came from: a built-in source, or a source you wrote (${CUSTOM_SOURCES_URL}). Not needed for a file from \`clerk migrate export\`, though a source you wrote replaces its own`,
    )
    .option("--dry-run", "Check the file against the instance, report, and write nothing")
    .option("--allow-partial", "Import the users that pass the checks, and skip the rest")
    .option("--new-run", "Start a new run instead of continuing an earlier one of this file")
    .option("--require-password", "Import only users that have a password")
    .option(
      "--skip-legal-checks",
      "Import users with no legal acceptance on record into an instance that requires it",
    )
    .option(
      "--reserve-unverified",
      "Create emails and phones the auth platform never verified as reserved (usable for sign-in, locked to the user) instead of unverified",
    )
    .option(
      "--firebase-signer-key <key>",
      "Firebase base64 signer key (overrides the export file), or CLERK_FIREBASE_SIGNER_KEY (does not)",
    )
    .option(
      "--firebase-salt-separator <separator>",
      "Firebase base64 salt separator, or CLERK_FIREBASE_SALT_SEPARATOR",
    )
    .option(
      "--firebase-rounds <n>",
      "Firebase scrypt rounds, or CLERK_FIREBASE_ROUNDS",
      (value: string) => parseIntegerOption(value, "--firebase-rounds", { min: 1 }),
    )
    .option(
      "--firebase-mem-cost <n>",
      "Firebase scrypt memory cost, or CLERK_FIREBASE_MEM_COST",
      (value: string) => parseIntegerOption(value, "--firebase-mem-cost", { min: 1 }),
    )
    .option("-y, --yes", "Import without prompting")
    .option("--json", "Output as JSON; never prompts, so pair it with --yes to import")
    .option("--secret-key <key>", "Backend API secret key to use")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION)
    .setExamples([
      {
        command: "clerk migrate import 20260929-141502-a1b2 --dry-run",
        description: "Check what an export run wrote, and write nothing",
      },
      {
        command: "clerk migrate import users.json --source supabase --yes",
        description: "Import a file. Run it again to continue after a failure",
      },
      {
        command: "clerk migrate import users.json --source clerk --allow-partial --yes",
        description: "Import a Clerk Dashboard export, skipping users that would be rejected",
      },
      {
        command: "clerk migrate import users.json --source ./my-source.ts --yes",
        description: "Import with a source you wrote",
      },
    ])
    .action(async (input, _opts, cmd) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { run } = await import("./run.ts");
      await run({
        ...(cmd.optsWithGlobals() as MigrateRunOptions),
        ...(input ? { input } : {}),
      });
    });

  registerMigrateExport(migrateCommand);

  // Flat, not under a noun group: this is the one command in the tree that
  // destroys data in Clerk, and it is worth keeping short and prominent.
  migrateCommand
    .command("undo")
    .description("Delete the users an import run created")
    .argument("<run-id>", "The import run to undo (see `clerk migrate runs`)")
    .option("--dry-run", "Show what would be deleted, and delete nothing")
    .option("-y, --yes", "Delete without prompting")
    .option("--include-signed-in", "With --yes, also delete users who signed in since the import")
    .option("--json", "Output as JSON; never prompts, so pair it with --yes to delete")
    .option("--secret-key <key>", "Backend API secret key to use")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION)
    .setExamples([
      {
        command: "clerk migrate undo 20260929-141502-a1b2 --dry-run",
        description: "Preview what would be deleted",
      },
      {
        command: "clerk migrate undo 20260929-141502-a1b2 --yes",
        description: "Delete without prompting",
      },
    ])
    .action(async (runId, _opts, cmd) => {
      const { undo } = await import("./undo.ts");
      await undo(runId, cmd.optsWithGlobals() as UndoOptions);
    });

  migrateCommand
    .command("runs")
    .description("List migration runs, or show one")
    .argument("[run-id]", "A run to show in full")
    .option("--json", "Output as JSON")
    .option(RUNS_DIR_FLAG, RUNS_DIR_DESCRIPTION)
    .setExamples([
      { command: "clerk migrate runs", description: "List every run, newest first" },
      {
        command: "clerk migrate runs 20260929-141502-a1b2",
        description: "Show one run: counts, errors, and the users that did not make it",
      },
      { command: "clerk migrate runs --json", description: "Machine-readable listing" },
    ])
    .action(async (runId, _opts, cmd) => {
      const { runs } = await import("./runs.ts");
      await runs(runId, cmd.optsWithGlobals() as RunsOptions);
    });

  // A compiled binary has no source tree to grep, so the available mappings
  // need a command rather than only appearing in the interactive picker.
  migrateCommand
    .command("sources")
    .description("List the sources an import can read, or show one in full")
    .argument("[source]", "A built-in source, or the path to a source you wrote")
    .option("--json", "Output as JSON")
    .setExamples([
      { command: "clerk migrate sources", description: "What each source brings across" },
      {
        command: "clerk migrate sources betterauth",
        description: "Where each field lands, how to export, and caveats",
      },
      { command: "clerk migrate sources ./my-source.ts", description: "Check a source you wrote" },
    ])
    .action(async (source, _opts, cmd) => {
      const { list } = await import("./sources/list.ts");
      await list(source, cmd.optsWithGlobals() as SourcesOptions);
    });
}
