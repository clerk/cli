/**
 * The startup boundary: the cli-core modules `clerk --version` may load. It
 * answers in `cli.ts` before the command tree, and with it Effect, loads.
 *
 * Inside the boundary: the `startup/` directory and the entry point
 * `cli.ts`. Everything else in `src/` sits behind the dynamic `import()` of
 * `cli-program.ts`.
 */

import path from "node:path";

/** Absolute path of `packages/cli-core/src/`, with a trailing separator. */
export const CLI_CORE_SRC = path.resolve(import.meta.dirname, "../..") + path.sep;

/** Directory whose every module is inside the boundary. */
const STARTUP_DIR = "startup/";

/** Whether `relative` (a path under `src/`) is inside the startup boundary. */
export function inStartupBoundary(relative: string): boolean {
  return relative.startsWith(STARTUP_DIR) || relative === "cli.ts";
}

/** Whether `specifier` names the `effect` package or an `@effect/*` package. */
export function isEffectPackage(specifier: string): boolean {
  return /^(effect|@effect\/[^/]+)(\/|$)/.test(specifier);
}
