/**
 * Pins the live `SafeFiles` layer against real temporary directories: the
 * one place native Apple setup's file safety still touches the disk in tests.
 */

import { describe, expect, it } from "@effect/vitest";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { SafeFiles, SafeFilesError } from "./safe-files.ts";

/** A real temporary directory, removed when the test's scope closes. */
const scratch = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), "clerk-safe-files-")))),
  (root) => Effect.sync(() => rmSync(root, { recursive: true, force: true })),
);

const run = <A>(use: (files: SafeFiles["Service"]) => Effect.Effect<A, SafeFilesError>) =>
  Effect.exit(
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

const value = <A>(exit: Effect.Effect<Exit.Exit<A, SafeFilesError>>) =>
  Effect.map(exit, (result) => {
    if (Exit.isFailure(result)) throw new Error(`expected a success: ${String(result.cause)}`);
    return result.value;
  });

describe("readNoFollow", () => {
  it.effect("reads a regular file's bytes, permission bits, and identity", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      const path = join(root, "project.pbxproj");
      writeFileSync(path, "original");
      chmodSync(path, 0o640);
      const info = statSync(path);
      const file = yield* value(run((files) => files.readNoFollow(path, 100)));
      expect(file && new TextDecoder().decode(file.bytes)).toBe("original");
      expect(file).toMatchObject({ mode: 0o640, device: info.dev, inode: info.ino });
    }),
  );

  it.effect("refuses to follow a symbolic link with ELOOP", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      writeFileSync(join(root, "target"), "original");
      symlinkSync(join(root, "target"), join(root, "link"));
      expect(codeOf(yield* run((files) => files.readNoFollow(join(root, "link"), 100)))).toBe(
        "ELOOP",
      );
    }),
  );

  it.effect("answers undefined for a directory or a file over the size limit", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      mkdirSync(join(root, "folder"));
      writeFileSync(join(root, "large"), "0123456789");
      expect(yield* value(run((files) => files.readNoFollow(join(root, "folder"), 100)))).toBe(
        undefined,
      );
      expect(yield* value(run((files) => files.readNoFollow(join(root, "large"), 9)))).toBe(
        undefined,
      );
    }),
  );

  it.effect("fails a missing file with ENOENT", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      expect(codeOf(yield* run((files) => files.readNoFollow(join(root, "missing"), 100)))).toBe(
        "ENOENT",
      );
    }),
  );

  it.effect("reports a new identity once the file is replaced between reads", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      const path = join(root, "Info.plist");
      writeFileSync(path, "original");
      const before = yield* value(run((files) => files.readNoFollow(path, 100)));
      // An editor's atomic save: a new file renamed over the old one.
      writeFileSync(join(root, "replacement"), "original");
      yield* value(run((files) => files.rename(join(root, "replacement"), path)));
      const after = yield* value(run((files) => files.readNoFollow(path, 100)));
      expect(after?.inode).not.toBe(before?.inode);
      expect(after && new TextDecoder().decode(after.bytes)).toBe("original");
    }),
  );
});

describe("isSymbolicLink", () => {
  it.effect("tells a link from a file or folder without following it", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      writeFileSync(join(root, "file"), "");
      mkdirSync(join(root, "folder"));
      symlinkSync(join(root, "missing"), join(root, "dangling"));
      expect(yield* value(run((files) => files.isSymbolicLink(join(root, "file"))))).toBe(false);
      expect(yield* value(run((files) => files.isSymbolicLink(join(root, "folder"))))).toBe(false);
      expect(yield* value(run((files) => files.isSymbolicLink(join(root, "dangling"))))).toBe(true);
    }),
  );

  it.effect("fails a missing path with ENOENT", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      expect(codeOf(yield* run((files) => files.isSymbolicLink(join(root, "missing"))))).toBe(
        "ENOENT",
      );
    }),
  );
});

describe("stat", () => {
  it.effect(
    "tells a folder from a file or link without following it, even a folder it can't list",
    () =>
      Effect.gen(function* () {
        const root = yield* scratch;
        writeFileSync(join(root, "file"), "");
        mkdirSync(join(root, "folder"));
        mkdirSync(join(root, "closed"));
        chmodSync(join(root, "closed"), 0o000);
        symlinkSync(join(root, "folder"), join(root, "link"));
        try {
          expect(yield* value(run((files) => files.stat(join(root, "file"))))).toEqual({
            directory: false,
            symbolicLink: false,
          });
          expect(yield* value(run((files) => files.stat(join(root, "folder"))))).toEqual({
            directory: true,
            symbolicLink: false,
          });
          expect(yield* value(run((files) => files.stat(join(root, "closed"))))).toEqual({
            directory: true,
            symbolicLink: false,
          });
          expect(yield* value(run((files) => files.stat(join(root, "link"))))).toEqual({
            directory: false,
            symbolicLink: true,
          });
        } finally {
          chmodSync(join(root, "closed"), 0o755);
        }
      }),
  );

  it.effect("fails a missing path with ENOENT", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      expect(codeOf(yield* run((files) => files.stat(join(root, "missing"))))).toBe("ENOENT");
    }),
  );
});

