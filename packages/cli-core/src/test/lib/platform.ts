/**
 * A fake platform for running command programs through the real
 * `makeMainLayer` service graph without a network, disk, keyring, child
 * process, listening socket, terminal prompt, or wall clock.
 */

import { posix } from "node:path";
import {
  ByteSize,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  PlatformError,
  Redacted,
  type Scope,
  Result,
  Sink,
  Stdio,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
  HttpEffect,
  HttpServer,
  type HttpServerRequest,
} from "effect/http";
import { NetAddress } from "effect/net";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { dashboardClaimUrl, dashboardInstanceUrl } from "../../startup/environment.ts";
import { Environment, envConfigProvider } from "../../lib/environment.ts";
import { UserAbortError } from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import type { ApiFailure, Failure } from "../../startup/failure.ts";
import type { HostStateProbeResult } from "../../startup/host-execution.ts";
import { HttpServerFactory } from "../../lib/http-server.ts";
import { RunningBinary } from "../../lib/installer.ts";
import { Keychain, type KeyringBinding } from "../../lib/keychain.ts";
import { Log } from "../../lib/log.ts";
import {
  type EditorOptions,
  type MultiselectOptions,
  Prompts,
  type SelectChoice,
  type SelectOptions,
  type TerminalSearchOptions,
  type TextOptions,
} from "../../lib/prompts.ts";
import type { PlatformServices } from "../../lib/runtime.ts";
import { SafeFiles, SafeFilesError } from "../../lib/safe-files.ts";
import { makeWebSocketConnection, WebSocketClient, WebSocketError } from "../../lib/websocket.ts";
import { fakeHostCapability } from "./host-capability.ts";

/**
 * A request the fake HTTP client received.
 */
export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  /** The `redirect` mode a `FetchHttpClient.RequestInit` asked for, when one did. */
  readonly redirect?: RequestRedirect;
}

/**
 * A scripted child-process outcome.
 */
export interface ProcessResult {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  /** The binary is not on PATH: the spawn itself fails with `NotFound`. */
  readonly notFound?: boolean;
  /** The process never exits on its own; it runs until it is killed. */
  readonly hang?: boolean;
}

/**
 * A child process the fake spawner was asked to run.
 */
export interface SpawnedCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The working directory, when the spawn set one. */
  readonly cwd?: string;
  /** Text piped to stdin, when the process was given a stdin stream. */
  readonly stdin?: string;
  /** The environment variables the spawn set, when it set any. */
  readonly env?: Record<string, string | undefined>;
}

/**
 * A socket opened through the fake WebSocket client, scripted from the
 * server's side.
 */
export interface FakeWebSocket {
  readonly url: string;
  /** Text frames the CLI sent while the socket was open. */
  readonly sent: string[];
  /** Pings the CLI sent. */
  pings: number;
  /** Makes every ping fail, as writing to a dead link would. */
  pingFails: boolean;
  /** The code the CLI closed with (`null` for none), once it has. */
  closedByClient: number | null | undefined;
  /** Whether the socket has closed, from either side. */
  readonly isClosed: boolean;
  /** Deliver a text frame from the server. */
  receive(data: string): void;
  /** Close the socket from the server's side. */
  close(code: number, reason?: string): void;
}

/**
 * A server started through the fake HTTP server factory.
 */
export interface FakeServer {
  readonly hostname: string;
  readonly port: number;
  /** Set once the server's scope has closed. */
  stopped: boolean;
}

