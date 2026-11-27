import { afterEach, describe, expect, test } from "bun:test";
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
import { _resetMode } from "../../../startup/mode.ts";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { InitStepError, IOSSetupError } from "../../../lib/errors.ts";
import type { MainServices } from "../../../lib/runtime.ts";
import { liveSafeFiles, type SafeFiles } from "../../../lib/safe-files.ts";
import { runCommandEffect } from "../../../test/lib/command.ts";
import { failureOf, fakePlatform, type FakePlatformOptions } from "../../../test/lib/platform.ts";
import { assertAbsent, createFile, replaceProject, rollbackFiles, snapshotFile } from "./files.ts";

const ROOT = "/work/MyApp";
const DOCUMENT = "MyApp.xcodeproj/project.pbxproj";

afterEach(() => _resetMode());

function project(options: FakePlatformOptions = {}) {
  const platform = fakePlatform({
    ...options,
    files: { [`${ROOT}/${DOCUMENT}`]: "original", ...options.files },
  });
  const run = <A, E>(program: Effect.Effect<A, E, MainServices>) =>
    runCommandEffect(program, platform.layer, "agent");
  return { platform, run };
}

async function value<A, E>(exit: Promise<Exit.Exit<A, E>>) {
  const result = await exit;
  const error = failureOf(result);
  if (result._tag === "Failure") throw new Error(`expected a success: ${String(error)}`);
  return result.value;
}

/** The setup error a run failed with, as the user sees it. */
async function setupFailure<A, E>(exit: Promise<Exit.Exit<A, E>>) {
  const error = failureOf(await exit);
  if (!(error instanceof IOSSetupError)) throw new Error(`expected an IOSSetupError: ${error}`);
  return { message: error.message, code: error.code };
}

/** The `errno` code of the `node:fs` failure a run reported unchanged. */
async function fileFailure<A, E>(exit: Promise<Exit.Exit<A, E>>) {
  const error = failureOf(await exit);
  if (!(error instanceof InitStepError)) throw new Error(`expected an InitStepError: ${error}`);
  return (error.cause as NodeJS.ErrnoException).code;
}

const BLOCKED = ERROR_CODE.IOS_SETUP_BLOCKED;
const STALE = ERROR_CODE.IOS_SETUP_STALE;

describe("snapshotFile", () => {
  test("captures the contents, permission bits, and identity", async () => {
    const { run } = project();
    expect(await value(run(snapshotFile(ROOT, DOCUMENT)))).toEqual({
      path: DOCUMENT,
      source: "original",
      mode: 0o644,
      device: 1,
      inode: expect.any(Number),
    });
  });

  test.each([
    ["the file", `${ROOT}/${DOCUMENT}`],
    ["a folder on the way", `${ROOT}/MyApp.xcodeproj`],
  ])("refuses a symbolic link at %s", async (_, symlink) => {
    const { run } = project({ symlinks: [symlink] });
    expect(await setupFailure(run(snapshotFile(ROOT, DOCUMENT)))).toEqual({
      message: "Symbolic links require manual project setup.",
      code: BLOCKED,
    });
  });

  test.each(["../Other/project.pbxproj", "/etc/hosts"])(
    "refuses %s outside the root",
    async (path) => {
      const { run } = project();
      expect(await setupFailure(run(snapshotFile(ROOT, path)))).toEqual({
        message: "Path is outside the selected project root.",
        code: BLOCKED,
      });
    },
  );

  test("refuses a file over 15 MB", async () => {
    const { run } = project({ files: { [`${ROOT}/large`]: "x".repeat(15_000_001) } });
    expect(await setupFailure(run(snapshotFile(ROOT, "large")))).toEqual({
      message: "Project document is not a supported regular file.",
      code: BLOCKED,
    });
  });

  test("reports a missing file as node:fs did", async () => {
    const { run } = project();
    expect(await fileFailure(run(snapshotFile(ROOT, "missing.plist")))).toBe("ENOENT");
  });
});

