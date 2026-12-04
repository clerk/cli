/**
 * Installing agent skills with the external `skills` CLI, on the Effect code
 * path.
 *
 * The `skills` CLI handles agent auto-detection and scope selection: in
 * interactive mode we hand off entirely (no `--agent` / `-y`), so the user
 * gets the native picker. In non-interactive mode we pass `-y -g` so it runs
 * unattended with global scope and auto-detected agents.
 */

import { Context, Effect, Layer, Option } from "effect";
import { dim } from "../startup/color.ts";
import { isNonEmpty } from "./helpers/arrays.ts";
import { Log } from "./log.ts";
import {
  PackageManagers,
  preferredRunner,
  type Runner,
  runnerCommand,
  runnerForPackageManager,
} from "./package-manager.ts";
import type { PackageManager } from "../startup/package-manager.ts";
import { Prompts } from "./prompts.ts";

/**
 * Build the runner-agnostic argv for `skills add <source> ...`. The caller
 * prepends the runner (bunx / npx / pnpm dlx / yarn dlx) via
 * {@link runnerCommand}.
 *
 * `skillNames` becomes `--skill <name>` pairs; leave empty to install every
 * skill from `source`.
 *
 * Interactive mode: hand off to the skills CLI's native UX (auto-detect
 * installed agents, scope picker) by omitting `--agent` and `-y`.
 * Non-interactive: pass `-y -g` so it runs unattended with global scope
 * and auto-detected agents.
 */
export function buildSkillsArgs(
  source: string,
  skillNames: readonly string[],
  interactive: boolean,
): string[] {
  const skillFlags = skillNames.flatMap((s) => ["--skill", s]);
  const extraFlags = interactive ? [] : ["-y", "-g"];
  return ["skills", "add", source, ...skillFlags, ...extraFlags];
}

/**
 * One `skills add` invocation for {@link Skills} `add`.
 */
export interface SkillsAddOptions {
  readonly runner: Runner;
  readonly cwd: string;
  /** Where the skills come from, e.g. `clerk/skills`. */
  readonly source: string;
  /** The skills to install from `source`; empty installs all of them. */
  readonly skills: ReadonlyArray<string>;
  /** Hand off to the `skills` CLI's own prompts instead of running unattended. */
  readonly interactive: boolean;
  /** What the install is called in the progress and failure lines. */
  readonly label: string;
}

/**
 * Agent skills, installed through a package runner.
 */
export class Skills extends Context.Service<Skills>()("clerk-cli/lib/Skills", {
  make: Effect.gen(function* () {
    const packageManagers = yield* PackageManagers;
    const prompts = yield* Prompts;
    const log = yield* Log;

    const resolveRunner = Effect.fn("Skills.resolveRunner")(function* (
      packageManager: PackageManager | undefined,
      interactive: boolean,
    ) {
      const available = yield* packageManagers.availableRunners;
      if (!isNonEmpty(available)) {
        const suggested = runnerForPackageManager(packageManager);
        yield* log.blank;
        yield* log.warn(
          "No package runner found on PATH (looked for bunx, npx, pnpm, yarn). " +
            `Install one and run \`${suggested.display} skills add <source>\` manually.`,
        );
        return Option.none<Runner>();
      }

      const preferred = preferredRunner(packageManager, available);
      if (!interactive || available.length === 1) return Option.some(preferred);

      return Option.some(
        yield* prompts.select<Runner>({
          message: "Which package runner should install the skills?",
          choices: available.map((r) => ({
            name: r.id === preferred.id ? `${r.display} ${dim("(detected)")}` : r.display,
            value: r,
          })),
          default: preferred,
        }),
      );
    });

    const add = Effect.fn("Skills.add")(function* (options: SkillsAddOptions) {
      const { runner, cwd, source, skills, interactive, label } = options;
      const command = runnerCommand(runner, "skills", buildSkillsArgs(source, skills, interactive));
      const displayCommand = `${runner.display} skills add ${source}`;

      yield* log.blank;
      yield* log.info(`Installing \`${label}\` with \`${runner.display}\`...`);

      const exitCode = yield* Effect.option(packageManagers.run(command, { cwd }));
      if (Option.isNone(exitCode)) {
        yield* log.blank;
        yield* log.warn(`Could not run \`${displayCommand}\`. You can install manually later.`);
        return false;
      }
      if (exitCode.value !== 0) {
        yield* log.debug(`skills: ${command.join(" ")} exited ${exitCode.value}`);
        yield* log.blank;
        yield* log.warn(
          `\`${label}\` installation failed. You can install manually: \`${displayCommand}\``,
        );
        return false;
      }
      return true;
    });

    return {
      /**
       * The runner to install skills with: the package manager's own when it
       * is on PATH, asking which when interactive and several are. None, with
       * a warning, when no runner is on PATH.
       */
      resolveRunner,
      /**
       * Install `skills` from `source` with `runner`. Succeeds with whether
       * it worked: skills are optional, so a failure warns rather than fails.
       */
      add,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<Skills, never, Log | PackageManagers | Prompts> = Layer.effect(
    this,
    this.make,
  );
}