export interface FakePlatformOptions {
  /** Environment variables, read through Effect `Config`. */
  readonly env?: Record<string, string>;
  /** File contents keyed by absolute path. */
  readonly files?: Record<string, string>;
  /** Keyring passwords keyed by `<service>/<account>`. */
  readonly keychain?: Record<string, string>;
  /**
   * Canned response for each HTTP request; unmatched requests get a 404. A
   * throw fails the request as a failed connection would.
   */
  readonly respond?: (
    request: RecordedRequest,
  ) => Response | Promise<Response | undefined> | undefined;
  /**
   * Outcome for each spawned process, possibly decided asynchronously;
   * unmatched commands exit 0 silently.
   */
  readonly spawn?: (
    command: SpawnedCommand,
  ) => ProcessResult | Promise<ProcessResult | undefined> | undefined;
  /** Answers to `Prompts.confirm`, consumed in order. */
  readonly confirms?: ReadonlyArray<boolean>;
  /** Answers `Prompts.confirm` instead of `confirms`, e.g. from a harness queue. */
  readonly confirm?: (message: string) => Promise<boolean>;
  /**
   * Values `Prompts.select` picks, consumed in order. Each must be the value
   * of one of the prompt's choices.
   */
  readonly selects?: ReadonlyArray<unknown>;
  /**
   * Answers `Prompts.select` instead of `selects`, e.g. from a harness queue.
   * Rejecting with the legacy `UserAbortError` cancels the prompt.
   */
  readonly select?: (options: SelectOptions<unknown>) => Promise<unknown>;
  /**
   * Answers `Prompts.search`. Unset, a search is answered like a select over
   * the choices its source gives before any typing.
   */
  readonly search?: (options: TerminalSearchOptions<unknown>) => Promise<unknown>;
  /** Answers to `Prompts.multiselect`, consumed in order. */
  readonly multiselects?: ReadonlyArray<ReadonlyArray<unknown>>;
  /** Answers `Prompts.multiselect` instead of `multiselects`, e.g. from a harness queue. */
  readonly multiselect?: (options: MultiselectOptions<unknown>) => Promise<ReadonlyArray<unknown>>;
  /** Answers `Prompts.editor` in place of running `$EDITOR`, e.g. from a harness queue. */
  readonly editor?: (options: EditorOptions) => Promise<string>;
  /** Answers to `Prompts.text`, consumed in order. */
  readonly texts?: ReadonlyArray<string>;
  /**
   * Messages of `Prompts.text` questions asked alongside other work that may
   * finish first and interrupt them, such as login's paste-back prompt. With
   * no `texts` left, one stays open until interrupted, as a prompt nobody
   * types into would; any other unscripted text prompt fails the test.
   */
  readonly racedTexts?: ReadonlyArray<string>;
  /** Answers `Prompts.text` instead of `texts`, e.g. from a harness queue. */
  readonly text?: (options: TextOptions, signal: AbortSignal) => Promise<string>;
  /** Answers to `Prompts.password`, consumed in order. */
  readonly passwords?: ReadonlyArray<string>;
  /** Answers `Prompts.password` instead of `passwords`, e.g. from a harness queue. */
  readonly password?: (options: TextOptions) => Promise<string>;
  /** Whether stdin is a terminal; defaults to true. */
  readonly stdinIsTerminal?: boolean;
  /** Paths whose reads fail, as a file the CLI may not open would. */
  readonly unreadable?: ReadonlyArray<string>;
  /** A FileSystem to use instead of the in-memory one over `files`. */
  readonly fileSystem?: FileSystem.FileSystem;
  /**
   * A SafeFiles to use instead of the in-memory one over `files`, such as
   * `liveSafeFiles` alongside a real `fileSystem`.
   */
  readonly safeFiles?: SafeFiles["Service"];
  /** Paths in `files` that `SafeFiles` reports as symbolic links. */
  readonly symlinks?: ReadonlyArray<string>;
  /** Symbolic links the in-memory FileSystem follows, from path to target. */
  readonly links?: Readonly<Record<string, string>>;
  /** Permission bits of paths in `files`, as the in-memory FileSystem's `stat` reports them. */
  readonly modes?: Readonly<Record<string, number>>;
  /**
   * The `errno` code (`EEXIST`, `ENOSPC`, …) a `SafeFiles` call fails with
   * before it runs; it runs normally when this answers undefined.
   */
  readonly safeFilesFailure?: (call: SafeFilesCall) => string | undefined;
  /**
   * Sees every `SafeFiles` call before it runs, to change the project
   * mid-setup (for example, replace a file between its read and its write).
   */
  readonly onSafeFilesCall?: (call: SafeFilesCall, controls: SafeFilesControls) => void;
  /** Thrown by every server start, as a refused loopback bind would. */
  readonly listenError?: Error;
  /** Servers bind this Unix socket path instead of an IP and port. */
  readonly listenUnixPath?: string;
  /** No keyring is available, so credentials fall back to the file. */
  readonly keychainUnavailable?: boolean;
  /**
   * Paths whose writes fail, as a read-only file would. A folder here is
   * read-only: creating, renaming, or removing an entry directly inside it
   * fails, while its existing files stay writable.
   */
  readonly unwritable?: ReadonlyArray<string>;
  /** Paths in `files` with an execute bit. */
  readonly executables?: ReadonlyArray<string>;
  /** The running binary; a release build at `/usr/local/bin/clerk` unless overridden. */
  readonly binary?: Partial<(typeof RunningBinary)["Service"]>;
  /** Everything piped to stdin; empty when unset. */
  readonly stdin?: string;
  /**
   * Whether WebSocket connection `attempt` (0-based) to `url` opens; every
   * socket opens when unset. A refused one fails as an unreachable host would;
   * a `"pending"` one is dialled (it appears in `webSockets`) but never opens,
   * and an interrupted dial closes it, as the live client does.
   */
  readonly webSocketOpens?: (url: string, attempt: number) => boolean | "pending";
  /** What the agent-mode host state probe finds; writable when unset. */
  readonly hostStateProbe?: HostStateProbeResult;
  /** Whether the host can drive Xcode for native Apple setup; it can't when unset. */
  readonly xcode?: boolean;
}

const PORT = 49_152;

const notFound = (method: string, path: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
  });

const permissionDenied = (method: string, path: string) =>
  PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
  });

/**
 * A FileSystem over `files`, keyed by path. Writes, renames, and removals
 * update the map, and scoped temp files are created under `/tmp`. Directories
 * exist implicitly as the ancestors of the files. `links` are symbolic links
 * (path to target) that reads, writes, `stat`, and `realPath` follow, as
 * `open` does; `rename`, `remove`, and `readLink` act on a link itself, as
 * their system calls do, so renaming a file onto a link replaces the link.
 * A relative link target is resolved from the link's folder, as the kernel
 * does. Every other path is its own real path. `modes` holds permission bits
 * set with `chmod`, given as `mode` to the write that creates a file (less a
 * 0o022 umask), or seeded by a test; a file without one is 0o644, or 0o755
 * among `executables`. Writes keep a file's mode and `rename` carries it.
 * `unwritable` holds read-only files and folders: a folder there refuses new,
 * renamed, and removed entries, as a folder without write permission does.
 */