describe("writeExclusive", () => {
  it.effect("creates a new file with the requested permission bits", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      const path = join(root, "copy");
      yield* value(run((files) => files.writeExclusive(path, "contents", 0o600)));
      expect(readFileSync(path, "utf8")).toBe("contents");
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }),
  );

  it.effect("refuses an existing path with EEXIST and leaves it alone", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      const path = join(root, "existing");
      writeFileSync(path, "original");
      expect(codeOf(yield* run((files) => files.writeExclusive(path, "contents")))).toBe("EEXIST");
      expect(readFileSync(path, "utf8")).toBe("original");
    }),
  );

  it.effect("fails a missing folder with ENOENT", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      expect(
        codeOf(yield* run((files) => files.writeExclusive(join(root, "missing", "file"), ""))),
      ).toBe("ENOENT");
    }),
  );
});

describe("link", () => {
  it.effect("hard-links a new name to the same file", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      writeFileSync(join(root, "candidate"), "contents");
      yield* value(run((files) => files.link(join(root, "candidate"), join(root, "destination"))));
      expect(readFileSync(join(root, "destination"), "utf8")).toBe("contents");
      expect(statSync(join(root, "destination")).ino).toBe(statSync(join(root, "candidate")).ino);
    }),
  );

  it.effect("refuses an existing destination with EEXIST", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      writeFileSync(join(root, "candidate"), "contents");
      writeFileSync(join(root, "destination"), "original");
      expect(
        codeOf(
          yield* run((files) => files.link(join(root, "candidate"), join(root, "destination"))),
        ),
      ).toBe("EEXIST");
      expect(readFileSync(join(root, "destination"), "utf8")).toBe("original");
    }),
  );

  it.effect("fails a missing source with ENOENT", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      expect(
        codeOf(yield* run((files) => files.link(join(root, "missing"), join(root, "destination")))),
      ).toBe("ENOENT");
    }),
  );
});

describe("the remaining primitives", () => {
  it.effect("realPath resolves a symbolic link", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      mkdirSync(join(root, "real"));
      symlinkSync(join(root, "real"), join(root, "alias"));
      expect(yield* value(run((files) => files.realPath(join(root, "alias"))))).toBe(
        join(root, "real"),
      );
    }),
  );

  it.effect("unlink removes a file and fails a missing one with ENOENT", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      writeFileSync(join(root, "file"), "");
      yield* value(run((files) => files.unlink(join(root, "file"))));
      expect(readdirSync(root)).toEqual([]);
      expect(codeOf(yield* run((files) => files.unlink(join(root, "file"))))).toBe("ENOENT");
    }),
  );

  it.effect("makeDirectory creates every missing folder", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      yield* value(run((files) => files.makeDirectory(join(root, ".clerk", "backups"))));
      expect(readdirSync(join(root, ".clerk"))).toEqual(["backups"]);
    }),
  );

  it.effect("removeDirectory removes only an empty folder", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      mkdirSync(join(root, "full"));
      writeFileSync(join(root, "full", "file"), "");
      mkdirSync(join(root, "empty"));
      expect(codeOf(yield* run((files) => files.removeDirectory(join(root, "full"))))).toBe(
        "ENOTEMPTY",
      );
      yield* value(run((files) => files.removeDirectory(join(root, "empty"))));
      expect(readdirSync(root)).toEqual(["full"]);
    }),
  );

  it.effect(
    "readDirectory lists entries, telling folders from files and links without following them",
    () =>
      Effect.gen(function* () {
        const root = yield* scratch;
        mkdirSync(join(root, "App.xcodeproj"));
        writeFileSync(join(root, "README"), "");
        symlinkSync(join(root, "App.xcodeproj"), join(root, "Linked.xcodeproj"));
        const entries = yield* value(run((files) => files.readDirectory(root)));
        expect([...entries].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
          { name: "App.xcodeproj", directory: true },
          { name: "Linked.xcodeproj", directory: false },
          { name: "README", directory: false },
        ]);
        expect(codeOf(yield* run((files) => files.readDirectory(join(root, "missing"))))).toBe(
          "ENOENT",
        );
        expect(codeOf(yield* run((files) => files.readDirectory(join(root, "README"))))).toBe(
          "ENOTDIR",
        );
      }),
  );

  it.effect("rename fails a missing source with ENOENT", () =>
    Effect.gen(function* () {
      const root = yield* scratch;
      expect(
        codeOf(yield* run((files) => files.rename(join(root, "missing"), join(root, "other")))),
      ).toBe("ENOENT");
    }),
  );
});
