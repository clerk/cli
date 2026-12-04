/**
 * The runs directory's flag and environment variable.
 *
 * Kept apart from `run-store.ts`, which runs on Effect, so registering the
 * `migrate` commands can name the flag without loading Effect.
 */

/** Overrides the runs directory, below `--runs-dir`. */
export const RUNS_DIR_ENV = "CLERK_MIGRATE_DIR";

/** The `--runs-dir` option every migrate subcommand takes. */
export const RUNS_DIR_FLAG = "--runs-dir <path>";
export const RUNS_DIR_DESCRIPTION = `Where migration runs are kept (default: .clerk/migrate in the project, or ${RUNS_DIR_ENV})`;