export function inMemoryFileSystem(
  files: Record<string, string>,
  unreadable: ReadonlyArray<string> = [],
  unwritable: ReadonlyArray<string> = [],
  executables: ReadonlyArray<string> = [],
  links: Record<string, string> = {},
  modes: Record<string, number> = {},
) {
  let tempFiles = 0;
  const isDirectory = (path: string) =>
    Object.keys(files).some((file) => file.startsWith(`${path}/`));
  // Follows every link on the way to `path`, as the kernel does.
  const resolved = (path: string, depth = 0): string => {
    if (depth > 40) return path;
    const parts = path.split("/");
    for (let index = 1; index <= parts.length; index++) {
      const link = parts.slice(0, index).join("/");
      const target = links[link];
      if (target !== undefined) {
        // A relative target names a path beside the link, not under the root.
        const base = target.startsWith("/") ? target : posix.join(posix.dirname(link), target);
        return resolved([base, ...parts.slice(index)].join("/"), depth + 1);
      }
    }
    return path;
  };
  // Follows the links among `path`'s folders but not its last part, as
  // `rename`, `unlink`, and `readlink` do.
  const resolvedParent = (path: string): string => {
    const slash = path.lastIndexOf("/");
    return slash <= 0 ? path : `${resolved(path.slice(0, slash))}${path.slice(slash)}`;
  };
  // Whether the folder holding the entry `linked` is read-only, so adding,
  // renaming, or removing that entry fails.
  const inUnwritableFolder = (linked: string) =>
    unwritable.includes(posix.dirname(linked)) ||
    unwritable.includes(posix.dirname(resolvedParent(linked)));

  return FileSystem.makeNoop({
    exists: (linked) =>
      Effect.sync(() => {
        const path = resolved(linked);
        return path in files || isDirectory(path);
      }),
    access: (linked, options) =>
      Effect.suspend(() => {
        const path = resolved(linked);
        if (!(path in files) && !isDirectory(path)) return Effect.fail(notFound("access", linked));
        if (options?.writable && (unwritable.includes(linked) || unwritable.includes(path))) {
          return Effect.fail(permissionDenied("access", linked));
        }
        return Effect.void;
      }),
    stat: (linked) =>
      Effect.suspend(() => {
        const path = resolved(linked);
        if (path in files) {
          return Effect.succeed(
            fileInfo(
              "File",
              modes[path] ?? (executables.includes(path) ? 0o755 : 0o644),
              new TextEncoder().encode(files[path]).length,
            ),
          );
        }
        if (isDirectory(path)) return Effect.succeed(fileInfo("Directory", 0o755));
        return Effect.fail(notFound("stat", linked));
      }),
    realPath: (linked) =>
      Effect.suspend(() => {
        const path = resolved(linked);
        return path in files || isDirectory(path)
          ? Effect.succeed(path)
          : Effect.fail(notFound("realPath", linked));
      }),
    readLink: (linked) =>
      Effect.suspend(() => {
        const target = links[resolvedParent(linked)];
        return target === undefined
          ? Effect.fail(notFound("readLink", linked))
          : Effect.succeed(target);
      }),
    readDirectory: (linked) =>
      Effect.suspend(() => {
        const path = resolved(linked);
        if (!isDirectory(path)) return Effect.fail(notFound("readDirectory", linked));
        const entries = Object.keys(files)
          .filter((file) => file.startsWith(`${path}/`))
          .map((file) => file.slice(path.length + 1).split("/")[0]!);
        const linksHere = Object.keys(links)
          .filter(
            (link) => link.startsWith(`${linked}/`) && !link.slice(linked.length + 1).includes("/"),
          )
          .map((link) => link.slice(linked.length + 1));
        return Effect.succeed([...new Set([...entries, ...linksHere])]);
      }),
    readFileString: (linked) =>
      Effect.suspend(() => {
        const path = resolved(linked);
        if (unreadable.includes(path)) {
          return Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "readFileString",
              pathOrDescriptor: path,
            }),
          );
        }
        const contents = files[path];
        return contents === undefined
          ? Effect.fail(notFound("readFileString", linked))
          : Effect.succeed(contents);
      }),
    makeDirectory: () => Effect.void,
    readFile: (linked) =>
      Effect.suspend(() => {
        const path = resolved(linked);
        if (unreadable.includes(path)) return Effect.fail(permissionDenied("readFile", path));
        const contents = files[path];
        return contents === undefined
          ? Effect.fail(notFound("readFile", linked))
          : Effect.succeed(new TextEncoder().encode(contents));
      }),
    // Honours the `a` (append) and `wx` (create exclusively) flags, and
    // `mode` when the write creates the file, as `open(2)` does.
    writeFileString: (linked, data, options) =>
      Effect.suspend(() => {
        const path = resolved(linked);
        const creates = !(path in files);
        if (
          unwritable.includes(linked) ||
          unwritable.includes(path) ||
          (creates && unwritable.includes(posix.dirname(path)))
        ) {
          return Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "writeFileString",
              pathOrDescriptor: linked,
            }),
          );
        }
        if (options?.flag === "wx" && (path in files || resolvedParent(linked) in links)) {
          return Effect.fail(
            PlatformError.systemError({
              _tag: "AlreadyExists",
              module: "FileSystem",
              method: "writeFileString",
              pathOrDescriptor: linked,
            }),
          );
        }
        files[path] = options?.flag === "a" ? `${files[path] ?? ""}${data}` : data;
        if (creates && options?.mode !== undefined) modes[path] = options.mode & ~0o022;
        return Effect.void;
      }),
    rename: (oldLinked, newLinked) =>
      Effect.suspend(() => {
        const oldPath = resolvedParent(oldLinked);
        const newPath = resolvedParent(newLinked);
        const link = links[oldPath];
        const contents = files[oldPath];
        if (link === undefined && contents === undefined) {
          return Effect.fail(notFound("rename", oldLinked));
        }
        if (
          unwritable.includes(newLinked) ||
          unwritable.includes(newPath) ||
          inUnwritableFolder(oldLinked) ||
          inUnwritableFolder(newLinked)
        ) {
          return Effect.fail(permissionDenied("rename", newLinked));
        }
        // The new name is replaced whatever it was, a link included.
        delete links[newPath];
        delete files[newPath];
        delete modes[newPath];
        if (link !== undefined) {
          delete links[oldPath];
          links[newPath] = link;
          return Effect.void;
        }
        delete files[oldPath];
        files[newPath] = contents!;
        if (oldPath in modes) {
          modes[newPath] = modes[oldPath]!;
          delete modes[oldPath];
        }
        return Effect.void;
      }),
    chmod: (linked, mode) =>
      Effect.suspend(() => {
        const path = resolved(linked);
        if (!(path in files) && !isDirectory(path)) return Effect.fail(notFound("chmod", linked));
        modes[path] = mode;
        return Effect.void;
      }),
    makeTempFileScoped: (options) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const path = `/tmp/${options?.prefix ?? ""}${tempFiles++}${options?.suffix ?? ""}`;
          files[path] = "";
          return path;
        }),
        (path) => Effect.sync(() => delete files[path]),
      ),
    remove: (linked, options) =>
      Effect.suspend(() => {
        const path = resolvedParent(linked);
        if ((path in links || path in files) && inUnwritableFolder(linked)) {
          return Effect.fail(permissionDenied("remove", linked));
        }
        if (path in links) {
          delete links[path];
          return Effect.void;
        }
        if (!(path in files)) {
          return options?.force ? Effect.void : Effect.fail(notFound("remove", linked));
        }
        delete files[path];
        delete modes[path];
        return Effect.void;
      }),
  });
}

