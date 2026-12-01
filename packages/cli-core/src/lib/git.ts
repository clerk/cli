/**
 * Effect counterpart to the repository lookups and `.gitignore` writer in
 * `git.ts`, running `git` through the platform process spawner.
 *
 * Lookups are cached per directory for the life of the layer, which is one
 * command run, so `--verbose` shows the `git:` line once per directory like
 * the legacy module-level cache does.
 */

import { join, resolve } from "node:path";
import { Context, Effect, FileSystem, Layer, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ProjectFileError } from "./errors.ts";
import { normalizeGitRemoteUrl } from "../startup/git.ts";
import { Log } from "./log.ts";

/**
 * Variables that select a repository, index, or worktree regardless of `cwd`.
 * Inherited from a hook of another repository, they would make a per-file
 * check read that repository instead of the project's, so those checks unset
 * them.
 */
export const REPOSITORY_SELECTING_GIT_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
] as const;

const ownRepository: Record<string, undefined> = Object.fromEntries(
  REPOSITORY_SELECTING_GIT_VARS.map((name) => [name, undefined]),
);

/**
 * Reduces a root-level ignore pattern to its bare path so equivalent spellings
 * compare equal: `/.clerk/`, `.clerk/`, `/.clerk`, `.clerk`, and `.clerk/*`
 * all become `.clerk`.
 */
