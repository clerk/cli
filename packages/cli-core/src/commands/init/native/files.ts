// The file steps native setup reads and writes the project through: the symlink
// checks, O_NOFOLLOW reads, inode identity, and hard-link creates run on the
// SafeFiles platform service. A setup condition fails with the engine's tagged
// setup error; a file system failure fails with InitStepError carrying exactly
// what node:fs threw.
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { Effect, Exit } from "effect";
import { InitStepError } from "../../../lib/errors.ts";
import { SafeFiles, SafeFilesError } from "../../../lib/safe-files.ts";
import type { NativeSetupError, SetupErrorFactory } from "./types.ts";

export interface FileSnapshot {
  path: string;
  source: string;
  mode: number;
  device: number;
  inode: number;
}

export type FileStepError<E extends NativeSetupError = NativeSetupError> = E | InitStepError;

/**
 * A file step run on SafeFiles, before {@link safeFilesAsInitStepError} maps
 * its SafeFiles failures.
 */
type SafeFileStep<A, E extends NativeSetupError> = Effect.fn.Return<
  A,
  FileStepError<E> | SafeFilesError,
  SafeFiles
>;

/** Map a SafeFiles failure into an InitStepError carrying exactly what node:fs threw. */
export const safeFilesAsInitStepError = <A, E, R>(
  step: Effect.Effect<A, E | SafeFilesError, R>,
): Effect.Effect<A, Exclude<E, SafeFilesError> | InitStepError, R> =>
  Effect.mapError(step, (error) =>
    error instanceof SafeFilesError
      ? new InitStepError({ cause: error.cause })
      : (error as Exclude<E, SafeFilesError>),
  );

const missing = (error: SafeFilesError) => error.code === "ENOENT";

export interface AppliedFile {
  before?: FileSnapshot;
  after: FileSnapshot;
}

/**
 * The file operations native setup shares: snapshots that detect edits made
 * since a preview, exclusive creates, backed-up replacements, and rollback of
 * earlier writes. Each engine binds the set to its own error factory so a
 * refusal carries that platform's error code.
 */
