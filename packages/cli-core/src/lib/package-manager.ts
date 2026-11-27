/**
 * The project's package manager and the package runners on PATH: which
 * package manager a project uses (from its lockfiles), which of the known
 * runners (`bunx`, `npx`, `pnpm dlx`, `yarn dlx`) can run a package binary,
 * and running one in the foreground. The PATH lookup is shared with the
 * `Installer`, which finds the CLI's own installs with it.
 *
 * A "runner" is a way to invoke an npm package binary without installing it
 * globally: `bunx skills add ...`, `npx prettier ...`, `pnpm dlx skills ...`,
 * `yarn dlx skills ...`. Different runners are tied to different package
 * managers, so a project's preferred runner is usually the one matching the
 * package manager that produced its lockfile.
 */

import { delimiter, join } from "node:path";
import { Context, Effect, FileSystem, Layer, Option, type PlatformError } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { optionalEnv } from "./environment.ts";
import type { NonEmptyArray } from "./helpers/arrays.ts";
import { Log } from "./log.ts";
import { PM_LOCKFILES, type PackageManager } from "../startup/package-manager.ts";

/**
 * Looks binaries up on PATH as a shell would, answering a lookup that lists
 * the executables named `binary` in PATH order, stopping at the first when
 * `first` is set.
 *
 * Platform handling:
 *   POSIX: iterates PATH as-is; filters to regular files with an X bit set.
 *          Empty PATH entries (`::`) are ignored rather than treated as CWD.
 *   Windows: iterates PATHEXT in declared order, taking the first match in
 *            each directory; accepts any regular file since NTFS has no X bit.
 */
export const pathLookup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathEnv = Option.getOrElse(yield* optionalEnv("PATH"), () => "");
  const pathExt = Option.getOrElse(yield* optionalEnv("PATHEXT"), () => ".EXE;.CMD;.BAT");
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? pathExt.split(";").filter(Boolean) : [""];

  const isExecutableFile = (path: string) =>
    fs.stat(path).pipe(
      Effect.map(
        (info) =>
          info.type === "File" && (process.platform === "win32" || (info.mode & 0o111) !== 0),
      ),
      Effect.orElseSucceed(() => false),
    );

  return Effect.fn("pathLookup")(function* (
    binary: string,
    options: { readonly first?: boolean } = {},
  ) {
    const found: string[] = [];
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = join(dir, `${binary}${ext}`);
        if (!(yield* isExecutableFile(candidate))) continue;
        found.push(candidate);
        if (options.first) return found;
        break;
      }
    }
    return found;
  });
});

/**
 * One way to invoke an npm-published binary without installing it globally.
 *
 * `binary` is what is looked up on PATH. `prefixArgs` are the args that come
 * between the runner binary and the actual command: empty for `bunx`/`npx`,
 * `["dlx"]` for pnpm/yarn. `display` is the human-readable label used in
 * prompts and log lines.
 */
export type Runner = {
  readonly id: "bunx" | "npx" | "pnpm" | "yarn";
  readonly binary: string;
  readonly prefixArgs: readonly string[];
  readonly display: string;
};

/**
 * Known runners in preference order. When no project package manager is
 * provided, the first available runner from this list wins.
 */
export const KNOWN_RUNNERS: readonly Runner[] = [
  { id: "bunx", binary: "bunx", prefixArgs: [], display: "bunx" },
  { id: "npx", binary: "npx", prefixArgs: [], display: "npx" },
  { id: "pnpm", binary: "pnpm", prefixArgs: ["dlx"], display: "pnpm dlx" },
  { id: "yarn", binary: "yarn", prefixArgs: ["dlx"], display: "yarn dlx" },
];

/**
 * Maps a project's package manager (detected from its lockfiles) to its
 * preferred runner id.
 */
const PM_TO_RUNNER: Record<PackageManager, Runner["id"]> = {
  bun: "bunx",
  npm: "npx",
  pnpm: "pnpm",
  yarn: "yarn",
};