const fileInfo = (type: FileSystem.File.Type, mode: number, size = 0): FileSystem.File.Info => ({
  type,
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 0n,
  ino: Option.none(),
  mode,
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(size),
  blksize: Option.none(),
  blocks: Option.none(),
});

/**
 * A call the fake {@link SafeFiles} received.
 */
export interface SafeFilesCall {
  readonly method: keyof SafeFiles["Service"];
  readonly path: string;
  /** The second path of `link` and `rename`. */
  readonly to?: string;
}

/**
 * Edits a test makes to the project from inside a {@link SafeFilesCall}, as
 * another process changing the disk mid-setup would.
 */
export interface SafeFilesControls {
  /**
   * Replace `path` with a new file (a new inode), keeping or changing its
   * contents, as an editor's atomic save does.
   */
  replace(path: string, contents?: string): void;
  /**
   * Make `path` a symbolic link. With a `target`, `realPath` resolves through
   * it and `readDirectory` lists the target folder's entries.
   */
  symlink(path: string, target?: string): void;
  /** Change a file's permission bits in place, keeping its identity. */
  chmod(path: string, mode: number): void;
}

interface FakeIdentity {
  readonly inode: number;
  mode: number;
}

const errno = (code: string, method: string, path: string) =>
  new SafeFilesError({
    code,
    cause: Object.assign(new Error(`${code}: fake ${method} '${path}'`), {
      code,
      syscall: method,
      path,
    }),
  });

/**
 * A {@link SafeFiles} over `files`, the same map the in-memory FileSystem
 * uses. Each file gets an inode the first time it is read and keeps it
 * across in-place writes; `replace`, `writeExclusive`, and `rename` give
 * new ones. Folders exist as the ancestors of files or once made. Paths in
 * `symlinks` are symbolic links: `isSymbolicLink` says so,
 * `readNoFollow` fails with `ELOOP`, and `readDirectory` never lists them as
 * folders. A link made with `controls.symlink` and a target is followed by
 * `realPath` and `readDirectory`. `failure` fails a call with its `errno`
 * code before it runs, and `onCall` sees every call first.
 */
