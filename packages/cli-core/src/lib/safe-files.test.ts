/**
 * Pins the live `SafeFiles` layer against real temporary directories: the
 * one place native Apple setup's file safety still touches the disk in tests.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { SafeFiles, SafeFilesError } from "./safe-files.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function scratch() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "clerk-safe-files-")));
  roots.push(root);
  return root;
}

const run = <A>(use: (files: SafeFiles["Service"]) => Effect.Effect<A, SafeFilesError>) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      return yield* use(yield* SafeFiles);
    }).pipe(Effect.provide(SafeFiles.layer)),
  );

/** The errno code a failed exit carries. */
function codeOf<A>(exit: Exit.Exit<A, SafeFilesError>) {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
  if (!(error instanceof SafeFilesError)) throw new Error(`expected a SafeFilesError: ${error}`);
  return error.code;
}

async function value<A>(exit: Promise<Exit.Exit<A, SafeFilesError>>) {
  const result = await exit;
  if (Exit.isFailure(result)) throw new Error(`expected a success: ${String(result.cause)}`);
  return result.value;
}

describe("readNoFollow", () => {
  test("reads a regular file's bytes, permission bits, and identity", async () => {
    const root = await scratch();
    const path = join(root, "project.pbxproj");
    await writeFile(path, "original");
    await chmod(path, 0o640);
    const info = await stat(path);
    const file = await value(run((files) => files.readNoFollow(path, 100)));
    expect(file && new TextDecoder().decode(file.bytes)).toBe("original");
    expect(file).toMatchObject({ mode: 0o640, device: info.dev, inode: info.ino });
  });

  test("refuses to follow a symbolic link with ELOOP", async () => {
    const root = await scratch();
    await writeFile(join(root, "target"), "original");
    await symlink(join(root, "target"), join(root, "link"));
    expect(codeOf(await run((files) => files.readNoFollow(join(root, "link"), 100)))).toBe("ELOOP");
  });

  test("answers undefined for a directory or a file over the size limit", async () => {
    const root = await scratch();
    await mkdir(join(root, "folder"));
    await writeFile(join(root, "large"), "0123456789");
    expect(await value(run((files) => files.readNoFollow(join(root, "folder"), 100)))).toBe(
      undefined,
    );
    expect(await value(run((files) => files.readNoFollow(join(root, "large"), 9)))).toBe(undefined);
  });

  test("fails a missing file with ENOENT", async () => {
    const root = await scratch();
    expect(codeOf(await run((files) => files.readNoFollow(join(root, "missing"), 100)))).toBe(
      "ENOENT",
    );
  });

  test("reports a new identity once the file is replaced between reads", async () => {
    const root = await scratch();
    const path = join(root, "Info.plist");
    await writeFile(path, "original");
    const before = await value(run((files) => files.readNoFollow(path, 100)));
    // An editor's atomic save: a new file renamed over the old one.
    await writeFile(join(root, "replacement"), "original");
    await value(run((files) => files.rename(join(root, "replacement"), path)));
    const after = await value(run((files) => files.readNoFollow(path, 100)));
    expect(after?.inode).not.toBe(before?.inode);
    expect(after && new TextDecoder().decode(after.bytes)).toBe("original");
  });
});

describe("isSymbolicLink", () => {
  test("tells a link from a file or folder without following it", async () => {
    const root = await scratch();
    await writeFile(join(root, "file"), "");
    await mkdir(join(root, "folder"));
    await symlink(join(root, "missing"), join(root, "dangling"));
    expect(await value(run((files) => files.isSymbolicLink(join(root, "file"))))).toBe(false);
    expect(await value(run((files) => files.isSymbolicLink(join(root, "folder"))))).toBe(false);
    expect(await value(run((files) => files.isSymbolicLink(join(root, "dangling"))))).toBe(true);
  });

  test("fails a missing path with ENOENT", async () => {
    const root = await scratch();
    expect(codeOf(await run((files) => files.isSymbolicLink(join(root, "missing"))))).toBe(
      "ENOENT",
    );
  });
});

describe("stat", () => {
  test("tells a folder from a file or link without following it, even a folder it can't list", async () => {
    const root = await scratch();
    await writeFile(join(root, "file"), "");
    await mkdir(join(root, "folder"));
    await mkdir(join(root, "closed"));
    await chmod(join(root, "closed"), 0o000);
    await symlink(join(root, "folder"), join(root, "link"));
    try {
      expect(await value(run((files) => files.stat(join(root, "file"))))).toEqual({
        directory: false,
        symbolicLink: false,
      });
      expect(await value(run((files) => files.stat(join(root, "folder"))))).toEqual({
        directory: true,
        symbolicLink: false,
      });
      expect(await value(run((files) => files.stat(join(root, "closed"))))).toEqual({
        directory: true,
        symbolicLink: false,
      });
      expect(await value(run((files) => files.stat(join(root, "link"))))).toEqual({
        directory: false,
        symbolicLink: true,
      });
    } finally {
      await chmod(join(root, "closed"), 0o755);
    }
  });

  test("fails a missing path with ENOENT", async () => {
    const root = await scratch();
    expect(codeOf(await run((files) => files.stat(join(root, "missing"))))).toBe("ENOENT");
  });
});

