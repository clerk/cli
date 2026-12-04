import { describe, expect, it } from "@effect/vitest";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, type Exit } from "effect";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { InitStepError, IOSSetupError } from "../../../lib/errors.ts";
import type { MainServices } from "../../../lib/runtime.ts";
import { liveSafeFiles, type SafeFiles } from "../../../lib/safe-files.ts";
import { runCommand } from "../../../test/lib/effect.ts";
import { failureOf, fakePlatform, type FakePlatformOptions } from "../../../test/lib/platform.ts";
import { assertAbsent, createFile, replaceProject, rollbackFiles, snapshotFile } from "./files.ts";

const ROOT = "/work/MyApp";
const DOCUMENT = "MyApp.xcodeproj/project.pbxproj";

function project(options: FakePlatformOptions = {}) {
  const platform = fakePlatform({
    ...options,
    files: { [`${ROOT}/${DOCUMENT}`]: "original", ...options.files },
  });
  const run = <A, E>(program: Effect.Effect<A, E, MainServices>) =>
    runCommand(program, platform.layer, "agent");
  return { platform, run };
}

const value = <A, E>(exit: Effect.Effect<Exit.Exit<A, E>>) =>
  Effect.map(exit, (result) => {
    const error = failureOf(result);
    if (result._tag === "Failure") throw new Error(`expected a success: ${String(error)}`);
    return result.value;
  });

/** The setup error a run failed with, as the user sees it. */
const setupFailure = <A, E>(exit: Effect.Effect<Exit.Exit<A, E>>) =>
  Effect.map(exit, (result) => {
    const error = failureOf(result);
    if (!(error instanceof IOSSetupError)) throw new Error(`expected an IOSSetupError: ${error}`);
    return { message: error.message, code: error.code };
  });

/** The `errno` code of the `node:fs` failure a run reported unchanged. */
const fileFailure = <A, E>(exit: Effect.Effect<Exit.Exit<A, E>>) =>
  Effect.map(exit, (result) => {
    const error = failureOf(result);
    if (!(error instanceof InitStepError)) throw new Error(`expected an InitStepError: ${error}`);
    return (error.cause as NodeJS.ErrnoException).code;
  });

const BLOCKED = ERROR_CODE.IOS_SETUP_BLOCKED;
const STALE = ERROR_CODE.IOS_SETUP_STALE;

describe("snapshotFile", () => {
  it.effect("captures the contents, permission bits, and identity", () =>
    Effect.gen(function* () {
      const { run } = project();
      expect(yield* value(run(snapshotFile(ROOT, DOCUMENT)))).toEqual({
        path: DOCUMENT,
        source: "original",
        mode: 0o644,
        device: 1,
        inode: expect.any(Number),
      });
    }),
  );

  it.effect.each([
    ["the file", `${ROOT}/${DOCUMENT}`],
    ["a folder on the way", `${ROOT}/MyApp.xcodeproj`],
  ] as const)("refuses a symbolic link at %s", ([, symlink]) =>
    Effect.gen(function* () {
      const { run } = project({ symlinks: [symlink] });
      expect(yield* setupFailure(run(snapshotFile(ROOT, DOCUMENT)))).toEqual({
        message: "Symbolic links require manual project setup.",
        code: BLOCKED,
      });
    }),
  );

  it.effect.each(["../Other/project.pbxproj", "/etc/hosts"])(
    "refuses %s outside the root",
    (path) =>
      Effect.gen(function* () {
        const { run } = project();
        expect(yield* setupFailure(run(snapshotFile(ROOT, path)))).toEqual({
          message: "Path is outside the selected project root.",
          code: BLOCKED,
        });
      }),
  );

  it.effect("refuses a file over 15 MB", () =>
    Effect.gen(function* () {
      const { run } = project({ files: { [`${ROOT}/large`]: "x".repeat(15_000_001) } });
      expect(yield* setupFailure(run(snapshotFile(ROOT, "large")))).toEqual({
        message: "Project document is not a supported regular file.",
        code: BLOCKED,
      });
    }),
  );

  it.effect("reports a missing file as node:fs did", () =>
    Effect.gen(function* () {
      const { run } = project();
      expect(yield* fileFailure(run(snapshotFile(ROOT, "missing.plist")))).toBe("ENOENT");
    }),
  );
});

