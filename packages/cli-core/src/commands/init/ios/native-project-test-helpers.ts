/**
 * Xcode projects for native Apple setup's tests. Fixtures are built through
 * {@link FixtureFiles}, so the same builders fill an in-memory
 * {@link NativeProject} for the tests and a real directory for the probes in
 * `scripts/apple-setup`.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { Effect } from "effect";
import type { Profile } from "../../../startup/config.ts";
import type { InitWorld } from "../../../test/lib/init-platform.ts";
import {
  inMemoryFileSystem,
  inMemorySafeFiles,
  type ProcessResult,
  type SafeFilesCall,
  type SafeFilesControls,
  type SpawnedCommand,
} from "../../../test/lib/platform.ts";
import { PROJECT } from "../../../test/lib/scaffold-platform.ts";

/** Where a fixture builder reads and writes its files, by absolute path. */
export interface FixtureFiles {
  read(path: string): Promise<string>;
  /** Write `contents`, creating missing folders and keeping an existing file's identity. */
  write(path: string, contents: string): Promise<void>;
  remove(path: string): Promise<void>;
}

/** The real disk, for the probes in `scripts/apple-setup`. */
export const diskFiles: FixtureFiles = {
  read: async (path) => readFile(path, "utf8"),
  async write(path, contents) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  },
  remove: async (path) => unlink(path),
};

/**
 * An Xcode project in memory, shared by every run given it, so its files,
 * their identities (inodes and permission bits), and its Git repository
 * carry over from a preview to its apply.
 */