describe("assertAbsent", () => {
  test("answers the destination for a path that doesn't exist yet", async () => {
    const { run } = project();
    expect(await value(run(assertAbsent(ROOT, "MyApp.entitlements")))).toBe(
      `${ROOT}/MyApp.entitlements`,
    );
  });

  test("refuses a planned new file that already exists as stale", async () => {
    const { run } = project();
    expect(await setupFailure(run(assertAbsent(ROOT, DOCUMENT)))).toEqual({
      message: "A planned new file already exists. Review a fresh setup plan.",
      code: STALE,
    });
  });
});

describe("createFile", () => {
  test("writes the new file through a hard-linked candidate it then removes", async () => {
    const { platform, run } = project();
    await value(run(createFile(ROOT, "MyApp.entitlements", "<plist/>")));
    expect(platform.files).toEqual({
      [`${ROOT}/${DOCUMENT}`]: "original",
      [`${ROOT}/MyApp.entitlements`]: "<plist/>",
    });
    expect(platform.safeFilesCalls.map((call) => call.method)).toContain("link");
  });

  test("a failed hard link reports its error and leaves no candidate behind", async () => {
    const { platform, run } = project({
      safeFilesFailure: (call) => (call.method === "link" ? "EEXIST" : undefined),
    });
    expect(await fileFailure(run(createFile(ROOT, "MyApp.entitlements", "<plist/>")))).toBe(
      "EEXIST",
    );
    expect(platform.files).toEqual({ [`${ROOT}/${DOCUMENT}`]: "original" });
  });

  test("refuses a file that appears while the candidate is written", async () => {
    const destination = `${ROOT}/MyApp.entitlements`;
    const { platform, run } = project({
      onSafeFilesCall: (call, controls) => {
        if (call.method === "writeExclusive") controls.replace(destination, "user file");
      },
    });
    expect(await setupFailure(run(createFile(ROOT, "MyApp.entitlements", "<plist/>")))).toEqual({
      message: "A planned new file already exists. Review a fresh setup plan.",
      code: STALE,
    });
    expect(platform.files).toEqual({
      [`${ROOT}/${DOCUMENT}`]: "original",
      [destination]: "user file",
    });
  });
});