describe("assertAbsent", () => {
  it.effect("answers the destination for a path that doesn't exist yet", () =>
    Effect.gen(function* () {
      const { run } = project();
      expect(yield* value(run(assertAbsent(ROOT, "MyApp.entitlements")))).toBe(
        `${ROOT}/MyApp.entitlements`,
      );
    }),
  );

  it.effect("refuses a planned new file that already exists as stale", () =>
    Effect.gen(function* () {
      const { run } = project();
      expect(yield* setupFailure(run(assertAbsent(ROOT, DOCUMENT)))).toEqual({
        message: "A planned new file already exists. Review a fresh setup plan.",
        code: STALE,
      });
    }),
  );
});

describe("createFile", () => {
  it.effect("writes the new file through a hard-linked candidate it then removes", () =>
    Effect.gen(function* () {
      const { platform, run } = project();
      yield* value(run(createFile(ROOT, "MyApp.entitlements", "<plist/>")));
      expect(platform.files).toEqual({
        [`${ROOT}/${DOCUMENT}`]: "original",
        [`${ROOT}/MyApp.entitlements`]: "<plist/>",
      });
      expect(platform.safeFilesCalls.map((call) => call.method)).toContain("link");
    }),
  );

  it.effect("a failed hard link reports its error and leaves no candidate behind", () =>
    Effect.gen(function* () {
      const { platform, run } = project({
        safeFilesFailure: (call) => (call.method === "link" ? "EEXIST" : undefined),
      });
      expect(yield* fileFailure(run(createFile(ROOT, "MyApp.entitlements", "<plist/>")))).toBe(
        "EEXIST",
      );
      expect(platform.files).toEqual({ [`${ROOT}/${DOCUMENT}`]: "original" });
    }),
  );

  it.effect("refuses a file that appears while the candidate is written", () =>
    Effect.gen(function* () {
      const destination = `${ROOT}/MyApp.entitlements`;
      const { platform, run } = project({
        onSafeFilesCall: (call, controls) => {
          if (call.method === "writeExclusive") controls.replace(destination, "user file");
        },
      });
      expect(yield* setupFailure(run(createFile(ROOT, "MyApp.entitlements", "<plist/>")))).toEqual({
        message: "A planned new file already exists. Review a fresh setup plan.",
        code: STALE,
      });
      expect(platform.files).toEqual({
        [`${ROOT}/${DOCUMENT}`]: "original",
        [destination]: "user file",
      });
    }),
  );
});

