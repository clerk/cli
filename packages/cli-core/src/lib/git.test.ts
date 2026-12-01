import { describe, expect, it } from "@effect/vitest";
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

const run = <A, E>(
  program: Effect.Effect<A, E, Git>,
  spawn: FakePlatformOptions["spawn"],
  options: FakePlatformOptions = {},
) =>
  Effect.gen(function* () {
    const platform = fakePlatform({ spawn, ...options });
    const exit = yield* Effect.exit(
      program.pipe(Effect.provide(Git.layer), Effect.provide(platform.layer)),
    );
    return { exit, spawned: platform.spawned, files: platform.files };
  });

const inRepo = ({ args }: SpawnedCommand) =>
  args[0] === "rev-parse"
    ? { stdout: "/project\n/project/.git\n" }
    : { stdout: "git@github.com:acme/web.git\n" };

describe("Git", () => {
  it.effect("repoRoot is the repository's top-level directory", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(
        Git.use((git) => git.repoRoot(CWD)),
        inRepo,
      );

      expect(exit).toStrictEqual(Exit.succeed(Option.some("/project")));
    }),
  );

  it.effect("repoRoot is None outside a repository", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(
        Git.use((git) => git.repoRoot(CWD)),
        notARepo,
      );

      expect(exit).toStrictEqual(Exit.succeed(Option.none()));
    }),
  );

  it.effect("lookups for one directory share a single git run", () =>
    Effect.gen(function* () {
      const { spawned } = yield* run(
        Git.use((git) =>
          Effect.all([git.repoRoot(CWD), git.repoIdentifier(CWD), git.normalizedRemote(CWD)]),
        ),
        inRepo,
      );

      expect(spawned.map(({ args }) => args[0])).toStrictEqual(["rev-parse", "remote"]);
    }),
  );
});

describe("Git.ensureGitignoreEntry", () => {
  const GITIGNORE = "/project/.gitignore";
  const ensure = Git.use((git) => git.ensureGitignoreEntry("/project", ".clerk/"));

  it.effect("creates .gitignore with the entry when there is none", () =>
    Effect.gen(function* () {
      const { exit, files } = yield* run(ensure, notARepo);

      expect(exit).toStrictEqual(Exit.succeed(undefined));
      expect(files[GITIGNORE]).toBe(".clerk/\n");
    }),
  );

  it.effect.each<[string, string, string]>([
    ["ends with a newline", "node_modules\n", "node_modules\n.clerk/\n"],
    ["has no trailing newline", "node_modules", "node_modules\n.clerk/\n"],
  ])("appends the entry when the file %s", ([, before, after]) =>
    Effect.gen(function* () {
      const { files } = yield* run(ensure, notARepo, { files: { [GITIGNORE]: before } });

      expect(files[GITIGNORE]).toBe(after);
    }),
  );

  it.effect.each([
    ".clerk/",
    "/.clerk/",
    "/.clerk",
    ".clerk",
    ".clerk/*",
    ".clerk/**",
    "/.clerk/  ",
    "/.clerk/\r",
    "/.clerk/ \r",
  ])("leaves .gitignore unchanged when %p is already listed", (existing) =>
    Effect.gen(function* () {
      const before = `node_modules\n# clerk configuration (can include secrets)\n${existing}\n`;
      const { files } = yield* run(ensure, notARepo, { files: { [GITIGNORE]: before } });

      expect(files[GITIGNORE]).toBe(before);
    }),
  );

  it.effect.each<[string, string]>([
    ["a commented-out entry", "# .clerk/\n"],
    ["a negated entry", "!.clerk/\n"],
    ["an entry with leading whitespace", "  /.clerk/\n"],
    ["an entry with a trailing tab", "/.clerk/\t\n"],
    ["an entry that a later negation re-includes", "/.clerk/\n!.clerk/\n"],
    ["a nested path", "apps/web/.clerk/\n"],
  ])("appends the entry when the file only has %s", ([, before]) =>
    Effect.gen(function* () {
      const { files } = yield* run(ensure, notARepo, { files: { [GITIGNORE]: before } });

      expect(files[GITIGNORE]).toBe(`${before}.clerk/\n`);
    }),
  );

  it.effect("leaves .gitignore unchanged when the entry follows a negation", () =>
    Effect.gen(function* () {
      const before = "!.clerk/\n/.clerk/\n";
      const { files } = yield* run(ensure, notARepo, { files: { [GITIGNORE]: before } });

      expect(files[GITIGNORE]).toBe(before);
    }),
  );

  it.effect("fails with ProjectFileError when the file can't be written", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(ensure, notARepo, { unwritable: [GITIGNORE] });

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(ProjectFileError);
      expect(error).toMatchObject({ path: GITIGNORE });
    }),
  );
});