export function inMemorySafeFiles(
  files: Record<string, string>,
  options: {
    readonly symlinks?: ReadonlyArray<string>;
    readonly executables?: ReadonlyArray<string>;
    readonly failure?: (call: SafeFilesCall) => string | undefined;
    readonly onCall?: (call: SafeFilesCall, controls: SafeFilesControls) => void;
  } = {},
) {
  const symlinks = new Set(options.symlinks);
  const targets = new Map<string, string>();
  const directories = new Set<string>();
  const identities = new Map<string, FakeIdentity>();
  const calls: SafeFilesCall[] = [];
  let inodes = 0;

  const freshIdentity = (path: string, mode?: number): FakeIdentity => {
    const identity = {
      inode: ++inodes,
      mode: mode ?? (options.executables?.includes(path) ? 0o755 : 0o644),
    };
    identities.set(path, identity);
    return identity;
  };
  const identityOf = (path: string) => identities.get(path) ?? freshIdentity(path);
  const isDirectory = (path: string) =>
    directories.has(path) ||
    [...Object.keys(files), ...directories].some((entry) => entry.startsWith(`${path}/`));
  const exists = (path: string) => path in files || symlinks.has(path) || isDirectory(path);
  // Follows every linked folder on the way to `path`, as the kernel does.
  const resolved = (path: string, depth = 0): string => {
    if (depth > 40) return fail("ELOOP", "realpath", path);
    const parts = path.split("/");
    for (let index = 1; index <= parts.length; index++) {
      const prefix = parts.slice(0, index).join("/");
      const target = targets.get(prefix);
      if (target !== undefined)
        return resolved([target, ...parts.slice(index)].join("/"), depth + 1);
    }
    return path;
  };

  const controls: SafeFilesControls = {
    replace: (path, contents) => {
      files[path] = contents ?? files[path] ?? "";
      freshIdentity(path, identities.get(path)?.mode);
    },
    symlink: (path, target) => {
      symlinks.add(path);
      if (target !== undefined) targets.set(path, target);
    },
    chmod: (path, mode) => {
      identityOf(path).mode = mode;
    },
  };

  // Records the call, runs the test's hook, then fails with a scripted code or runs `body`.
  const step =
    <A>(method: SafeFilesCall["method"], body: (path: string, to: string) => A) =>
    (path: string, to = ""): Effect.Effect<A, SafeFilesError> =>
      Effect.suspend(() => {
        const call: SafeFilesCall = to ? { method, path, to } : { method, path };
        calls.push(call);
        options.onCall?.(call, controls);
        const code = options.failure?.(call);
        if (code) return Effect.fail(errno(code, method, path));
        try {
          return Effect.succeed(body(path, to));
        } catch (error) {
          if (error instanceof SafeFilesError) return Effect.fail(error);
          throw error;
        }
      });
  const fail = (code: string, method: string, path: string): never => {
    throw errno(code, method, path);
  };

  const service = SafeFiles.of({
    realPath: step("realPath", (path) => {
      const real = resolved(path);
      return exists(real) ? real : fail("ENOENT", "realpath", path);
    }),
    isSymbolicLink: step("isSymbolicLink", (path) =>
      symlinks.has(path) ? true : exists(path) ? false : fail("ENOENT", "lstat", path),
    ),
    stat: step("stat", (path) =>
      symlinks.has(path)
        ? { directory: false, symbolicLink: true }
        : exists(path)
          ? { directory: isDirectory(path), symbolicLink: false }
          : fail("ENOENT", "lstat", path),
    ),
    readNoFollow: (path, maxSize) =>
      step("readNoFollow", () => {
        if (symlinks.has(path)) return fail("ELOOP", "open", path);
        const contents = files[path];
        if (contents === undefined)
          return isDirectory(path) ? undefined : fail("ENOENT", "open", path);
        const bytes = new TextEncoder().encode(contents);
        if (bytes.length > maxSize) return undefined;
        const { inode, mode } = identityOf(path);
        return { bytes, mode, device: 1, inode };
      })(path),
    writeExclusive: (path, content, mode) =>
      step("writeExclusive", () => {
        if (exists(path)) fail("EEXIST", "open", path);
        files[path] = content;
        freshIdentity(path, mode);
      })(path),
    link: step("link", (path, to) => {
      if (!(path in files)) fail("ENOENT", "link", path);
      if (exists(to)) fail("EEXIST", "link", to);
      files[to] = files[path]!;
      identities.set(to, identityOf(path));
    }),
    rename: step("rename", (path, to) => {
      if (!(path in files)) fail("ENOENT", "rename", path);
      files[to] = files[path]!;
      identities.set(to, identityOf(path));
      delete files[path];
      identities.delete(path);
    }),
    unlink: step("unlink", (path) => {
      if (symlinks.delete(path)) return;
      if (!(path in files)) fail(isDirectory(path) ? "EISDIR" : "ENOENT", "unlink", path);
      delete files[path];
      identities.delete(path);
    }),
    makeDirectory: step("makeDirectory", (path) => {
      if (path in files) fail("EEXIST", "mkdir", path);
      directories.add(path);
    }),
    removeDirectory: step("removeDirectory", (path) => {
      if (path in files) fail("ENOTDIR", "rmdir", path);
      if (!isDirectory(path)) fail("ENOENT", "rmdir", path);
      if ([...Object.keys(files), ...directories].some((entry) => entry.startsWith(`${path}/`)))
        fail("ENOTEMPTY", "rmdir", path);
      directories.delete(path);
    }),
    readDirectory: step("readDirectory", (path) => {
      const folder = resolved(path);
      if (folder in files) return fail("ENOTDIR", "scandir", path);
      if (!isDirectory(folder)) return fail("ENOENT", "scandir", path);
      const names = new Set(
        [...Object.keys(files), ...directories, ...symlinks]
          .filter((entry) => entry.startsWith(`${folder}/`))
          .map((entry) => entry.slice(folder.length + 1).split("/")[0]!),
      );
      return [...names].map((name) => {
        const entry = `${folder}/${name}`;
        return { name, directory: !symlinks.has(entry) && isDirectory(entry) };
      });
    }),
  });

  return { service, calls, controls };
}

/**
 * A keyring binding over `entries`, keyed by `<service>/<account>`.
 */
function inMemoryKeyring(entries: Record<string, string>): KeyringBinding {
  return {
    Entry: class {
      private readonly key: string;
      constructor(service: string, account: string) {
        this.key = `${service}/${account}`;
      }
      getPassword() {
        return entries[this.key] ?? null;
      }
      setPassword(password: string) {
        entries[this.key] = password;
      }
      deletePassword() {
        return delete entries[this.key];
      }
    },
  };
}

