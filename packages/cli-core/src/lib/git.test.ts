import { describe, expect, test } from "bun:test";
import { Effect, Exit, Option } from "effect";
import { ProjectFileError } from "./errors.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  notARepo,
  type SpawnedCommand,
} from "../test/lib/platform.ts";
import { Git } from "./git.ts";

const CWD = "/project/packages/web";

async function run<A, E>(
  program: Effect.Effect<A, E, Git>,
  spawn: FakePlatformOptions["spawn"],
  options: FakePlatformOptions = {},
) {
  const platform = fakePlatform({ spawn, ...options });
  const exit = await Effect.runPromiseExit(
    program.pipe(Effect.provide(Git.layer), Effect.provide(platform.layer)),
  );
  return { exit, spawned: platform.spawned, files: platform.files };
}

const inRepo = ({ args }: SpawnedCommand) =>
  args[0] === "rev-parse"
    ? { stdout: "/project\n/project/.git\n" }
    : { stdout: "git@github.com:acme/web.git\n" };

describe("Git", () => {
  test("repoRoot is the repository's top-level directory", async () => {
    const { exit } = await run(
      Git.use((git) => git.repoRoot(CWD)),
      inRepo,
    );

    expect(exit).toStrictEqual(Exit.succeed(Option.some("/project")));
  });

  test("repoRoot is None outside a repository", async () => {
    const { exit } = await run(
      Git.use((git) => git.repoRoot(CWD)),
      notARepo,
    );

    expect(exit).toStrictEqual(Exit.succeed(Option.none()));
  });

  test("lookups for one directory share a single git run", async () => {
    const { spawned } = await run(
      Git.use((git) =>
        Effect.all([git.repoRoot(CWD), git.repoIdentifier(CWD), git.normalizedRemote(CWD)]),
      ),
      inRepo,
    );

    expect(spawned.map(({ args }) => args[0])).toStrictEqual(["rev-parse", "remote"]);
  });
});

describe("Git.ensureGitignoreEntry", () => {
  const GITIGNORE = "/project/.gitignore";
  const ensure = Git.use((git) => git.ensureGitignoreEntry("/project", ".clerk/"));

  test("creates .gitignore with the entry when there is none", async () => {
    const { exit, files } = await run(ensure, notARepo);

    expect(exit).toStrictEqual(Exit.succeed(undefined));
    expect(files[GITIGNORE]).toBe(".clerk/\n");
  });

  test.each([
    ["ends with a newline", "node_modules\n", "node_modules\n.clerk/\n"],
    ["has no trailing newline", "node_modules", "node_modules\n.clerk/\n"],
  ])("appends the entry when the file %s", async (_, before, after) => {
    const { files } = await run(ensure, notARepo, { files: { [GITIGNORE]: before } });

    expect(files[GITIGNORE]).toBe(after);
  });

  test.each([
    ".clerk/",
    "/.clerk/",
    "/.clerk",
    ".clerk",
    ".clerk/*",
    ".clerk/**",
    "/.clerk/  ",
    "/.clerk/\r",
    "/.clerk/ \r",
  ])("leaves .gitignore unchanged when %p is already listed", async (existing) => {
    const before = `node_modules\n# clerk configuration (can include secrets)\n${existing}\n`;
    const { files } = await run(ensure, notARepo, { files: { [GITIGNORE]: before } });

    expect(files[GITIGNORE]).toBe(before);
  });

  test.each([
    ["a commented-out entry", "# .clerk/\n"],
    ["a negated entry", "!.clerk/\n"],
    ["an entry with leading whitespace", "  /.clerk/\n"],
    ["an entry with a trailing tab", "/.clerk/\t\n"],
    ["an entry that a later negation re-includes", "/.clerk/\n!.clerk/\n"],
    ["a nested path", "apps/web/.clerk/\n"],
  ])("appends the entry when the file only has %s", async (_, before) => {
    const { files } = await run(ensure, notARepo, { files: { [GITIGNORE]: before } });

    expect(files[GITIGNORE]).toBe(`${before}.clerk/\n`);
  });

  test("leaves .gitignore unchanged when the entry follows a negation", async () => {
    const before = "!.clerk/\n/.clerk/\n";
    const { files } = await run(ensure, notARepo, { files: { [GITIGNORE]: before } });

    expect(files[GITIGNORE]).toBe(before);
  });

  test("fails with ProjectFileError when the file can't be written", async () => {
    const { exit } = await run(ensure, notARepo, { unwritable: [GITIGNORE] });

    const error = failureOf(exit);
    expect(error).toBeInstanceOf(ProjectFileError);
    expect(error).toMatchObject({ path: GITIGNORE });
  });
});

