import { Effect } from "effect";
import { isNonEmpty } from "../../lib/helpers/arrays.ts";
import { PackageManagers, preferredRunner, runnerCommand } from "../../lib/package-manager.ts";
import type { ProjectContext } from "./frameworks/types.ts";

type FormatterConfig = {
  pkg: string;
  /** Bin invocation: bin name + flags + files. Prefixed with the runner at spawn time. */
  command: (files: string[]) => string[];
};

const FORMATTERS: FormatterConfig[] = [
  {
    pkg: "prettier",
    command: (files) => ["prettier", "--ignore-unknown", "--write", ...files],
  },
  {
    pkg: "@biomejs/biome",
    command: (files) => ["biome", "format", "--write", ...files],
  },
];

/**
 * Format scaffolded files with prettier or biome (whichever the project uses).
 *
 * Best-effort: failures are silent (output ignored, spawn errors swallowed)
 * because formatting is purely cosmetic and shouldn't break init.
 *
 * The runner is pinned so it fetches the formatter from the registry rather
 * than a project-local `node_modules/.bin` shadow — see {@link runnerCommand}.
 */
export const runFormatters = Effect.fn("init.runFormatters")(function* (
  ctx: ProjectContext,
  files: string[],
) {
  if (files.length === 0) return;
  if (Object.keys(ctx.deps).length === 0) return;

  const matchingFormatters = FORMATTERS.filter((f) => f.pkg in ctx.deps);
  if (matchingFormatters.length === 0) return;

  const pms = yield* PackageManagers;
  const available = yield* pms.availableRunners;
  if (!isNonEmpty(available)) return;
  const runner = preferredRunner(ctx.packageManager, available);

  for (const formatter of matchingFormatters) {
    const command = runnerCommand(runner, formatter.pkg, formatter.command(files));
    // Best-effort, see above.
    yield* pms
      .run(command, { cwd: ctx.cwd, stdin: "ignore", output: "ignore" })
      .pipe(Effect.ignore);
  }
});