export interface NativeProject extends FixtureFiles {
  readonly root: string;
  readonly files: Record<string, string>;
  readonly safeFiles: ReturnType<typeof inMemorySafeFiles>;
  /** The `errno` code a SafeFiles call fails with, as `safeFilesFailure`. */
  failure?: (call: SafeFilesCall) => string | undefined;
  /** Sees every SafeFiles call first, as `onSafeFilesCall`. */
  onCall?: (call: SafeFilesCall, controls: SafeFilesControls) => void;
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  /** Make `path` a symbolic link to `target`, in `node:fs` argument order. */
  symlink(target: string, path: string): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Copy `from` to `to` as a new file, with a new inode. */
  copyFile(from: string, to: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
  /** A regular file's permission bits and inode. */
  stat(path: string): Promise<{ mode: number; ino: number }>;
  /** One line per entry under `root`: its kind, path, and for files the mode and a content hash. */
  digest(): Promise<string[]>;
  /** Make the project a Git repository with nothing committed. */
  gitInit(): void;
  /** Commit every file under `root` that `.gitignore` doesn't list. */
  gitCommit(): void;
  /** What `git` answers in the project: `status --porcelain` and `ls-files` for setup's checks. */
  git(spawned: SpawnedCommand): ProcessResult;
}

/** An empty {@link NativeProject} at `root`. */
export function nativeProject(root = PROJECT): NativeProject {
  const files: Record<string, string> = {};
  // The helpers below read through SafeFiles too, without the test's scripted failures.
  let quiet = false;
  let committed: Map<string, string> | undefined;
  const run = <A>(effect: Effect.Effect<A, unknown>): A => {
    quiet = true;
    try {
      return Effect.runSync(effect);
    } finally {
      quiet = false;
    }
  };
  const ignored = () =>
    new Set(
      (files[join(root, ".gitignore")] ?? "")
        .split("\n")
        .filter(Boolean)
        .map((line) => join(root, line)),
    );
  const safeFiles = inMemorySafeFiles(files, {
    failure: (call) => (quiet ? undefined : project.failure?.(call)),
    onCall: (call, controls) => {
      if (!quiet) project.onCall?.(call, controls);
    },
  });
  const service = safeFiles.service;
  const project: NativeProject = {
    root,
    files,
    safeFiles,
    async read(path) {
      const contents = files[path];
      if (contents === undefined) throw new Error(`ENOENT: no such file '${path}'`);
      return contents;
    },
    async write(path, contents) {
      files[path] = contents;
    },
    async remove(path) {
      run(service.unlink(path));
    },
    async exists(path) {
      return run(
        service.isSymbolicLink(path).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      );
    },
    async mkdir(path) {
      run(service.makeDirectory(path));
    },
    async symlink(target, path) {
      safeFiles.controls.symlink(path, target);
    },
    async chmod(path, mode) {
      safeFiles.controls.chmod(path, mode);
    },
    async rename(from, to) {
      run(service.rename(from, to));
    },
    async copyFile(from, to) {
      safeFiles.controls.replace(to, await project.read(from));
    },
    async readdir(path) {
      return run(service.readDirectory(path)).map((entry) => entry.name);
    },
    async stat(path) {
      const file = run(service.readNoFollow(path, Number.MAX_SAFE_INTEGER));
      if (!file) throw new Error(`EISDIR: not a regular file '${path}'`);
      return { mode: file.mode, ino: file.inode };
    },
    async digest() {
      const visit = (path: string): string[] => {
        const name = relative(root, path) || ".";
        if (run(service.isSymbolicLink(path))) return [`l:${name}`];
        const file = path in files && run(service.readNoFollow(path, Number.MAX_SAFE_INTEGER));
        if (file) {
          const hash = createHash("sha256").update(file.bytes).digest("hex");
          return [`f:${name}:${file.mode.toString(8)}:${hash}`];
        }
        const entries = run(service.readDirectory(path)).map((entry) => entry.name);
        return [`d:${name}`, ...entries.sort().flatMap((entry) => visit(join(path, entry)))];
      };
      return visit(root);
    },
    gitInit() {
      committed = new Map();
    },
    gitCommit() {
      const skip = ignored();
      committed = new Map(
        Object.entries(files).filter(([path]) => path.startsWith(`${root}/`) && !skip.has(path)),
      );
    },
    git({ args, cwd }) {
      if (!committed || cwd !== root) return { exitCode: 128, stderr: "not a git repository" };
      const name = args.at(-1) ?? "";
      const path = join(root, name);
      // The subcommand follows global options such as --literal-pathspecs.
      const command = args.find((arg) => !arg.startsWith("-"));
      if (command === "ls-files")
        return committed.has(path) ? { stdout: `H ${name}\n` } : { exitCode: 1 };
      if (command !== "status") return { exitCode: 1, stderr: `git ${command} is not scripted` };
      if (ignored().has(path)) return { stdout: "" };
      const before = committed.get(path);
      if (before === undefined) return { stdout: path in files ? `?? ${name}\n` : "" };
      return { stdout: before === files[path] ? "" : ` M ${name}\n` };
    },
  };
  return project;
}

/**
 * A `clerk init` world over `project`'s files, so a whole init run reads and
 * writes the same in-memory project (and its file identities) the test set
 * up. `clerk init` runs in `directory`.
 */
export function nativeInitWorld(project: NativeProject, directory = PROJECT): InitWorld {
  const root = dirname(directory);
  const configDir = join(root, "config");
  const bin = join(root, "bin");
  const { files } = project;
  const executables: string[] = [];
  return {
    root,
    project: directory,
    configDir,
    bin,
    async write(written) {
      for (const [path, contents] of Object.entries(written))
        files[join(directory, path)] = contents;
    },
    async read(path) {
      return files[join(directory, path)];
    },
    async profiles() {
      const config = files[join(configDir, "config.json")] ?? "{}";
      return (JSON.parse(config) as { profiles?: Record<string, Profile> }).profiles ?? {};
    },
    async addExecutable(name) {
      files[join(bin, name)] = "#!/bin/sh\n";
      executables.push(join(bin, name));
    },
    async writeConfig(contents) {
      files[join(configDir, "config.json")] = contents;
    },
    platformFiles: () => ({
      fileSystem: inMemoryFileSystem(files, [], [], executables),
      safeFiles: project.safeFiles.service,
    }),
    // The run wrote through to `files` already.
    settle() {},
    async cleanup() {},
  };
}