describe("Git.hasUncommittedChanges", () => {
  const dirty = Git.use((git) => git.hasUncommittedChanges(CWD));

  test("is true when `git status --porcelain` lists anything", async () => {
    const { exit, spawned } = await run(dirty, () => ({ stdout: " M src/index.ts\n" }));

    expect(exit).toStrictEqual(Exit.succeed(true));
    expect(spawned).toStrictEqual([{ command: "git", args: ["status", "--porcelain"], cwd: CWD }]);
  });

  test("is false for a clean working tree", async () => {
    const { exit } = await run(dirty, () => ({ stdout: "\n" }));

    expect(exit).toStrictEqual(Exit.succeed(false));
  });

  test("is false when git can't run", async () => {
    const { exit } = await run(dirty, () => ({ notFound: true }));

    expect(exit).toStrictEqual(Exit.succeed(false));
  });
});

const OWN_REPOSITORY = {
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_NAMESPACE: undefined,
  GIT_PREFIX: undefined,
};

describe("Git.fileStatus", () => {
  const status = Git.use((git) => git.fileStatus(CWD, "app[A]/src/clerk.xml"));

  test("reads the path literally, without the variables that pin git to another repository", async () => {
    const { exit, spawned } = await run(status, () => ({ stdout: " M app[A]/src/clerk.xml\n" }));

    expect(exit).toStrictEqual(Exit.succeed("dirty"));
    expect(spawned).toStrictEqual([
      {
        command: "git",
        args: ["--literal-pathspecs", "status", "--porcelain", "--", "app[A]/src/clerk.xml"],
        cwd: CWD,
        env: OWN_REPOSITORY,
      },
    ]);
  });

  test("is clean for an unchanged path", async () => {
    const { exit } = await run(status, () => ({ stdout: "" }));

    expect(exit).toStrictEqual(Exit.succeed("clean"));
  });

  test.each([
    ["outside a repository", () => ({ exitCode: 128 })],
    ["when git can't run", () => ({ notFound: true })],
  ] as const)("is unknown %s", async (_, spawn) => {
    const { exit } = await run(status, spawn);

    expect(exit).toStrictEqual(Exit.succeed("unknown"));
  });
});

describe("Git.tracks", () => {
  const tracked = Git.use((git) => git.tracks(CWD, "App/App.entitlements"));

  test("is true when git tracks the file as a normal entry", async () => {
    const { exit, spawned } = await run(tracked, () => ({ stdout: "H App/App.entitlements\n" }));

    expect(exit).toStrictEqual(Exit.succeed(true));
    expect(spawned).toStrictEqual([
      {
        command: "git",
        args: [
          "--literal-pathspecs",
          "ls-files",
          "-v",
          "--error-unmatch",
          "--",
          "App/App.entitlements",
        ],
        cwd: CWD,
        env: OWN_REPOSITORY,
      },
    ]);
  });

  test.each([
    ["assume-unchanged", "h App/App.entitlements\n"],
    ["skip-worktree", "S App/App.entitlements\n"],
  ])("is false for a %s entry, whose edits git hides", async (_, stdout) => {
    const { exit } = await run(tracked, () => ({ stdout }));

    expect(exit).toStrictEqual(Exit.succeed(false));
  });

  test("is false for an untracked file", async () => {
    const { exit } = await run(tracked, () => ({ exitCode: 1 }));

    expect(exit).toStrictEqual(Exit.succeed(false));
  });

  test("is false when git can't run", async () => {
    const { exit } = await run(tracked, () => ({ notFound: true }));

    expect(exit).toStrictEqual(Exit.succeed(false));
  });
});