function recordingHttpClient(requests: RecordedRequest[], respond: FakePlatformOptions["respond"]) {
  return HttpClient.make((request, url, _signal, fiber) =>
    Effect.gen(function* () {
      const web = yield* Effect.orDie(HttpClientRequest.toWeb(request));
      const redirect = Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect;
      const recorded: RecordedRequest = {
        method: request.method,
        url: url.toString(),
        headers: request.headers,
        body: yield* Effect.promise(() => web.text()),
        ...(redirect ? { redirect } : {}),
      };
      requests.push(recorded);
      const response = yield* Effect.tryPromise({
        try: async () => (await respond?.(recorded)) ?? new Response("not found", { status: 404 }),
        catch: (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause }),
          }),
      });
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
}

/**
 * The text a command's stdin stream carries, `undefined` when stdin is not a
 * stream.
 */
function pipedStdin(command: ChildProcess.Command): Effect.Effect<string | undefined> {
  if (command._tag !== "StandardCommand") return Effect.succeed(undefined);
  const input = command.options.stdin;
  const stream = typeof input === "object" && "stream" in input ? input.stream : input;
  if (!Stream.isStream(stream)) return Effect.succeed(undefined);
  return Stream.mkString(Stream.decodeText(stream)).pipe(Effect.orDie);
}

/** A command word or env value as the process would see it, with a `Redacted` revealed. */
const unwrap = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

function scriptedSpawner(
  spawned: SpawnedCommand[],
  killed: SpawnedCommand[],
  script: FakePlatformOptions["spawn"],
) {
  const encoder = new TextEncoder();
  return ChildProcessSpawner.make((command) =>
    Effect.flatMap(pipedStdin(command), (stdin) => {
      if (command._tag !== "StandardCommand") {
        throw new Error("the fake spawner does not script pipelines");
      }
      const { cwd, env } = command.options;
      const call: SpawnedCommand = {
        command: command.command,
        args: command.args.map(unwrap),
        ...(cwd && { cwd }),
        ...(stdin !== undefined && { stdin }),
        ...(env && {
          env: Object.fromEntries(
            Object.entries(env).map(([k, v]) => [k, v === undefined ? v : unwrap(v)]),
          ),
        }),
      };
      spawned.push(call);
      const scripted = script?.(call);
      // A script that decides asynchronously is awaited; a synchronous one
      // keeps the spawn synchronous.
      const outcome: Effect.Effect<ProcessResult> =
        scripted instanceof Promise
          ? Effect.promise(async () => (await scripted) ?? {})
          : Effect.succeed(scripted ?? {});
      return Effect.map(outcome, (result) => ({ call, result }));
    }).pipe(
      Effect.flatMap(({ call, result }) => {
        if (result.notFound) {
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              pathOrDescriptor: call.command,
            }),
          );
        }
        const stdout = Stream.make(encoder.encode(result.stdout ?? ""));
        const stderr = Stream.make(encoder.encode(result.stderr ?? ""));
        const handle = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(spawned.length),
          exitCode: result.hang
            ? Effect.never
            : Effect.succeed(ChildProcessSpawner.ExitCode(result.exitCode ?? 0)),
          isRunning: Effect.succeed(result.hang === true),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout,
          stderr,
          all: Stream.concat(stdout, stderr),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
        if (!result.hang) return Effect.succeed(handle);
        // Like the real spawner, closing the spawn's scope kills a process
        // that is still running.
        return Effect.as(
          Effect.addFinalizer(() => Effect.sync(() => killed.push(call))),
          handle,
        );
      }),
    ),
  );
}

/**
 * An HTTP server factory whose servers never listen. `deliver` hands a
 * request to the most recently started server that is still running.
 */
function deliverableServers(listenError: Error | undefined, listenUnixPath: string | undefined) {
  const servers: FakeServer[] = [];
  let handler: ((request: Request) => Promise<Response>) | undefined;

  const factory = HttpServerFactory.of({
    make: ({ hostname }) =>
      Effect.gen(function* () {
        // `Bun.serve` throws synchronously, so a refused bind is a defect.
        if (listenError) return yield* Effect.die(listenError);
        const server: FakeServer = {
          hostname,
          port: PORT + servers.length,
          stopped: false,
        };
        servers.push(server);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            server.stopped = true;
            handler = undefined;
          }),
        );
        const address = listenUnixPath
          ? NetAddress.unixPathAddress(listenUnixPath)
          : Result.getOrThrow(
              NetAddress.inetAddress(NetAddress.ipFromStringUnsafe(hostname), server.port),
            );
        return HttpServer.make({
          address,
          serve: (httpEffect, middleware) =>
            Effect.flatMap(Effect.context<never>(), (context) =>
              Effect.sync(() => {
                handler = HttpEffect.toWebHandlerWith<
                  never,
                  HttpServerRequest.HttpServerRequest | Scope.Scope
                >(context)(httpEffect, middleware);
              }),
            ),
        });
      }),
  });

  const deliver = (request: Request): Promise<Response> => {
    if (!handler) return Promise.reject(new Error("no fake HTTP server is serving"));
    return handler(request);
  };

  return { servers, factory, deliver };
}

/**
 * A WebSocket client whose sockets open instantly and are driven through the
 * returned {@link FakeWebSocket}s.
 */
