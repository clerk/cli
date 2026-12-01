/**
 * Runs framework scaffolder programs for their tests over an in-memory
 * project on the fake platform, so nothing touches the disk.
 */

import { join } from "node:path";
import { Effect, Exit, type FileSystem } from "effect";
import type { FileAction } from "../../commands/init/frameworks/types.ts";
import { runCommand } from "./effect.ts";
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
 * Run `program` over a project holding `files` (relative to `PROJECT`), in
 * agent mode, and answer how it ended.
 */
export const runInProject = <A, E>(
  program: Effect.Effect<A, E, FileSystem.FileSystem>,
  files: Record<string, string> = {},
  options: ProjectOptions = {},
): Effect.Effect<Exit.Exit<A, E>> =>
  runCommand(
    program,
    fakePlatform({
      ...options,
      files: inProject(files),
      unreadable: options.unreadable?.map((path) => join(PROJECT, path)),
    }).layer,
    "agent",
  );

/**
 * What `program` succeeds with over a project holding `files`; a failure
 * fails the test.
 */
export const planInProject = <A, E>(
  program: Effect.Effect<A, E, FileSystem.FileSystem>,
  files: Record<string, string> = {},
  options: ProjectOptions = {},
): Effect.Effect<A> =>
  runInProject(program, files, options).pipe(
    Effect.flatMap((exit) =>
      Exit.isSuccess(exit)
        ? Effect.succeed(exit.value)
        : Effect.die(new Error(`Expected success, got ${String(exit.cause)}`)),
    ),
  );

/** The action for `path`, failing with the planned paths when there is none. */
export function findAction(actions: FileAction[], path: string): FileAction {
  const action = actions.find((a) => a.path === path);
  if (!action) {
    const paths = actions.map((a) => a.path).join(", ");
    throw new Error(`No action found for path "${path}". Available: ${paths}`);
  }
  return action;
}

/** The sign-in/sign-up route env vars the Vite scaffolders write to `.env`. */
export const VITE_ROUTE_VARS = `VITE_CLERK_SIGN_IN_URL=/sign-in
VITE_CLERK_SIGN_UP_URL=/sign-up
VITE_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL=/
VITE_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL=/
`;

/** The `.env` action that adds {@link VITE_ROUTE_VARS}. */
export const VITE_ROUTE_ENV_ACTION: FileAction = {
  path: ".env",
  type: "modify",
  content: VITE_ROUTE_VARS,
  description: "Add sign-in/sign-up route env vars",
};