/**
 * Returns the {@link Runner} spec matching a project's package manager,
 * regardless of whether it's installed on PATH. Useful for building
 * suggested-install messages when no runner is available locally yet.
 * Falls back to the first entry in {@link KNOWN_RUNNERS} when `packageManager`
 * is undefined.
 */
export function runnerForPackageManager(packageManager: PackageManager | undefined): Runner {
  if (!packageManager) return KNOWN_RUNNERS[0]!;
  const id = PM_TO_RUNNER[packageManager];
  return KNOWN_RUNNERS.find((r) => r.id === id) ?? KNOWN_RUNNERS[0]!;
}

/**
 * Pick the best runner from a set of available runners. Prefers the project's
 * own package-manager runner if it's installed (e.g. bun project + bunx →
 * bunx). Otherwise falls back to the first available runner in
 * {@link KNOWN_RUNNERS} order.
 *
 * Requires a {@link NonEmptyArray} so the return type can be `Runner` (never
 * undefined). Callers prove non-emptiness via `isNonEmpty()` from
 * `lib/helpers/arrays.ts`.
 */
export function preferredRunner(
  packageManager: PackageManager | undefined,
  available: NonEmptyArray<Runner>,
): Runner {
  if (packageManager) {
    const preferredId = PM_TO_RUNNER[packageManager];
    const match = available.find((r) => r.id === preferredId);
    if (match) return match;
  }
  return available[0];
}

/**
 * Build the full spawn argv for running `pkg`'s binary via a runner.
 *
 * `pkg` is the npm package to fetch (`prettier`, `@biomejs/biome`, `skills`).
 * `command` is the bin invocation: the bin name followed by its args
 * (`["prettier", "--write", "file.ts"]`, `["biome", "format", …]`,
 * `["skills", "add", "clerk/skills"]`).
 *
 * `bunx`/`npx` resolve a project-local `node_modules/.bin/<bin>` before the
 * registry, so a plain `bunx prettier` inside an untrusted project would run a
 * planted bin. Pinning with an explicit version spec (`--package <pkg>@latest`)
 * forces the runner to fetch `pkg` from the registry and run its bin, never the
 * project-local shadow — a bare `--package <pkg>` (no version) still resolves
 * the local install. `pnpm dlx` / `yarn dlx` already fetch into an isolated
 * store, but take the same `<pkg>@latest` spec for consistency.
 *
 * @example
 * ```ts
 * runnerCommand(bunx, "prettier", ["prettier", "--write", "file.ts"])
 * // => ["bunx", "--package", "prettier@latest", "--", "prettier", "--write", "file.ts"]
 *
 * runnerCommand(pnpm, "@biomejs/biome", ["biome", "format", "file.ts"])
 * // => ["pnpm", "dlx", "@biomejs/biome@latest", "format", "file.ts"]
 * ```
 */
export function runnerCommand(runner: Runner, pkg: string, command: readonly string[]): string[] {
  // The project's declared version is attacker-controlled (e.g. `file:./evil`),
  // so pin to the registry's `@latest` rather than anything from package.json.
  const spec = `${pkg}@latest`;
  if (runner.prefixArgs.length === 0) {
    return [runner.binary, "--package", spec, "--", ...command];
  }
  // dlx picks the bin from the package, so drop the redundant bin name at command[0].
  return [runner.binary, ...runner.prefixArgs, spec, ...command.slice(1)];
}

/**
 * What a failed {@link PackageManagers} `run` of `binary` reports: the
 * `Executable not found in $PATH: "<binary>"` that Bun's spawn threw when it
 * isn't installed, else the spawn's own message.
 */
export const spawnFailureMessage = (binary: string, error: PlatformError.PlatformError) =>
  error.reason._tag === "NotFound" ? `Executable not found in $PATH: "${binary}"` : error.message;