describe("Git.hasUncommittedChanges", () => {
  const dirty = Git.use((git) => git.hasUncommittedChanges(CWD));

  it.effect("is true when `git status --porcelain` lists anything", () =>
    Effect.gen(function* () {
      const { exit, spawned } = yield* run(dirty, () => ({ stdout: " M src/index.ts\n" }));

      expect(exit).toStrictEqual(Exit.succeed(true));
      expect(spawned).toStrictEqual([
        { command: "git", args: ["status", "--porcelain"], cwd: CWD },
      ]);
    }),
  );

  it.effect("is false for a clean working tree", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(dirty, () => ({ stdout: "\n" }));

      expect(exit).toStrictEqual(Exit.succeed(false));
    }),
  );

  it.effect("is false when git can't run", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(dirty, () => ({ notFound: true }));

      expect(exit).toStrictEqual(Exit.succeed(false));
    }),
  );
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

  it.effect(
    "reads the path literally, without the variables that pin git to another repository",
    () =>
      Effect.gen(function* () {
        const { exit, spawned } = yield* run(status, () => ({
          stdout: " M app[A]/src/clerk.xml\n",
        }));

        expect(exit).toStrictEqual(Exit.succeed("dirty"));
        expect(spawned).toStrictEqual([
          {
            command: "git",
            args: ["--literal-pathspecs", "status", "--porcelain", "--", "app[A]/src/clerk.xml"],
            cwd: CWD,
            env: OWN_REPOSITORY,
          },
        ]);
      }),
  );

  it.effect("is clean for an unchanged path", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(status, () => ({ stdout: "" }));

      expect(exit).toStrictEqual(Exit.succeed("clean"));
    }),
  );

  it.effect.each([
    ["outside a repository", () => ({ exitCode: 128 })],
    ["when git can't run", () => ({ notFound: true })],
  ] as const)("is unknown %s", ([, spawn]) =>
    Effect.gen(function* () {
      const { exit } = yield* run(status, spawn);

      expect(exit).toStrictEqual(Exit.succeed("unknown"));
    }),
  );
});

describe("Git.tracks", () => {
  const tracked = Git.use((git) => git.tracks(CWD, "App/App.entitlements"));

  it.effect("is true when git tracks the file as a normal entry", () =>
    Effect.gen(function* () {
      const { exit, spawned } = yield* run(tracked, () => ({ stdout: "H App/App.entitlements\n" }));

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
    }),
  );

  it.effect.each([
    ["assume-unchanged", "h App/App.entitlements\n"],
    ["skip-worktree", "S App/App.entitlements\n"],
  ])("is false for a %s entry, whose edits git hides", ([, stdout]) =>
    Effect.gen(function* () {
      const { exit } = yield* run(tracked, () => ({ stdout }));

      expect(exit).toStrictEqual(Exit.succeed(false));
    }),
  );

  it.effect("is false for an untracked file", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(tracked, () => ({ exitCode: 1 }));

      expect(exit).toStrictEqual(Exit.succeed(false));
    }),
  );

  it.effect("is false when git can't run", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(tracked, () => ({ notFound: true }));

      expect(exit).toStrictEqual(Exit.succeed(false));
    }),
  );
});
