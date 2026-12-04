/**
 * The env vars vitest sets in every worker (`VITEST`, `VITEST_*`, and
 * `import.meta.env` mirrored into `TEST`, `MODE`, `DEV`, `PROD`, `SSR`
 * and `BASE_URL`), which every child inherits. Astro's dev server skips
 * installing its request handler when `VITEST` is set, so the page never loads
 * Clerk.
 */
const VITEST_WORKER_VARS = /^(VITEST(_\w+)?|TEST|MODE|DEV|PROD|SSR|BASE_URL)$/;

/**
 * The env for a fixture's own tooling (`npm ci`, its build, typecheck and dev
 * server): the worker's env without the vars vitest set, plus `overrides`.
 */
export function toolEnv(
  overrides: Record<string, string> = {},
): Record<string, string | undefined> {
  const inherited = Object.entries(process.env).filter(([key]) => !VITEST_WORKER_VARS.test(key));
  return { ...Object.fromEntries(inherited), ...overrides };
}
