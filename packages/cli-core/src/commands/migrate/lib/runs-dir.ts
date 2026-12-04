/**
 * The runs directory's flag and environment variable.
 *
 * Kept apart from `run-store.ts`, so the `migrate` command definitions can
 * describe the flag without loading the run store.
 */

/** Overrides the runs directory, below `--runs-dir`. */
export const RUNS_DIR_ENV = "CLERK_MIGRATE_DIR";

/** The description of the `--runs-dir` flag every migrate subcommand takes. */
export const RUNS_DIR_DESCRIPTION = `Where migration runs are kept (default: .clerk/migrate in the project, or ${RUNS_DIR_ENV})`;
