import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vitest";
import { Git } from "../../../lib/git.ts";
import { Log } from "../../../lib/log.ts";

// The per-file checks native setup makes before and after editing a project, against real
// repositories: what git reads for a path is the behaviour under test. The test setup clears
// the inherited variables that pin Git to a repository, and removes its temp dir (where these
// repositories live) when the file's tests finish.
const live = Git.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      BunChildProcessSpawner.layer.pipe(
        Layer.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
      ),
      BunFileSystem.layer,
      Log.layer,
    ),
  ),
);
const gitStatus = (root: string, path: string) =>
  Git.use((git) => git.fileStatus(root, path)).pipe(Effect.provide(live));
const gitTracked = (root: string, path: string) =>
  Git.use((git) => git.tracks(root, path)).pipe(Effect.provide(live));

const tempRoot = Effect.promise(() => mkdtemp(join(tmpdir(), "clerk-native-files-")));

const repoWithTrackedFile = (tracked: string) =>
  Effect.gen(function* () {
    const root = yield* tempRoot;
    yield* Effect.promise(async () => {
      await mkdir(join(root, tracked, ".."), { recursive: true });
      await writeFile(join(root, tracked), "tracked\n");
      await Bun.$`git init -q && git add -A && git -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -qm init`
        .cwd(root)
        .quiet();
    });
    return root;
  });

// Real subprocesses: run on the live clock.
describe("native file git checks", () => {
  it.live(
    "read a path with glob characters literally, not as a pattern matching another file",
    () =>
      Effect.gen(function* () {
        const root = yield* repoWithTrackedFile("appA/src/clerk.xml");
        const untracked = "app[A]/src/clerk.xml";
        yield* Effect.promise(async () => {
          await mkdir(join(root, "app[A]/src"), { recursive: true });
          await writeFile(join(root, untracked), "untracked\n");
        });

        expect(yield* gitTracked(root, untracked)).toBe(false);
        expect(yield* gitStatus(root, untracked)).toBe("dirty");
        expect(yield* gitTracked(root, "appA/src/clerk.xml")).toBe(true);
        expect(yield* gitStatus(root, "appA/src/clerk.xml")).toBe("clean");
      }),
  );

  it.live("ignore an inherited GIT_DIR and GIT_WORK_TREE that point at another repository", () =>
    Effect.gen(function* () {
      // A hook of `other` running the CLI inherits variables that pin Git to `other`, where the
      // same path is clean and tracked; the project's own copy is edited.
      const other = yield* repoWithTrackedFile("app/src/clerk.xml");
      const root = yield* repoWithTrackedFile("app/src/clerk.xml");
      yield* Effect.promise(() => writeFile(join(root, "app/src/clerk.xml"), "edited\n"));
      vi.stubEnv("GIT_DIR", join(other, ".git"));
      vi.stubEnv("GIT_WORK_TREE", other);

      expect(yield* gitStatus(root, "app/src/clerk.xml")).toBe("dirty");
      expect(yield* gitTracked(root, "app/src/clerk.xml")).toBe(true);
      yield* Effect.promise(() => writeFile(join(root, "app/src/untracked.xml"), "new\n"));
      expect(yield* gitTracked(root, "app/src/untracked.xml")).toBe(false);
    }),
  );

  it.live("read a folder outside any repository as unknown", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      yield* Effect.promise(() => writeFile(join(root, "clerk.xml"), "new\n"));

      expect(yield* gitStatus(root, "clerk.xml")).toBe("unknown");
      expect(yield* gitTracked(root, "clerk.xml")).toBe(false);
    }),
  );
});
