/**
 * Runs framework scaffolder programs for their tests over an in-memory
 * project on the fake platform, so nothing touches the disk.
 */

import { join } from "node:path";
import { Exit, type Effect, type FileSystem } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import type { FileAction } from "../../commands/init/frameworks/types.ts";
import { runCommandEffect } from "./command.ts";
import { fakePlatform, type FakePlatformOptions } from "./platform.ts";

/** Where the in-memory project lives. */
export const PROJECT = "/work/project";

/** `files`, given relative to the project, keyed by absolute path. */
export const inProject = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(files).map(([path, contents]) => [join(PROJECT, path), contents]),
  );

export interface ProjectOptions extends Omit<FakePlatformOptions, "files" | "unreadable"> {
  /** Project files that can't be read, relative to the project. */
  readonly unreadable?: ReadonlyArray<string>;
}

/**
 * Run `program` over a project holding `files` (relative to `PROJECT`).
 */
export async function runInProject<A, E>(
  program: Effect.Effect<A, E, FileSystem.FileSystem>,
  files: Record<string, string> = {},
  options: ProjectOptions = {},
): Promise<Exit.Exit<A, E>> {
  const platform = fakePlatform({
    ...options,
    files: inProject(files),
    unreadable: options.unreadable?.map((path) => join(PROJECT, path)),
  });
  const exit = await runCommandEffect(program, platform.layer, "agent");
  _resetMode();
  return exit;
}

/**
 * What `program` succeeds with over a project holding `files`; a failure
 * throws.
 */
export async function planInProject<A, E>(
  program: Effect.Effect<A, E, FileSystem.FileSystem>,
  files: Record<string, string> = {},
  options: ProjectOptions = {},
): Promise<A> {
  const exit = await runInProject(program, files, options);
  if (Exit.isFailure(exit)) throw new Error(`Expected success, got ${String(exit.cause)}`);
  return exit.value;
}

/** The action for `path`, failing with the planned paths when there is none. */
export function findAction(actions: FileAction[], path: string): FileAction {
  const action = actions.find((a) => a.path === path);
  if (!action) {
    const paths = actions.map((a) => a.path).join(", ");
    throw new Error(`No action found for path "${path}". Available: ${paths}`);
  }
  return action;
}
