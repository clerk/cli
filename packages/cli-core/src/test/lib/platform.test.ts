import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, FileSystem } from "effect";
import { inMemoryFileSystem } from "./platform.ts";

const run = <A, E>(
  fs: FileSystem.FileSystem,
  program: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>,
) => Effect.exit(program(fs));

describe("inMemoryFileSystem", () => {
  it.effect("writes and reads follow a link to its target", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = { "/dotfiles/config.json": "old" };
      const links: Record<string, string> = {
        "/home/config.json": "/dotfiles/config.json",
      };

      const exit = yield* run(inMemoryFileSystem(files, [], [], [], links), (fs) =>
        fs.writeFileString("/home/config.json", "new").pipe(
          Effect.andThen(fs.readFile("/home/config.json")),
          Effect.map((bytes) => new TextDecoder().decode(bytes)),
        ),
      );

      expect(exit).toStrictEqual(Exit.succeed("new"));
      expect(files).toStrictEqual({ "/dotfiles/config.json": "new" });
      expect(links).toStrictEqual({
        "/home/config.json": "/dotfiles/config.json",
      });
    }),
  );

  it.effect("a write through a dangling link creates its target", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {};
      const links: Record<string, string> = {
        "/home/config.json": "/dotfiles/config.json",
      };

      yield* run(inMemoryFileSystem(files, [], [], [], links), (fs) =>
        fs.writeFileString("/home/config.json", "new"),
      );

      expect(files).toStrictEqual({ "/dotfiles/config.json": "new" });
    }),
  );

  it.effect("renaming a file onto a link replaces the link, as rename(2) does", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {
        "/dotfiles/config.json": "old",
        "/home/tmp": "new",
      };
      const links: Record<string, string> = {
        "/home/config.json": "/dotfiles/config.json",
      };

      yield* run(inMemoryFileSystem(files, [], [], [], links), (fs) =>
        fs.rename("/home/tmp", "/home/config.json"),
      );

      expect(links).toStrictEqual({});
      expect(files).toStrictEqual({
        "/dotfiles/config.json": "old",
        "/home/config.json": "new",
      });
    }),
  );

  it.effect("rename follows links among the folders", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = { "/real/tmp": "new" };
      const links: Record<string, string> = { "/home": "/real" };

      yield* run(inMemoryFileSystem(files, [], [], [], links), (fs) =>
        fs.rename("/home/tmp", "/home/config.json"),
      );

      expect(files).toStrictEqual({ "/real/config.json": "new" });
    }),
  );

  it.effect("readLink reads a link's target and fails for a file", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = { "/home/file": "" };
      const fs = inMemoryFileSystem(files, [], [], [], {
        "/home/link": "/dangling",
      });

      expect(yield* run(fs, (fs) => fs.readLink("/home/link"))).toStrictEqual(
        Exit.succeed("/dangling"),
      );
      expect(Exit.isFailure(yield* run(fs, (fs) => fs.readLink("/home/file")))).toBe(true);
    }),
  );

  it.effect("stat reports the mode chmod set, through links, and writes keep it", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = { "/dotfiles/config.json": "old" };
      const modes: Record<string, number> = {};
      const fs = inMemoryFileSystem(
        files,
        [],
        [],
        [],
        { "/home/config.json": "/dotfiles/config.json" },
        modes,
      );

      const exit = yield* run(fs, (fs) =>
        fs.chmod("/home/config.json", 0o600).pipe(
          Effect.andThen(fs.writeFileString("/dotfiles/config.json", "new")),
          Effect.andThen(fs.stat("/home/config.json")),
          Effect.map((info) => info.mode),
        ),
      );

      expect(exit).toStrictEqual(Exit.succeed(0o600));
      expect(modes).toStrictEqual({ "/dotfiles/config.json": 0o600 });
    }),
  );

  it.effect("a new file is 0o644 and rename carries a file's mode", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {};
      const modes: Record<string, number> = {};
      const fs = inMemoryFileSystem(files, [], [], [], {}, modes);

      const exit = yield* run(fs, (fs) =>
        Effect.gen(function* () {
          yield* fs.writeFileString("/a", "");
          const fresh = (yield* fs.stat("/a")).mode;
          yield* fs.chmod("/a", 0o600);
          yield* fs.rename("/a", "/b");
          return [fresh, (yield* fs.stat("/b")).mode];
        }),
      );

      expect(exit).toStrictEqual(Exit.succeed([0o644, 0o600]));
      expect(modes).toStrictEqual({ "/b": 0o600 });
    }),
  );

  it.effect.each<[label: string, target: string, real: string]>([
    ["a sibling", "dotfiles/config.json", "/home/dotfiles/config.json"],
    ["a parent's child", "../dotfiles/config.json", "/dotfiles/config.json"],
  ])("a relative link target names %s of the link's folder", ([, target, real]) =>
    Effect.gen(function* () {
      const files: Record<string, string> = { [real]: "old" };
      const links: Record<string, string> = { "/home/config.json": target };

      const exit = yield* run(inMemoryFileSystem(files, [], [], [], links), (fs) =>
        fs
          .writeFileString("/home/config.json", "new")
          .pipe(Effect.andThen(fs.realPath("/home/config.json"))),
      );

      expect(exit).toStrictEqual(Exit.succeed(real));
      expect(files).toStrictEqual({ [real]: "new" });
    }),
  );

  it.effect("a write that creates a file gives it the mode asked for, less the umask", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = { "/home/old": "" };
      const modes: Record<string, number> = {};
      const fs = inMemoryFileSystem(files, [], [], [], {}, modes);

      const exit = yield* run(fs, (fs) =>
        Effect.gen(function* () {
          yield* fs.writeFileString("/home/secret", "", { mode: 0o600 });
          yield* fs.writeFileString("/home/shared", "", { mode: 0o666 });
          // `mode` applies only on create, as with open(2).
          yield* fs.writeFileString("/home/old", "", { mode: 0o600 });
          return yield* Effect.forEach(["/home/secret", "/home/shared", "/home/old"], (path) =>
            Effect.map(fs.stat(path), (info) => info.mode),
          );
        }),
      );

      expect(exit).toStrictEqual(Exit.succeed([0o600, 0o644, 0o644]));
    }),
  );

  it.effect(
    "a read-only folder refuses new, renamed, and removed entries but keeps its files writable",
    () =>
      Effect.gen(function* () {
        const files: Record<string, string> = { "/ro/config.json": "old", "/rw/tmp": "" };
        const fs = inMemoryFileSystem(files, [], ["/ro"]);

        const [create, rename, remove, update] = yield* Effect.all(
          [
            run(fs, (fs) => fs.writeFileString("/ro/new.json", "")),
            run(fs, (fs) => fs.rename("/rw/tmp", "/ro/config.json")),
            run(fs, (fs) => fs.remove("/ro/config.json")),
            run(fs, (fs) => fs.writeFileString("/ro/config.json", "new")),
          ],
          { concurrency: "unbounded" },
        );

        expect([create, rename, remove].map(Exit.isFailure)).toStrictEqual([true, true, true]);
        expect(update).toStrictEqual(Exit.succeed(undefined));
        expect(files).toStrictEqual({ "/ro/config.json": "new", "/rw/tmp": "" });
      }),
  );

  it.effect("remove deletes a link, not its target", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = { "/dotfiles/config.json": "old" };
      const links: Record<string, string> = {
        "/home/config.json": "/dotfiles/config.json",
      };

      yield* run(inMemoryFileSystem(files, [], [], [], links), (fs) =>
        fs.remove("/home/config.json"),
      );

      expect(links).toStrictEqual({});
      expect(files).toStrictEqual({ "/dotfiles/config.json": "old" });
    }),
  );
});