const normalizeGitignorePattern = (pattern: string) =>
  pattern.replace(/^\//, "").replace(/\/\*{0,2}$/, "");

/**
 * Whether the `.gitignore` `content` already ignores `entry`, through it or an
 * equivalent root-level pattern.
 */
function isIgnored(content: string, entry: string): boolean {
  const target = normalizeGitignorePattern(entry);
  // Git strips a trailing CR and trailing spaces, but keeps tabs and leading
  // whitespace. The last matching rule wins, so a later `!.clerk/` re-includes
  // the folder.
  let listed = false;
  for (const line of content.split("\n").map((l) => l.replace(/\r$/, "").replace(/ +$/, ""))) {
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    const pattern = negated ? line.slice(1) : line;
    if (normalizeGitignorePattern(pattern) === target) listed = !negated;
  }
  return listed;
}

interface GitRepoInfo {
  readonly toplevel: string;
  readonly commonDir: string;
  readonly normalizedRemote: Option.Option<string>;
}

/**
 * The git repository a directory belongs to. A directory outside a
 * repository, or a missing `git`, reads as `None`.
 */
export class Git extends Context.Service<Git>()("clerk-cli/lib/Git", {
  make: Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const log = yield* Log;
    const cache = new Map<string, Option.Option<GitRepoInfo>>();

    // `None` when the process could not be spawned at all.
    const git = (
      cwd: string,
      args: ReadonlyArray<string>,
      options: { readonly env?: Record<string, string | undefined> } = {},
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make("git", args, {
              cwd,
              stderr: "ignore",
              ...(options.env && { env: options.env, extendEnv: true }),
            }),
          );
          const [stdout, exitCode] = yield* Effect.all(
            [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
            { concurrency: "unbounded" },
          );
          return { stdout, exitCode };
        }),
      ).pipe(Effect.option);

    const lookup = Effect.fn("Git.lookup")(function* (cwd: string) {
      const revParse = yield* git(cwd, ["rev-parse", "--show-toplevel", "--git-common-dir"]);
      if (Option.isNone(revParse)) {
        // Directory doesn't exist or other error (e.g., ENOENT)
        yield* log.debug(`git: rev-parse threw (cwd=${cwd})`);
        return Option.none<GitRepoInfo>();
      }
      if (revParse.value.exitCode !== 0) {
        yield* log.debug("git: not a git repository (git rev-parse failed)");
        return Option.none<GitRepoInfo>();
      }

      const [toplevel, commonDir] = revParse.value.stdout.trim().split("\n");
      if (!toplevel || !commonDir) {
        yield* log.debug("git: rev-parse returned no toplevel/commonDir");
        return Option.none<GitRepoInfo>();
      }

      const remote = yield* git(cwd, ["remote", "get-url", "origin"]);
      const rawRemote = Option.flatMap(remote, ({ exitCode, stdout }) =>
        exitCode === 0 ? Option.some(stdout.trim()) : Option.none(),
      ).pipe(Option.filter((value) => value !== ""));

      const info: GitRepoInfo = {
        toplevel,
        commonDir: resolve(toplevel, commonDir),
        normalizedRemote: Option.map(rawRemote, normalizeGitRemoteUrl),
      };
      yield* log.debug(
        `git: toplevel=${info.toplevel}, commonDir=${info.commonDir}, remote=${Option.getOrElse(info.normalizedRemote, () => "<none>")}`,
      );
      return Option.some(info);
    });

    const repoInfo = Effect.fnUntraced(function* (cwd: string) {
      const cached = cache.get(cwd);
      if (cached) return cached;
      const info = yield* lookup(cwd);
      cache.set(cwd, info);
      return info;
    });

    const ensureGitignoreEntry = Effect.fn("Git.ensureGitignoreEntry")(function* (
      cwd: string,
      entry: string,
    ) {
      const path = join(cwd, ".gitignore");
      const written = yield* Effect.gen(function* () {
        const content = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
        if (isIgnored(content, entry)) return false;
        const separator = content && !content.endsWith("\n") ? "\n" : "";
        yield* fs.writeFileString(path, `${content}${separator}${entry}\n`);
        return true;
      }).pipe(Effect.mapError((cause) => new ProjectFileError({ path, cause })));
      if (written) yield* log.debug(`git: added ${entry} to .gitignore`);
    });

    return {
      /**
       * The top-level directory of the working tree.
       */
      repoRoot: (cwd: string) =>
        Effect.map(
          repoInfo(cwd),
          Option.map((info) => info.toplevel),
        ),
      /**
       * The repository's common directory, shared by all of its worktrees.
       */
      repoIdentifier: (cwd: string) =>
        Effect.map(
          repoInfo(cwd),
          Option.map((info) => info.commonDir),
        ),
      /**
       * The `origin` remote, normalized with `normalizeGitRemoteUrl`.
       */
      normalizedRemote: (cwd: string) =>
        Effect.map(
          repoInfo(cwd),
          Option.flatMap((info) => info.normalizedRemote),
        ),
      /**
       * Add `entry` to the `.gitignore` in `cwd` unless it, or an equivalent
       * pattern such as `/.clerk/` for `.clerk/`, is already listed.
       *
       * The CLI writes files into a user's repository that must not be
       * committed, such as the keyless breadcrumb. Creating one without this
       * is how a live credential ends up in a tracked file.
       */
      ensureGitignoreEntry,
      /**
       * Whether `git status --porcelain` lists anything in `cwd`. Reads as
       * false when git can't run there.
       */
      hasUncommittedChanges: (cwd: string) =>
        Effect.map(git(cwd, ["status", "--porcelain"]), (status) =>
          Option.exists(status, ({ stdout }) => stdout.trim().length > 0),
        ),
      /**
       * Whether `path` (relative to `cwd`) has uncommitted changes, read
       * literally rather than as a pathspec pattern. `unknown` when git can't
       * run, `cwd` isn't a repository, or `git status` fails or times out:
       * nothing may then treat the file as clean.
       */
      fileStatus: (cwd: string, path: string) =>
        Effect.map(
          git(cwd, ["--literal-pathspecs", "status", "--porcelain", "--", path], {
            env: ownRepository,
          }).pipe(Effect.timeoutOption("5 seconds"), Effect.map(Option.flatten)),
          (status): "clean" | "dirty" | "unknown" =>
            Option.match(status, {
              onNone: () => "unknown",
              onSome: ({ stdout, exitCode }) =>
                exitCode !== 0 ? "unknown" : stdout.trim().length > 0 ? "dirty" : "clean",
            }),
        ),
      /**
       * Whether git tracks `path` (relative to `cwd`) as a normal entry, so
       * it can restore it. Untracked, ignored, and non-repository files read
       * as false, and so do entries whose edits `git status` hides
       * (assume-unchanged, skip-worktree), since restoring those would drop
       * the edits.
       */
      tracks: (cwd: string, path: string) =>
        Effect.map(
          git(cwd, ["--literal-pathspecs", "ls-files", "-v", "--error-unmatch", "--", path], {
            env: ownRepository,
          }).pipe(Effect.timeoutOption("5 seconds"), Effect.map(Option.flatten)),
          (result) =>
            Option.exists(
              result,
              ({ exitCode, stdout }) => exitCode === 0 && stdout.startsWith("H "),
            ),
        ),
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<
    Git,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Log
  > = Layer.effect(this, this.make);
}
