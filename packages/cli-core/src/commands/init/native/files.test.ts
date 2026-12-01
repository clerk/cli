import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Effect, Layer } from "effect";
import { Git, REPOSITORY_SELECTING_GIT_VARS } from "../../../lib/git.ts";
import { Log } from "../../../lib/log.ts";

// The per-file checks native setup makes before and after editing a project, against real
// repositories: what git reads for a path is the behaviour under test.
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
const gitStatus = async (root: string, path: string) =>
  Effect.runPromise(Git.use((git) => git.fileStatus(root, path)).pipe(Effect.provide(live)));
const gitTracked = async (root: string, path: string) =>
  Effect.runPromise(Git.use((git) => git.tracks(root, path)).pipe(Effect.provide(live)));

const roots: string[] = [];
const inheritedGitEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const name of Object.keys(process.env).filter((key) =>
    (REPOSITORY_SELECTING_GIT_VARS as ReadonlyArray<string>).includes(key),
  )) {
    inheritedGitEnv[name] = process.env[name];
    delete process.env[name];
  }
});
afterAll(() => Object.assign(process.env, inheritedGitEnv));
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function repoWithTrackedFile(tracked: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "clerk-native-files-"));
  roots.push(root);
  await mkdir(join(root, tracked, ".."), { recursive: true });
  await writeFile(join(root, tracked), "tracked\n");
  await Bun.$`git init -q && git add -A && git -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -qm init`
    .cwd(root)
    .quiet();
  return root;
}

describe("native file git checks", () => {
  test("read a path with glob characters literally, not as a pattern matching another file", async () => {
    const root = await repoWithTrackedFile("appA/src/clerk.xml");
    const untracked = "app[A]/src/clerk.xml";
    await mkdir(join(root, "app[A]/src"), { recursive: true });
    await writeFile(join(root, untracked), "untracked\n");

    expect(await gitTracked(root, untracked)).toBe(false);
    expect(await gitStatus(root, untracked)).toBe("dirty");
    expect(await gitTracked(root, "appA/src/clerk.xml")).toBe(true);
    expect(await gitStatus(root, "appA/src/clerk.xml")).toBe("clean");
  });

  test("ignore an inherited GIT_DIR and GIT_WORK_TREE that point at another repository", async () => {
    // A hook of `other` running the CLI inherits variables that pin Git to `other`, where the
    // same path is clean and tracked; the project's own copy is edited.
    const other = await repoWithTrackedFile("app/src/clerk.xml");
    const root = await repoWithTrackedFile("app/src/clerk.xml");
    await writeFile(join(root, "app/src/clerk.xml"), "edited\n");
    process.env.GIT_DIR = join(other, ".git");
    process.env.GIT_WORK_TREE = other;
    try {
      expect(await gitStatus(root, "app/src/clerk.xml")).toBe("dirty");
      expect(await gitTracked(root, "app/src/clerk.xml")).toBe(true);
      await writeFile(join(root, "app/src/untracked.xml"), "new\n");
      expect(await gitTracked(root, "app/src/untracked.xml")).toBe(false);
    } finally {
      delete process.env.GIT_DIR;
      delete process.env.GIT_WORK_TREE;
    }
  });

  test("read a folder outside any repository as unknown", async () => {
    const root = await mkdtemp(join(tmpdir(), "clerk-native-files-"));
    roots.push(root);
    await writeFile(join(root, "clerk.xml"), "new\n");

    expect(await gitStatus(root, "clerk.xml")).toBe("unknown");
    expect(await gitTracked(root, "clerk.xml")).toBe(false);
  });
});