function scriptedWebSockets(opens: FakePlatformOptions["webSocketOpens"]) {
  const sockets: FakeWebSocket[] = [];
  let attempts = 0;

  const openSocket = (url: string) => {
    let closed = false;
    const sent: string[] = [];
    const transport = makeWebSocketConnection({
      send: (data) => {
        if (!closed) sent.push(data);
      },
      ping: () => {
        socket.pings++;
        if (socket.pingFails) throw new Error("socket is not open");
      },
      close: (code) => {
        if (closed) return;
        socket.closedByClient = code ?? null;
        finish(code ?? 1005, "");
      },
    });
    // Reported once, whichever side closes first.
    const finish = (code: number, reason: string) => {
      closed = true;
      transport.closed({ code, reason });
    };
    const socket: FakeWebSocket = {
      url,
      sent,
      pings: 0,
      pingFails: false,
      closedByClient: undefined,
      get isClosed() {
        return closed;
      },
      receive: (data) => {
        if (!closed) transport.receive(data);
      },
      close: (code, reason = "") => {
        if (!closed) finish(code, reason);
      },
    };
    sockets.push(socket);
    return transport.connection;
  };

  const client = WebSocketClient.of({
    connect: (url) =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          const attempt = attempts++;
          const opened = opens?.(url, attempt) ?? true;
          if (opened === "pending") {
            const connection = openSocket(url);
            return Effect.callback<never>(() => connection.close());
          }
          if (!opened) {
            return Effect.fail(new WebSocketError({ message: `could not connect to ${url}` }));
          }
          return Effect.succeed(openSocket(url));
        }),
        (connection) => connection.close(1000),
        { interruptible: true },
      ),
  });

  return { sockets, client };
}

/**
 * Build a fake platform. Pass `layer` to `makeMainLayer`; the other fields
 * record what the program did through each slot.
 */
export function fakePlatform(options: FakePlatformOptions = {}) {
  const files = { ...options.files };
  const keychain = { ...options.keychain };
  const requests: RecordedRequest[] = [];
  const spawned: SpawnedCommand[] = [];
  const killed: SpawnedCommand[] = [];
  const prompted: string[] = [];
  const confirms = [...(options.confirms ?? [])];
  const selects = [...(options.selects ?? [])];
  const texts = [...(options.texts ?? [])];
  const passwords = [...(options.passwords ?? [])];
  const multiselects = [...(options.multiselects ?? [])];
  const multiselected: MultiselectOptions<unknown>[] = [];
  const hostCapability = fakeHostCapability(options.hostStateProbe, options.xcode);
  const http = deliverableServers(options.listenError, options.listenUnixPath);
  const webSockets = scriptedWebSockets(options.webSocketOpens);
  const encoder = new TextEncoder();

  const base = Layer.mergeAll(Log.layer, hostCapability.layer);

  const keychainLayer = Keychain.layerFrom({
    loadBinding: async () => {
      if (options.keychainUnavailable) throw new Error("no keyring");
      return inMemoryKeyring(keychain);
    },
    platform: "linux",
    version: undefined,
    isDevBuild: false,
    execPath: "/usr/local/bin/clerk",
    codesign: () => ({ exitCode: 1, output: "" }),
  }).pipe(Layer.provide(base));

  const fileSystemLayer = Layer.succeed(
    FileSystem.FileSystem,
    options.fileSystem ??
      inMemoryFileSystem(
        files,
        options.unreadable ?? [],
        options.unwritable ?? [],
        options.executables ?? [],
        { ...options.links },
        { ...options.modes },
      ),
  );
  const safeFiles = inMemorySafeFiles(files, {
    symlinks: options.symlinks,
    executables: options.executables,
    failure: options.safeFilesFailure,
    onCall: options.onSafeFilesCall,
  });
  const spawnerLayer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    scriptedSpawner(spawned, killed, options.spawn),
  );

  const pick = async <A>(select: SelectOptions<A>): Promise<A> => {
    if (!options.select && selects.length === 0) {
      throw new Error(`unscripted prompt: ${select.message}`);
    }
    const answer = options.select ? await options.select(select) : selects.shift();
    const choice = select.choices.find((candidate) => candidate.value === answer);
    if (!choice) throw new Error(`not a choice of "${select.message}": ${String(answer)}`);
    return choice.value;
  };

  const prompts = Prompts.layerFrom({
    confirm: async ({ message }) => {
      prompted.push(message);
      if (options.confirm) return options.confirm(message);
      const answer = confirms.shift();
      if (answer === undefined) throw new Error(`unscripted prompt: ${message}`);
      return answer;
    },
    select: async (select) => {
      prompted.push(select.message);
      return pick(select);
    },
    search: async (search) => {
      prompted.push(search.message);
      if (options.search) return (await options.search(search)) as never;
      const items = await search.source(undefined);
      return pick({
        message: search.message,
        choices: items.filter((item): item is SelectChoice<never> => !("separator" in item)),
      });
    },
    multiselect: async <A>(question: MultiselectOptions<A>) => {
      prompted.push(question.message);
      multiselected.push(question as MultiselectOptions<unknown>);
      if (options.multiselect) {
        return [...(await options.multiselect(question as MultiselectOptions<unknown>))] as A[];
      }
      const answer = multiselects.shift();
      if (answer === undefined) throw new Error(`unscripted prompt: ${question.message}`);
      return [...answer] as A[];
    },
    text: async (text, signal) => {
      prompted.push(text.message);
      if (options.text) return options.text(text, signal);
      const answer = texts.shift();
      if (answer !== undefined) return answer;
      if (options.racedTexts?.includes(text.message)) return unansweredUntilAborted(signal);
      throw new Error(`unscripted prompt: ${text.message}`);
    },
    password: async (password) => {
      prompted.push(password.message);
      if (options.password) return options.password(password);
      const answer = passwords.shift();
      if (answer === undefined) throw new Error(`unscripted prompt: ${password.message}`);
      return answer;
    },
    ...(options.editor ? { editor: options.editor } : {}),
    stdinIsTerminal: () => options.stdinIsTerminal ?? true,
  }).pipe(Layer.provide(Layer.mergeAll(base, fileSystemLayer, spawnerLayer)));

  const layer: Layer.Layer<PlatformServices> = Layer.mergeAll(
    base,
    keychainLayer,
    fileSystemLayer,
    Layer.succeed(SafeFiles, options.safeFiles ?? safeFiles.service),
    Layer.succeed(HttpClient.HttpClient, recordingHttpClient(requests, options.respond)),
    spawnerLayer,
    Layer.succeed(HttpServerFactory, http.factory),
    prompts,
    Layer.succeed(RunningBinary, {
      version: "1.0.0",
      isDevBuild: false,
      execPath: "/usr/local/bin/clerk",
      ...options.binary,
    }),
    Stdio.layerTest({
      stdin:
        options.stdin === undefined ? Stream.empty : Stream.make(encoder.encode(options.stdin)),
    }),
    Layer.succeed(WebSocketClient, webSockets.client),
    TestClock.layer(),
    envConfigProvider(options.env ?? {}),
  );

  return {
    layer,
    files,
    keychain,
    requests,
    spawned,
    killed,
    prompted,
    /** Every `Prompts.multiselect` question asked, in order. */
    multiselected,
    servers: http.servers,
    deliver: http.deliver,
    webSockets: webSockets.sockets,
    hostCapabilityCalls: hostCapability.calls,
    /** Every call the in-memory `SafeFiles` received, in order. */
    safeFilesCalls: safeFiles.calls,
  };
}