export function fileOperations<E extends NativeSetupError>(setupError: SetupErrorFactory<E>) {
  /**
   * The absolute path of `path` inside `root`, refusing paths that escape it
   * or pass through a symbolic link. With `allowMissing`, a path whose tail
   * doesn't exist yet (a new file, perhaps in new folders) is accepted.
   */
  const containedPath = Effect.fn("native.containedPath")(function* (
    root: string,
    path: string,
    allowMissing = false,
  ): SafeFileStep<string, E> {
    const files = yield* SafeFiles;
    const base = yield* files.realPath(root);
    const destination = resolve(base, path);
    const rel = relative(base, destination);
    if (!rel || isAbsolute(rel) || rel.split(sep).includes(".."))
      return yield* Effect.fail(setupError("Path is outside the selected project root."));
    let cursor = base;
    for (const part of rel.split(sep)) {
      cursor = join(cursor, part);
      const symlink = yield* files
        .isSymbolicLink(cursor)
        .pipe(
          Effect.catch((error) =>
            allowMissing && missing(error) ? Effect.succeed(undefined) : Effect.fail(error),
          ),
        );
      // Nothing below a missing folder can be a link.
      if (symlink === undefined) break;
      if (symlink)
        return yield* Effect.fail(setupError("Symbolic links require manual project setup."));
    }
    return destination;
  }, safeFilesAsInitStepError);

  const assertAbsent = Effect.fn("native.assertAbsent")(function* (
    root: string,
    path: string,
  ): SafeFileStep<string, E> {
    const files = yield* SafeFiles;
    const destination = yield* containedPath(root, path, true);
    const present = yield* files.isSymbolicLink(destination).pipe(
      Effect.as(true),
      Effect.catch((error) => (missing(error) ? Effect.succeed(false) : Effect.fail(error))),
    );
    if (present)
      return yield* Effect.fail(
        setupError("A planned new file already exists. Review a fresh setup plan.", true),
      );
    return destination;
  }, safeFilesAsInitStepError);

  const createFile = Effect.fn("native.createFile")(function* (
    root: string,
    path: string,
    content: string,
  ): SafeFileStep<void, E> {
    const files = yield* SafeFiles;
    const destination = yield* assertAbsent(root, path);
    yield* files.makeDirectory(dirname(destination));
    const candidate = `${destination}.clerk-${randomUUID()}.tmp`;
    // A failed write removes the candidate itself.
    yield* files.writeExclusive(candidate, content);
    const linked = yield* Effect.exit(
      Effect.andThen(assertAbsent(root, path), files.link(candidate, destination)),
    );
    yield* files.unlink(candidate);
    return yield* linked;
  }, safeFilesAsInitStepError);

  const snapshotFile = Effect.fn("native.snapshotFile")(function* (
    root: string,
    path: string,
  ): SafeFileStep<FileSnapshot, E> {
    const files = yield* SafeFiles;
    const destination = yield* containedPath(root, path);
    const file = yield* files.readNoFollow(destination, 15_000_000);
    if (!file)
      return yield* Effect.fail(setupError("Project document is not a supported regular file."));
    const source = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(file.bytes),
      catch: (cause) => new InitStepError({ cause }),
    });
    return { path, source, mode: file.mode, device: file.device, inode: file.inode };
  }, safeFilesAsInitStepError);

  const assertUnchanged = Effect.fn("native.assertUnchanged")(function* (
    root: string,
    snapshot: FileSnapshot,
  ) {
    const current = yield* snapshotFile(root, snapshot.path);
    if (
      current.source !== snapshot.source ||
      current.mode !== snapshot.mode ||
      current.device !== snapshot.device ||
      current.inode !== snapshot.inode
    ) {
      return yield* Effect.fail(
        setupError("The project changed after its preview. Review a fresh plan.", true),
      );
    }
  });

  /** Removes the backup folders when they hold nothing, so setup leaves no empty folders behind. */
  const removeEmptyBackupFolders = Effect.fn("native.removeEmptyBackupFolders")(function* (
    root: string,
  ) {
    const files = yield* SafeFiles;
    for (const dir of [join(root, ".clerk", "backups"), join(root, ".clerk")])
      yield* Effect.ignore(files.removeDirectory(dir));
  });

  /** Removes a backup Git can restore instead, by its path relative to `root`. */
  const removeBackup = Effect.fn("native.removeBackup")(function* (root: string, backup: string) {
    const files = yield* SafeFiles;
    yield* files.unlink(join(root, backup));
  }, safeFilesAsInitStepError);

  const replaceProject = Effect.fn("native.replaceProject")(function* (
    root: string,
    snapshot: FileSnapshot,
    content: string,
    backup = true,
  ): SafeFileStep<string | undefined, E> {
    const files = yield* SafeFiles;
    yield* assertUnchanged(root, snapshot);
    if (content === snapshot.source) return undefined;
    const destination = yield* containedPath(root, snapshot.path);
    const suffix = randomUUID();
    // Outside the app's folders: Xcode 16+ adds every file in a synchronized folder to
    // the target, and Gradle source sets pick up every file under src/, so a backup
    // beside the file would be bundled or compiled.
    const backupPath = join(
      yield* files.realPath(root),
      ".clerk",
      "backups",
      `${snapshot.path.split(/[\\/]/).join("--")}.clerk-backup-${suffix}`,
    );
    if (backup) yield* files.makeDirectory(dirname(backupPath));
    const candidate = join(dirname(destination), `.clerk-project-${suffix}.tmp`);
    if (backup)
      yield* files
        .writeExclusive(backupPath, snapshot.source, snapshot.mode)
        .pipe(Effect.tapError(() => removeEmptyBackupFolders(root)));
    const replaced = yield* Effect.exit(
      Effect.gen(function* () {
        yield* files.writeExclusive(candidate, content, snapshot.mode);
        yield* assertUnchanged(root, snapshot);
        yield* files.rename(candidate, destination);
      }).pipe(
        // The original was never replaced, so its backup would only be an unreported copy.
        Effect.tapError(() =>
          backup
            ? Effect.andThen(
                Effect.ignore(files.unlink(backupPath)),
                removeEmptyBackupFolders(root),
              )
            : Effect.void,
        ),
      ),
    );
    yield* files
      .unlink(candidate)
      .pipe(Effect.catch((error) => (missing(error) ? Effect.void : Effect.fail(error))));
    yield* replaced;
    return backup ? relative(yield* files.realPath(root), backupPath) : undefined;
  }, safeFilesAsInitStepError);

  // Recover ordinary in-process write failures, without replacing subsequent edits.
  // The original backups remain available. This is not crash recovery.
  const rollbackFiles = Effect.fn("native.rollbackFiles")(function* (
    root: string,
    files: AppliedFile[],
  ) {
    const safeFiles = yield* SafeFiles;
    const restored: string[] = [],
      needsReview: string[] = [];
    for (const { before, after } of [...files].reverse()) {
      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          yield* assertUnchanged(root, after);
          if (before) yield* replaceProject(root, after, before.source, false);
          else yield* safeFiles.unlink(yield* containedPath(root, after.path));
        }),
      );
      (Exit.isSuccess(exit) ? restored : needsReview).push(after.path);
    }
    return { restored, needsReview };
  });

  return {
    containedPath,
    assertAbsent,
    createFile,
    snapshotFile,
    assertUnchanged,
    removeEmptyBackupFolders,
    removeBackup,
    replaceProject,
    rollbackFiles,
  };
}