describe("replaceProject", () => {
  test("replaces the file and keeps a backup outside the app's folders", async () => {
    const { platform, run } = project();
    const backup = await value(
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
  });

  test("leaves an unchanged file and its identity alone", async () => {
    const { platform, run } = project();
    expect(
      await value(
        run(
          Effect.flatMap(snapshotFile(ROOT, DOCUMENT), (before) =>
            replaceProject(ROOT, before, "original"),
          ),
        ),
      ),
    ).toBeUndefined();
    expect(platform.safeFilesCalls.map((call) => call.method)).not.toContain("rename");
  });

  test("refuses a file replaced after its preview, even with the same contents", async () => {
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
    expect(await setupFailure(run(program))).toEqual({
      message: "The project changed after its preview. Review a fresh plan.",
      code: STALE,
    });
    expect(platform.files[`${ROOT}/${DOCUMENT}`]).toBe("original");
  });

  test("refuses a file replaced while the new copy is written, leaving no backup", async () => {
    const { platform, run } = project({
      onSafeFilesCall: (call, controls) => {
        if (call.method === "writeExclusive" && call.path.includes(".clerk-project-"))
          controls.replace(`${ROOT}/${DOCUMENT}`, "user edit");
      },
    });
    const program = Effect.flatMap(snapshotFile(ROOT, DOCUMENT), (before) =>
      replaceProject(ROOT, before, "edited"),
    );
    expect(await setupFailure(run(program))).toEqual({
      message: "The project changed after its preview. Review a fresh plan.",
      code: STALE,
    });
    expect(platform.files).toEqual({ [`${ROOT}/${DOCUMENT}`]: "user edit" });
  });

  test("a backup that fails to write is removed with its folders", async () => {
    const { platform, run } = project({
      safeFilesFailure: (call) =>
        call.method === "writeExclusive" && call.path.includes(".clerk-backup-")
          ? "ENOSPC"
          : undefined,
    });
    const program = Effect.flatMap(snapshotFile(ROOT, DOCUMENT), (before) =>
      replaceProject(ROOT, before, "edited"),
    );
    expect(await fileFailure(run(program))).toBe("ENOSPC");
    expect(platform.files).toEqual({ [`${ROOT}/${DOCUMENT}`]: "original" });
    expect(
      platform.safeFilesCalls
        .filter((call) => call.method === "removeDirectory")
        .map((call) => call.path),
    ).toEqual([`${ROOT}/.clerk/backups`, `${ROOT}/.clerk`]);
  });

  test("a replacement that doesn't complete leaves no backup or candidate behind", async () => {
    const { platform, run } = project({
      safeFilesFailure: (call) => (call.method === "rename" ? "ENOSPC" : undefined),
    });
    const program = Effect.flatMap(snapshotFile(ROOT, DOCUMENT), (before) =>
      replaceProject(ROOT, before, "edited"),
    );
    expect(await fileFailure(run(program))).toBe("ENOSPC");
    expect(platform.files).toEqual({ [`${ROOT}/${DOCUMENT}`]: "original" });
  });
});

describe("rollbackFiles", () => {
  test("restores previous bytes and removes new files, preserving later edits", async () => {
    const { platform, run } = project();
    const recovery = await value(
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
  });

  test("leaves a file the user edited after setup for review", async () => {
    const { platform, run } = project();
    const recovery = await value(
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
  });

  test("leaves a file it can't restore for review", async () => {
    const { platform, run } = project({
      safeFilesFailure: (call) =>
        call.method === "unlink" && call.path.endsWith("/new") ? "EACCES" : undefined,
    });
    const recovery = await value(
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
  });
});

// The guarded write over the live SafeFiles on real temporary directories: an
// atomic save between the read and the write gives the document a new
// identity, which the refusal has to see on a real disk too.
describe("replaceProject on the real disk", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  /** A real project root holding the document. */
  async function realProject() {
    const root = await realpath(await mkdtemp(join(tmpdir(), "clerk-ios-files-")));
    roots.push(root);
    await mkdir(join(root, "MyApp.xcodeproj"));
    await writeFile(join(root, DOCUMENT), "original");
    return root;
  }

  const runOn = <A, E>(
    safeFiles: SafeFiles["Service"],
    program: Effect.Effect<A, E, MainServices>,
  ) => runCommandEffect(program, fakePlatform({ safeFiles }).layer, "agent");

  /** An editor's atomic save over the document; answers the new file's inode. */
  async function saveOver(root: string, contents: string) {
    await writeFile(join(root, "replacement"), contents);
    await rename(join(root, "replacement"), join(root, DOCUMENT));
    return (await stat(join(root, DOCUMENT))).ino;
  }

  test("refuses a file replaced after its preview, even with the same contents", async () => {
    const root = await realProject();
    const before = await value(runOn(liveSafeFiles, snapshotFile(root, DOCUMENT)));
    const saved = await saveOver(root, "original");

    expect(
      await setupFailure(runOn(liveSafeFiles, replaceProject(root, before, "edited"))),
    ).toEqual({
      message: "The project changed after its preview. Review a fresh plan.",
      code: STALE,
    });
    expect(await readFile(join(root, DOCUMENT), "utf8")).toBe("original");
    expect((await stat(join(root, DOCUMENT))).ino).toBe(saved);
    expect(await readdir(root)).toEqual(["MyApp.xcodeproj"]);
  });

  test("refuses a file replaced while the new copy is written, leaving no backup", async () => {
    const root = await realProject();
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
    const before = await value(runOn(liveSafeFiles, snapshotFile(root, DOCUMENT)));

    expect(
      await setupFailure(runOn(savingMidWrite, replaceProject(root, before, "edited"))),
    ).toEqual({
      message: "The project changed after its preview. Review a fresh plan.",
      code: STALE,
    });
    expect(await readFile(join(root, DOCUMENT), "utf8")).toBe("user edit");
    expect((await stat(join(root, DOCUMENT))).ino).toBe(saved!);
    expect(await readdir(root)).toEqual(["MyApp.xcodeproj"]);
    expect(await readdir(join(root, "MyApp.xcodeproj"))).toEqual(["project.pbxproj"]);
  });
});