describe("replaceProject", () => {
  it.effect("replaces the file and keeps a backup outside the app's folders", () =>
    Effect.gen(function* () {
      const { platform, run } = project();
      const backup = yield* value(
        run(
          Effect.flatMap(snapshotFile(ROOT, DOCUMENT), (before) =>
            replaceProject(ROOT, before, "edited"),
          ),
        ),
      );
      expect(backup).toMatch(
        /^\.clerk\/backups\/MyApp\.xcodeproj--project\.pbxproj\.clerk-backup-[0-9a-f-]+$/,
      );
      expect(platform.files[`${ROOT}/${DOCUMENT}`]).toBe("edited");
      expect(platform.files[`${ROOT}/${backup}`]).toBe("original");
      expect(Object.keys(platform.files)).toHaveLength(2);
    }),
  );

  it.effect("leaves an unchanged file and its identity alone", () =>
    Effect.gen(function* () {
      const { platform, run } = project();
      expect(
        yield* value(
          run(
            Effect.flatMap(snapshotFile(ROOT, DOCUMENT), (before) =>
              replaceProject(ROOT, before, "original"),
            ),
          ),
        ),
      ).toBeUndefined();
      expect(platform.safeFilesCalls.map((call) => call.method)).not.toContain("rename");
    }),
  );

  it.effect("refuses a file replaced after its preview, even with the same contents", () =>
    Effect.gen(function* () {
      let previewed = false;
      const { platform, run } = project({
        onSafeFilesCall: (call, controls) => {
          if (previewed && call.method === "readNoFollow") {
            previewed = false;
            controls.replace(`${ROOT}/${DOCUMENT}`);
          }
        },
      });
      const program = Effect.gen(function* () {
        const before = yield* snapshotFile(ROOT, DOCUMENT);
        previewed = true;
        return yield* replaceProject(ROOT, before, "edited");
      });
      expect(yield* setupFailure(run(program))).toEqual({
        message: "The project changed after its preview. Review a fresh plan.",
        code: STALE,
      });
      expect(platform.files[`${ROOT}/${DOCUMENT}`]).toBe("original");
    }),
  );

  it.effect("refuses a file replaced while the new copy is written, leaving no backup", () =>
    Effect.gen(function* () {
      const { platform, run } = project({
        onSafeFilesCall: (call, controls) => {
          if (call.method === "writeExclusive" && call.path.includes(".clerk-project-"))
            controls.replace(`${ROOT}/${DOCUMENT}`, "user edit");
        },
      });
      const program = Effect.flatMap(snapshotFile(ROOT, DOCUMENT), (before) =>
        replaceProject(ROOT, before, "edited"),
      );
      expect(yield* setupFailure(run(program))).toEqual({
        message: "The project changed after its preview. Review a fresh plan.",
        code: STALE,
      });
      expect(platform.files).toEqual({ [`${ROOT}/${DOCUMENT}`]: "user edit" });
    }),
  );

  it.effect("a backup that fails to write is removed with its folders", () =>
    Effect.gen(function* () {
      const { platform, run } = project({
        safeFilesFailure: (call) =>
          call.method === "writeExclusive" && call.path.includes(".clerk-backup-")
            ? "ENOSPC"
            : undefined,
      });
      const program = Effect.flatMap(snapshotFile(ROOT, DOCUMENT), (before) =>
        replaceProject(ROOT, before, "edited"),
      );
      expect(yield* fileFailure(run(program))).toBe("ENOSPC");
      expect(platform.files).toEqual({ [`${ROOT}/${DOCUMENT}`]: "original" });
      expect(
        platform.safeFilesCalls
          .filter((call) => call.method === "removeDirectory")
          .map((call) => call.path),
      ).toEqual([`${ROOT}/.clerk/backups`, `${ROOT}/.clerk`]);
    }),
  );

  it.effect("a replacement that doesn't complete leaves no backup or candidate behind", () =>
    Effect.gen(function* () {
      const { platform, run } = project({
        safeFilesFailure: (call) => (call.method === "rename" ? "ENOSPC" : undefined),
      });
      const program = Effect.flatMap(snapshotFile(ROOT, DOCUMENT), (before) =>
        replaceProject(ROOT, before, "edited"),
      );
      expect(yield* fileFailure(run(program))).toBe("ENOSPC");
      expect(platform.files).toEqual({ [`${ROOT}/${DOCUMENT}`]: "original" });
    }),
  );
});

describe("rollbackFiles", () => {
  it.effect("restores previous bytes and removes new files, preserving later edits", () =>
    Effect.gen(function* () {
      const { platform, run } = project();
      const recovery = yield* value(
        run(
          Effect.gen(function* () {
            const before = yield* snapshotFile(ROOT, DOCUMENT);
            yield* replaceProject(ROOT, before, "CLI edit");
            const after = yield* snapshotFile(ROOT, DOCUMENT);
            yield* createFile(ROOT, "new", "CLI file");
            const created = yield* snapshotFile(ROOT, "new");
            return yield* rollbackFiles(ROOT, [{ before, after }, { after: created }]);
          }),
        ),
      );
      expect(recovery).toEqual({ restored: ["new", DOCUMENT], needsReview: [] });
      expect(platform.files[`${ROOT}/${DOCUMENT}`]).toBe("original");
      expect(platform.files[`${ROOT}/new`]).toBeUndefined();
    }),
  );

  it.effect("leaves a file the user edited after setup for review", () =>
    Effect.gen(function* () {
      const { platform, run } = project();
      const recovery = yield* value(
        run(
          Effect.gen(function* () {
            const before = yield* snapshotFile(ROOT, DOCUMENT);
            yield* replaceProject(ROOT, before, "CLI edit", false);
            const after = yield* snapshotFile(ROOT, DOCUMENT);
            platform.files[`${ROOT}/${DOCUMENT}`] = "User's later edit";
            return yield* rollbackFiles(ROOT, [{ before, after }]);
          }),
        ),
      );
      expect(recovery).toEqual({ restored: [], needsReview: [DOCUMENT] });
      expect(platform.files[`${ROOT}/${DOCUMENT}`]).toBe("User's later edit");
    }),
  );

  it.effect("leaves a file it can't restore for review", () =>
    Effect.gen(function* () {
      const { platform, run } = project({
        safeFilesFailure: (call) =>
          call.method === "unlink" && call.path.endsWith("/new") ? "EACCES" : undefined,
      });
      const recovery = yield* value(
        run(
          Effect.gen(function* () {
            yield* createFile(ROOT, "new", "CLI file");
            const created = yield* snapshotFile(ROOT, "new");
            return yield* rollbackFiles(ROOT, [{ after: created }]);
          }),
        ),
      );
      expect(recovery).toEqual({ restored: [], needsReview: ["new"] });
      expect(platform.files[`${ROOT}/new`]).toBe("CLI file");
    }),
  );
});

