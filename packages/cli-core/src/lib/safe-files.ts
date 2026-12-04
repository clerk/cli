/**
 * The file primitives native Apple setup's safety checks rely on: no-follow
 * reads with the file's identity (device and inode), symbolic-link
 * detection, exclusive creates, and hard links. Effect's `FileSystem` has no
 * counterpart for these, so they are their own platform service.
 *
 * Each primitive is one `node:fs` call (or one open file handle), and fails
 * with the `errno` code `node:fs` reported, so the file steps built on them
 * (`commands/init/ios/files.ts`) keep their exact semantics. Command tests
 * script symlinks, identity changes, and failures through the fake platform.
 */

import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { Context, Effect, Layer, Predicate, Schema } from "effect";

/**
 * A primitive failed. `code` is the `errno` code (`ENOENT`, `EEXIST`,
 * `ELOOP`, …) and `cause` exactly what `node:fs` threw, so callers can
 * report it unchanged. Like `WebSocketError` in `lib/websocket.ts`, it stays
 * with its service rather than in `lib/errors.ts`: it never reaches the
 * handler, because the file steps in `commands/init/ios/files.ts` map it
 * into `InitStepError`.
 */
export class SafeFilesError extends Schema.TaggedError<SafeFilesError>()("SafeFilesError", {
  code: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {}

/**
 * A regular file read without following a symbolic link.
 */
export interface NoFollowFile {
  readonly bytes: Uint8Array;
  /** The permission bits (`mode & 0o777`). */
  readonly mode: number;
  readonly device: number;
  readonly inode: number;
}

/**
 * A folder entry, typed without following a symbolic link.
 */
export interface DirectoryEntry {
  readonly name: string;
  readonly directory: boolean;
}

/**
 * What a path itself is, without following a symbolic link.
 */
export interface PathInfo {
  readonly directory: boolean;
  readonly symbolicLink: boolean;
}

export class SafeFiles extends Context.Service<
  SafeFiles,
  {
    /** The canonical path, with every symbolic link resolved. */
    realPath(path: string): Effect.Effect<string, SafeFilesError>;
    /** Whether `path` itself is a symbolic link (`lstat`); a missing path fails. */
    isSymbolicLink(path: string): Effect.Effect<boolean, SafeFilesError>;
    /** What `path` itself is (`lstat`), even a folder it can't list; a missing path fails. */
    stat(path: string): Effect.Effect<PathInfo, SafeFilesError>;
    /**
     * Read a regular file of at most `maxSize` bytes, refusing a symbolic link
     * (`O_NOFOLLOW`, which fails with `ELOOP`). `undefined` when `path` is not
     * a regular file or is larger than `maxSize`.
     */
    readNoFollow(
      path: string,
      maxSize: number,
    ): Effect.Effect<NoFollowFile | undefined, SafeFilesError>;
    /**
     * Create `path` exclusively (`wx`) and write and sync `content`. With a
     * `mode`, the file gets exactly those permission bits; without one it gets
     * `0o644` less the umask. A failed write removes the file it created.
     */
    writeExclusive(
      path: string,
      content: string,
      mode?: number,
    ): Effect.Effect<void, SafeFilesError>;
    /** Hard-link `newPath` to `existingPath`; fails if `newPath` exists. */
    link(existingPath: string, newPath: string): Effect.Effect<void, SafeFilesError>;
    rename(oldPath: string, newPath: string): Effect.Effect<void, SafeFilesError>;
    /** Remove a file or symbolic link. */
    unlink(path: string): Effect.Effect<void, SafeFilesError>;
    /** Create `path` and any missing parents. */
    makeDirectory(path: string): Effect.Effect<void, SafeFilesError>;
    /** Remove an empty folder; a folder with entries fails. */
    removeDirectory(path: string): Effect.Effect<void, SafeFilesError>;
    /**
     * The entries of a folder. `directory` is whether the entry itself is a
     * folder: a symbolic link to one is not.
     */
    readDirectory(path: string): Effect.Effect<ReadonlyArray<DirectoryEntry>, SafeFilesError>;
  }
>()("clerk-cli/lib/SafeFiles") {
  static readonly layer: Layer.Layer<SafeFiles> = Layer.sync(SafeFiles, () =>
    SafeFiles.of(liveSafeFiles),
  );
}

const errnoCode = (cause: unknown): string | undefined =>
  Predicate.hasProperty(cause, "code") && Predicate.isString(cause.code) ? cause.code : undefined;

const failed = (cause: unknown) => new SafeFilesError({ code: errnoCode(cause), cause });

const call = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: failed });

async function readNoFollow(path: string, maxSize: number): Promise<NoFollowFile | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxSize) return undefined;
    return {
      bytes: await handle.readFile(),
      mode: info.mode & 0o777,
      device: info.dev,
      inode: info.ino,
    };
  } finally {
    await handle.close();
  }
}

async function writeExclusive(path: string, content: string, mode?: number): Promise<void> {
  const handle = await open(path, "wx", mode ?? 0o644);
  try {
    if (mode !== undefined) await handle.chmod(mode);
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    // This call created the file, so a partial copy is safe to remove.
    await handle.close();
    await unlink(path).catch(() => {});
    throw error;
  }
  await handle.close();
}

/**
 * The primitives over the real disk, which {@link SafeFiles.layer} serves.
 * Exported so command tests can hand it to the fake platform alongside a
 * real `FileSystem`, running native Apple setup on the real disk
 * (`runNativeExit` with `onHost`).
 */
export const liveSafeFiles: SafeFiles["Service"] = {
  realPath: (path) => call(async () => realpath(path)),
  isSymbolicLink: (path) => call(async () => (await lstat(path)).isSymbolicLink()),
  stat: (path) =>
    call(async () => {
      const info = await lstat(path);
      return { directory: info.isDirectory(), symbolicLink: info.isSymbolicLink() };
    }),
  readNoFollow: (path, maxSize) => call(async () => readNoFollow(path, maxSize)),
  writeExclusive: (path, content, mode) => call(async () => writeExclusive(path, content, mode)),
  link: (existingPath, newPath) => call(async () => link(existingPath, newPath)),
  rename: (oldPath, newPath) => call(async () => rename(oldPath, newPath)),
  unlink: (path) => call(async () => unlink(path)),
  makeDirectory: (path) => call(async () => void (await mkdir(path, { recursive: true }))),
  removeDirectory: (path) => call(async () => rmdir(path)),
  readDirectory: (path) =>
    call(async () =>
      (await readdir(path, { withFileTypes: true })).map((entry) => ({
        name: entry.name,
        directory: entry.isDirectory(),
      })),
    ),
};