describe("writeExclusive", () => {
  test("creates a new file with the requested permission bits", async () => {
    const root = await scratch();
    const path = join(root, "copy");
    await value(run((files) => files.writeExclusive(path, "contents", 0o600)));
    expect(await readFile(path, "utf8")).toBe("contents");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test("refuses an existing path with EEXIST and leaves it alone", async () => {
    const root = await scratch();
    const path = join(root, "existing");
    await writeFile(path, "original");
    expect(codeOf(await run((files) => files.writeExclusive(path, "contents")))).toBe("EEXIST");
    expect(await readFile(path, "utf8")).toBe("original");
  });

  test("fails a missing folder with ENOENT", async () => {
    const root = await scratch();
    expect(
      codeOf(await run((files) => files.writeExclusive(join(root, "missing", "file"), ""))),
    ).toBe("ENOENT");
  });
});

describe("link", () => {
  test("hard-links a new name to the same file", async () => {
    const root = await scratch();
    await writeFile(join(root, "candidate"), "contents");
    await value(run((files) => files.link(join(root, "candidate"), join(root, "destination"))));
    expect(await readFile(join(root, "destination"), "utf8")).toBe("contents");
    expect((await stat(join(root, "destination"))).ino).toBe(
      (await stat(join(root, "candidate"))).ino,
    );
  });

  test("refuses an existing destination with EEXIST", async () => {
    const root = await scratch();
    await writeFile(join(root, "candidate"), "contents");
    await writeFile(join(root, "destination"), "original");
    expect(
      codeOf(await run((files) => files.link(join(root, "candidate"), join(root, "destination")))),
    ).toBe("EEXIST");
    expect(await readFile(join(root, "destination"), "utf8")).toBe("original");
  });

  test("fails a missing source with ENOENT", async () => {
    const root = await scratch();
    expect(
      codeOf(await run((files) => files.link(join(root, "missing"), join(root, "destination")))),
    ).toBe("ENOENT");
  });
});

describe("the remaining primitives", () => {
  test("realPath resolves a symbolic link", async () => {
    const root = await scratch();
    await mkdir(join(root, "real"));
    await symlink(join(root, "real"), join(root, "alias"));
    expect(await value(run((files) => files.realPath(join(root, "alias"))))).toBe(
      join(root, "real"),
    );
  });

  test("unlink removes a file and fails a missing one with ENOENT", async () => {
    const root = await scratch();
    await writeFile(join(root, "file"), "");
    await value(run((files) => files.unlink(join(root, "file"))));
    expect(await readdir(root)).toEqual([]);
    expect(codeOf(await run((files) => files.unlink(join(root, "file"))))).toBe("ENOENT");
  });

  test("makeDirectory creates every missing folder", async () => {
    const root = await scratch();
    await value(run((files) => files.makeDirectory(join(root, ".clerk", "backups"))));
    expect(await readdir(join(root, ".clerk"))).toEqual(["backups"]);
  });

  test("removeDirectory removes only an empty folder", async () => {
    const root = await scratch();
    await mkdir(join(root, "full"));
    await writeFile(join(root, "full", "file"), "");
    await mkdir(join(root, "empty"));
    expect(codeOf(await run((files) => files.removeDirectory(join(root, "full"))))).toBe(
      "ENOTEMPTY",
    );
    await value(run((files) => files.removeDirectory(join(root, "empty"))));
    expect(await readdir(root)).toEqual(["full"]);
  });

  test("readDirectory lists entries, telling folders from files and links without following them", async () => {
    const root = await scratch();
    await mkdir(join(root, "App.xcodeproj"));
    await writeFile(join(root, "README"), "");
    await symlink(join(root, "App.xcodeproj"), join(root, "Linked.xcodeproj"));
    const entries = await value(run((files) => files.readDirectory(root)));
    expect([...entries].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "App.xcodeproj", directory: true },
      { name: "Linked.xcodeproj", directory: false },
      { name: "README", directory: false },
    ]);
    expect(codeOf(await run((files) => files.readDirectory(join(root, "missing"))))).toBe("ENOENT");
    expect(codeOf(await run((files) => files.readDirectory(join(root, "README"))))).toBe("ENOTDIR");
  });

  test("rename fails a missing source with ENOENT", async () => {
    const root = await scratch();
    expect(
      codeOf(await run((files) => files.rename(join(root, "missing"), join(root, "other")))),
    ).toBe("ENOENT");
  });
});