/**
 * An {@link Environment} for service tests that build their layer by hand:
 * test API and OAuth URLs in production, with `overrides` replacing fields.
 */
export const fakeEnvironment = (
  overrides: Partial<Environment["Service"]> = {},
): Layer.Layer<Environment> =>
  Layer.succeed(
    Environment,
    Environment.of({
      plapiBaseUrl: "https://api.clerk.test",
      bapiBaseUrl: "https://api.clerk.test",
      platformApiKey: Option.none(),
      configDir: Option.none(),
      oauth: {
        clientId: "client_cli",
        scopes: "",
        baseUrl: "https://clerk.oauth.test",
      },
      dashboardUrl: "https://dashboard.clerk.test",
      dashboardInstanceUrl: (appId, instanceId, subpath) =>
        dashboardInstanceUrl("https://dashboard.clerk.test", appId, instanceId, subpath),
      claimUrl: (claimToken) => dashboardClaimUrl("https://dashboard.clerk.test", claimToken),
      mcpUrl: "https://mcp.clerk.com/mcp",
      envName: "production",
      availableEnvs: ["production"],
      ...overrides,
    }),
  );

/**
 * A raced text prompt nobody types into: it stays open until interrupting it
 * aborts `signal`, then rejects as a cancelled prompt does.
 */
export const unansweredUntilAborted = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    const abort = () => reject(new UserAbortError());
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });

/**
 * A JSON response for {@link FakePlatformOptions} `respond`.
 */
export const jsonResponse = (body: unknown, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * The keychain key a production-environment OAuth session is stored under.
 */
export const SESSION_KEYCHAIN_KEY = "clerk-cli/oauth-access-token";

/**
 * A stored OAuth session that stays valid under the fake platform's
 * `TestClock`, which starts at 0.
 */
export const storedSession = (accessToken = "oat_test") =>
  JSON.stringify({
    accessToken,
    refreshToken: "ort_test",
    expiresAt: 3_600_000,
    tokenType: "Bearer",
  });

/** The pathname of a recorded request. */
export const pathOf = (request: RecordedRequest) => new URL(request.url).pathname;

/** The value a successful exit carries; throws for a failure. */
export const valueOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (!Exit.isSuccess(exit)) throw new Error(`expected success, got ${String(exit.cause)}`);
  return exit.value;
};

/**
 * The typed error a failed exit carries, or `undefined` for a success or a
 * defect.
 */
export const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.findErrorOption(exit).pipe(Option.getOrUndefined);

/**
 * What the global handler reports for a failed exit.
 */
export const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>): Failure =>
  toFailure(failureOf(exit));

/**
 * `failure`, which must be a known failure with an error code and exit code.
 */
export function asCliFailure(failure: Failure | undefined): Extract<Failure, { kind: "cli" }> {
  if (failure?.kind !== "cli")
    throw new Error(`expected a cli failure, got ${JSON.stringify(failure)}`);
  return failure;
}

/**
 * `failure`, which must be a Clerk API error response.
 */
export function asApiFailure(failure: Failure | undefined): ApiFailure {
  if (failure?.kind !== "api")
    throw new Error(`expected an api failure, got ${JSON.stringify(failure)}`);
  return failure;
}

/**
 * A {@link FakePlatformOptions} `spawn` script run outside any git checkout.
 */
export const notARepo = ({ command }: SpawnedCommand): ProcessResult | undefined =>
  command === "git" ? { exitCode: 128, stderr: "fatal: not a git repository" } : undefined;

const isPostTo = (pathname: string) => (request: RecordedRequest) =>
  request.method === "POST" && new URL(request.url).pathname === pathname;

/**
 * A request to the OAuth token revocation endpoint.
 */
export const isRevoke = isPostTo("/oauth/token/revoke");

/**
 * A request to PLAPI's keyless application claim endpoint.
 */
export const isClaim = isPostTo("/v1/platform/accountless_applications/claim");
