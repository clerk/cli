/**
 * The startup boundary: the cli-core modules allowed to load before a command
 * action runs. Every command runs `createProgram()` (and every Tab press runs
 * `__complete`), so these are the modules even `clerk --version` pays for.
 *
 * Inside the boundary: the `startup/` directory, the two entry points, each
 * command group's `index.ts` registrant, and the few Effect-free helpers a
 * registrant needs to build its options (the completion scripts, the MCP
 * client table, the migrate sources). Everything else in `src/` sits behind a
 * dynamic `import()` in an action.
 */

import path from "node:path";

/** Absolute path of `packages/cli-core/src/`, with a trailing separator. */
export const CLI_CORE_SRC = path.resolve(import.meta.dirname, "../..") + path.sep;

const ENTRY_POINTS = new Set(["cli.ts", "cli-program.ts"]);

/** Directory whose every module is inside the boundary. */
const STARTUP_DIR = "startup/";

/** A command group's registrant: `commands/<name>/index.ts`. */
const REGISTRANT = /^commands\/[^/]+\/index\.ts$/;

/**
 * Registration helpers outside `startup/`, relative to `src/`. Each is loaded
 * statically by a registrant (or the `__complete` fast path) and must stay
 * Effect-free.
 */
export const REGISTRATION_HELPERS: readonly string[] = [
  "commands/completion/__complete.ts",
  "commands/completion/scripts.ts",
  "commands/completion/shells/bash.ts",
  "commands/completion/shells/fish.ts",
  "commands/completion/shells/powershell.ts",
  "commands/completion/shells/zsh.ts",
  "commands/deploy/copy.ts",
  "commands/feedback/options.ts",
  "commands/logs/options.ts",
  "commands/logs/time.ts",
  "commands/mcp/clients/claude.ts",
  "commands/mcp/clients/codex.ts",
  "commands/mcp/clients/cursor.ts",
  "commands/mcp/clients/descriptors.ts",
  "commands/mcp/clients/fx.ts",
  "commands/mcp/clients/gemini.ts",
  "commands/mcp/clients/hermes.ts",
  "commands/mcp/clients/openclaw.ts",
  "commands/mcp/clients/opencode.ts",
  "commands/mcp/clients/paths.ts",
  "commands/mcp/clients/registry.ts",
  "commands/mcp/clients/vscode.ts",
  "commands/mcp/clients/warp.ts",
  "commands/mcp/clients/windsurf.ts",
  "commands/migrate/export/index.ts",
  "commands/migrate/lib/assume-yes.ts",
  "commands/migrate/lib/export-file.ts",
  "commands/migrate/lib/runs-dir.ts",
  "commands/migrate/sources/auth0.ts",
  "commands/migrate/sources/authjs.ts",
  "commands/migrate/sources/betterauth.ts",
  "commands/migrate/sources/clerk.ts",
  "commands/migrate/sources/firebase.ts",
  "commands/migrate/sources/registry.ts",
  "commands/migrate/sources/shared.ts",
  "commands/migrate/sources/supabase.ts",
  "commands/migrate/sources/workos.ts",
  "commands/open/dashboard-paths.ts",
  "commands/security/catalog.ts",
  "lib/oauth-config.ts",
];

const HELPERS = new Set(REGISTRATION_HELPERS);

/** Whether `relative` (a path under `src/`) is inside the startup boundary. */
export function inStartupBoundary(relative: string): boolean {
  return (
    relative.startsWith(STARTUP_DIR) ||
    ENTRY_POINTS.has(relative) ||
    REGISTRANT.test(relative) ||
    HELPERS.has(relative)
  );
}

/** Whether `specifier` names the `effect` package or an `@effect/*` package. */
export function isEffectPackage(specifier: string): boolean {
  return /^(effect|@effect\/[^/]+)(\/|$)/.test(specifier);
}