/**
 * Options for {@link PackageManagers} `run`.
 */
export interface RunOptions {
  readonly cwd: string;
  /**
   * Whether the process reads the terminal's stdin; `"inherit"` by default.
   * A package install or project generator runs with `"ignore"`, so a prompt
   * it didn't expect to show can't wait on input.
   */
  readonly stdin?: "inherit" | "ignore";
  /**
   * Where stdout and stderr go; `"inherit"` (the terminal) by default.
   * `"ignore"` discards them, for a best-effort step whose output is noise.
   */
  readonly output?: "inherit" | "ignore";
}

/**
 * The project's package manager, and the runners that run package binaries.
 */
export class PackageManagers extends Context.Service<PackageManagers>()(
  "clerk-cli/lib/PackageManagers",
  {
    make: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const log = yield* Log;
      const lookup = yield* pathLookup;

      /** Whether `binary` resolves on PATH, as a shell lookup would. */
      const onPath = (binary: string) =>
        Effect.map(lookup(binary, { first: true }), (found) => found.length > 0);

      /**
       * Probes the installed `yarn` for `dlx` support with `yarn dlx --help`.
       * Yarn Berry (>=2) exits 0; Yarn Classic (v1) lacks the subcommand and
       * exits non-zero. Any spawn failure counts as unsupported, so a broken
       * yarn never gets advertised.
       */
      const yarnSupportsDlx = Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make("yarn", ["dlx", "--help"], {
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          );
          const exitCode = yield* handle.exitCode;
          if (exitCode !== 0) {
            yield* log.debug(`runners: yarn dlx --help exited ${exitCode} (likely Yarn Classic)`);
          }
          return exitCode === 0;
        }),
      ).pipe(
        Effect.catch((error) =>
          Effect.as(log.debug(`runners: yarn dlx probe threw — ${error}`), false),
        ),
      );

      const detect = Effect.fn("PackageManagers.detect")(function* (cwd: string) {
        for (const { files, pm } of PM_LOCKFILES) {
          for (const file of files) {
            if (yield* fs.exists(join(cwd, file)).pipe(Effect.orElseSucceed(() => false))) {
              return pm;
            }
          }
        }
        return "npm" as PackageManager;
      });

      const availableRunners = Effect.gen(function* () {
        const available: Runner[] = [];
        for (const runner of KNOWN_RUNNERS) {
          if (!(yield* onPath(runner.binary))) continue;
          if (runner.id === "yarn" && !(yield* yarnSupportsDlx)) continue;
          available.push(runner);
        }
        yield* log.debug(
          `runners: available on PATH = ${available.length > 0 ? available.map((r) => r.id).join(", ") : "<none>"}`,
        );
        return available;
      }).pipe(Effect.withSpan("PackageManagers.availableRunners"));

      const run = Effect.fn("PackageManagers.run")(function* (
        argv: ReadonlyArray<string>,
        options: RunOptions,
      ) {
        const [command, ...args] = argv;
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(command!, args, {
                cwd: options.cwd,
                stdin: options.stdin ?? "inherit",
                stdout: options.output ?? "inherit",
                stderr: options.output ?? "inherit",
              }),
            );
            return (yield* handle.exitCode) as number;
          }),
        );
      });

      return {
        /**
         * The package manager whose lockfile is in `cwd`; npm when there is
         * none.
         */
        detect,
        /**
         * The known runners installed on PATH, in preference order. Yarn
         * only counts when it supports `dlx`.
         */
        availableRunners,
        /**
         * Whether `binary` resolves on PATH, as a shell lookup would.
         */
        onPath,
        /**
         * Run `argv` in the foreground, attached to the terminal unless
         * `options` say otherwise, and succeed with its exit code. Fails only
         * when it could not be spawned.
         */
        run,
      } as const;
    }),
  },
) {
  static readonly layer: Layer.Layer<
    PackageManagers,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Log
  > = Layer.effect(this, this.make);
}