// The guarded write over the live SafeFiles on real temporary directories: an
// atomic save between the read and the write gives the document a new
// identity, which the refusal has to see on a real disk too.
describe("replaceProject on the real disk", () => {
  /** A real project root holding the document, removed when the test ends. */
  const realProject = Effect.acquireRelease(
    Effect.promise(async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "clerk-ios-files-")));
      await mkdir(join(root, "MyApp.xcodeproj"));
      await writeFile(join(root, DOCUMENT), "original");
      return root;
    }),
    (root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
  );

  const runOn = <A, E>(
    safeFiles: SafeFiles["Service"],
    program: Effect.Effect<A, E, MainServices>,
  ) => runCommand(program, fakePlatform({ safeFiles }).layer, "agent");

  /** An editor's atomic save over the document; answers the new file's inode. */
  async function saveOver(root: string, contents: string) {
    await writeFile(join(root, "replacement"), contents);
    await rename(join(root, "replacement"), join(root, DOCUMENT));
    return (await stat(join(root, DOCUMENT))).ino;
  }

  it.effect("refuses a file replaced after its preview, even with the same contents", () =>
    Effect.gen(function* () {
      const root = yield* realProject;
      const before = yield* value(runOn(liveSafeFiles, snapshotFile(root, DOCUMENT)));
      const saved = yield* Effect.promise(() => saveOver(root, "original"));

      expect(
        yield* setupFailure(runOn(liveSafeFiles, replaceProject(root, before, "edited"))),
      ).toEqual({
        message: "The project changed after its preview. Review a fresh plan.",
        code: STALE,
      });
      expect(yield* Effect.promise(() => readFile(join(root, DOCUMENT), "utf8"))).toBe("original");
      expect((yield* Effect.promise(() => stat(join(root, DOCUMENT)))).ino).toBe(saved);
      expect(yield* Effect.promise(() => readdir(root))).toEqual(["MyApp.xcodeproj"]);
    }),
  );

  it.effect("refuses a file replaced while the new copy is written, leaving no backup", () =>
    Effect.gen(function* () {
      const root = yield* realProject;
      let saved: number | undefined;
      // The live primitives, with the user's save landing once the new copy is written.
      const savingMidWrite: SafeFiles["Service"] = {
        ...liveSafeFiles,
        writeExclusive: (path, content, mode) =>
          Effect.tap(liveSafeFiles.writeExclusive(path, content, mode), () =>
            path.includes(".clerk-project-")
              ? Effect.promise(async () => {
                  saved = await saveOver(root, "user edit");
                })
              : Effect.void,
          ),
      };
      const before = yield* value(runOn(liveSafeFiles, snapshotFile(root, DOCUMENT)));

      expect(
        yield* setupFailure(runOn(savingMidWrite, replaceProject(root, before, "edited"))),
      ).toEqual({
        message: "The project changed after its preview. Review a fresh plan.",
        code: STALE,
      });
      expect(yield* Effect.promise(() => readFile(join(root, DOCUMENT), "utf8"))).toBe("user edit");
      expect((yield* Effect.promise(() => stat(join(root, DOCUMENT)))).ino).toBe(saved!);
      expect(yield* Effect.promise(() => readdir(root))).toEqual(["MyApp.xcodeproj"]);
      expect(yield* Effect.promise(() => readdir(join(root, "MyApp.xcodeproj")))).toEqual([
        "project.pbxproj",
      ]);
    }),
  );
});
