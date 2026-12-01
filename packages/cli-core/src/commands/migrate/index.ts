import { Argument, Command } from "effect/cli";
import { integerFlag, optionalArgument, stringFlag, switchFlag } from "../../lib/command.ts";
import { migrateExportCommand } from "./export/index.ts";
import { jsonFlag, migrateAction, runsDirFlag, targetingFlags, yesFlag } from "./setup.ts";
import { CUSTOM_SOURCES_URL } from "./sources/registry.ts";

const importCommand = Command.make(
  "import",
  {
    input: optionalArgument(
      Argument.String("file|export-run-id").pipe(
        Argument.withDescription("The export file, or the ID of the export run that wrote it"),
      ),
    ),
    source: stringFlag(
      "source",
      `Where the file came from: a built-in source, or a source you wrote (${CUSTOM_SOURCES_URL}). Not needed for a file from \`clerk migrate export\`, though a source you wrote replaces its own`,
    ),
    dryRun: switchFlag("dry-run", "Check the file against the instance, report, and write nothing"),
    allowPartial: switchFlag(
      "allow-partial",
      "Import the users that pass the checks, and skip the rest",
    ),
    newRun: switchFlag(
      "new-run",
      "Start a new run instead of continuing an earlier one of this file",
    ),
    requirePassword: switchFlag("require-password", "Import only users that have a password"),
    skipLegalChecks: switchFlag(
      "skip-legal-checks",
      "Import users with no legal acceptance on record into an instance that requires it",
    ),
    reserveUnverified: switchFlag(
      "reserve-unverified",
      "Create emails and phones the auth platform never verified as reserved (usable for sign-in, locked to the user) instead of unverified",
    ),
    firebaseSignerKey: stringFlag(
      "firebase-signer-key",
      "Firebase base64 signer key (overrides the export file), or CLERK_FIREBASE_SIGNER_KEY (does not)",
    ),
    firebaseSaltSeparator: stringFlag(
      "firebase-salt-separator",
      "Firebase base64 salt separator, or CLERK_FIREBASE_SALT_SEPARATOR",
    ),
    firebaseRounds: integerFlag(
      "firebase-rounds",
      "Firebase scrypt rounds, or CLERK_FIREBASE_ROUNDS",
      { min: 1 },
    ),
    firebaseMemCost: integerFlag(
      "firebase-mem-cost",
      "Firebase scrypt memory cost, or CLERK_FIREBASE_MEM_COST",
      { min: 1 },
    ),
    yes: yesFlag("Import without prompting"),
    json: jsonFlag("Output as JSON; never prompts, so pair it with --yes to import"),
    ...targetingFlags(),
    runsDir: runsDirFlag(),
  },
  migrateAction("migrate import", async ({ input, ...options }) =>
    (await import("./run.ts")).run({ ...options, ...(input ? { input } : {}) }),
  ),
).pipe(
  Command.withDescription("Import users from an exported JSON or CSV file"),
  Command.withExamples([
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
  ]),
);

// Flat, not under a noun group: this is the one command in the tree that
// destroys data in Clerk, and it is worth keeping short and prominent.
const undoCommand = Command.make(
  "undo",
  {
    runId: Argument.String("run-id").pipe(
      Argument.withDescription("The import run to undo (see `clerk migrate runs`)"),
    ),
    dryRun: switchFlag("dry-run", "Show what would be deleted, and delete nothing"),
    yes: yesFlag("Delete without prompting"),
    includeSignedIn: switchFlag(
      "include-signed-in",
      "With --yes, also delete users who signed in since the import",
    ),
    json: jsonFlag("Output as JSON; never prompts, so pair it with --yes to delete"),
    ...targetingFlags(),
    runsDir: runsDirFlag(),
  },
  migrateAction("migrate undo", async ({ runId, ...options }) =>
    (await import("./undo.ts")).undo(runId, options),
  ),
).pipe(
  Command.withDescription("Delete the users an import run created"),
  Command.withExamples([
    {
      command: "clerk migrate undo 20260929-141502-a1b2 --dry-run",
      description: "Preview what would be deleted",
    },
    {
      command: "clerk migrate undo 20260929-141502-a1b2 --yes",
      description: "Delete without prompting",
    },
  ]),
);

const runsCommand = Command.make(
  "runs",
  {
    runId: optionalArgument(
      Argument.String("run-id").pipe(Argument.withDescription("A run to show in full")),
    ),
    json: jsonFlag("Output as JSON"),
    runsDir: runsDirFlag(),
  },
  migrateAction("migrate runs", async ({ runId, ...options }) =>
    (await import("./runs.ts")).runs(runId, options),
  ),
).pipe(
  Command.withDescription("List migration runs, or show one"),
  Command.withExamples([
    { command: "clerk migrate runs", description: "List every run, newest first" },
    {
      command: "clerk migrate runs 20260929-141502-a1b2",
      description: "Show one run: counts, errors, and the users that did not make it",
    },
    { command: "clerk migrate runs --json", description: "Machine-readable listing" },
  ]),
);

// A compiled binary has no source tree to grep, so the available mappings
// need a command rather than only appearing in the interactive picker.
const sourcesCommand = Command.make(
  "sources",
  {
    source: optionalArgument(
      Argument.String("source").pipe(
        Argument.withDescription("A built-in source, or the path to a source you wrote"),
      ),
    ),
    json: jsonFlag("Output as JSON"),
  },
  migrateAction("migrate sources", async ({ source, ...options }) =>
    (await import("./sources/list.ts")).list(source, options),
  ),
).pipe(
  Command.withDescription("List the sources an import can read, or show one in full"),
  Command.withExamples([
    { command: "clerk migrate sources", description: "What each source brings across" },
    {
      command: "clerk migrate sources betterauth",
      description: "Where each field lands, how to export, and caveats",
    },
    { command: "clerk migrate sources ./my-source.ts", description: "Check a source you wrote" },
  ]),
);

// No handler of its own: `import` and `export` are the two directions this
// group moves users in, and neither is implied by the bare group name, so bare
// `clerk migrate` prints help. The flags stay on each subcommand rather than
// on `migrate`: a group's help is a list of subcommands and examples, not a
// merge of everything underneath it. Every subcommand runs the setup in
// `setup.ts` before its handler.
export const migrateCommand = Command.make("migrate").pipe(
  Command.withDescription(
    "Migrate users into Clerk from another auth platform or another Clerk instance",
  ),
  Command.withExamples([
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
  ]),
  Command.withSubcommands([
    importCommand,
    migrateExportCommand,
    undoCommand,
    runsCommand,
    sourcesCommand,
  ]),
);
