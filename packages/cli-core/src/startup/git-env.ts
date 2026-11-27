/**
 * Environment variables that select a repository, index, or worktree regardless of `cwd`.
 *
 * Kept free of imports: the unit test preload (`src/test/preload.ts`) clears these before any
 * test module loads, and `lib/git.ts` unsets them for its per-file checks.
 */
export const REPOSITORY_GIT_VARIABLES: ReadonlySet<string> = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
]);
