import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, FileSystem } from "effect";
import { toFailure, UsageError } from "../../../lib/errors.ts";
import { realFileSystem } from "../test-helpers.ts";
import type { SourceEntry } from "../types.ts";
import { loadCustomSource as loadEffect, validateSource as validateEffect } from "./load-custom.ts";
import { __resetCustomSourcesForTesting } from "./registry.ts";
import { resolveSource as resolveEffect } from "./resolve.ts";

// The file's own temp dir (see `src/test/setup.ts`), removed after the file.
const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-custom-")));
let counter = 0;

/**
 * Runs a load on the real disk, failing with the message the global handler
 * would print. Forgets the sources it registered when it ends.
 */
const onDisk = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
  effect.pipe(
    Effect.provideService(FileSystem.FileSystem, realFileSystem()),
    Effect.exit,
    Effect.flatMap((exit) =>
      Exit.isFailure(exit)
        ? Effect.fail(toFailure(Cause.squash(exit.cause)).message)
        : Effect.succeed(exit.value),
    ),
    Effect.ensuring(Effect.sync(__resetCustomSourcesForTesting)),
  );

const loadCustomSource = (file: string) => onDisk(loadEffect(file, { cwd: workDir }));
const resolveSource = (value: string) => onDisk(resolveEffect(value, { cwd: workDir }));

/** Validates synchronously, throwing the tagged failure. */
function validateSource(value: unknown, file: string, reserved?: readonly string[]): SourceEntry {
  const result = Effect.runSync(Effect.result(validateEffect(value, file, reserved)));
  if (result._tag === "Failure") throw result.failure;
  return result.success;
}

/**
 * Writes a source file with a unique name.
 *
 * Names must not repeat: a dynamic `import()` caches by URL, so reusing one
 * would silently return the previous test's module.
 */
function writeSource(source: string, ext = "ts"): string {
  const name = `custom-${counter++}.${ext}`;
  fs.writeFileSync(path.join(workDir, name), source);
  return `./${name}`;
}

const VALID = `export default {
  key: "myplatform",
  label: "My Platform",
  description: "Exports from My Platform.",
  transformer: { account_ref: "userId", contact_email: "email" },
  carries: {
    passwords: { level: "no", note: "None." },
    mfa: { level: "no", note: "None." },
    metadata: { level: "no", note: "None." },
  },
};`;

describe("loadCustomSource", () => {
  it.effect("loads a user-authored TypeScript source", () =>
    Effect.gen(function* () {
      const entry = yield* loadCustomSource(writeSource(VALID));

      expect(entry).toMatchObject({
        key: "myplatform",
        label: "My Platform",
        transformer: { account_ref: "userId", contact_email: "email" },
      });
    }),
  );

  it.effect("loads plain JavaScript too", () =>
    Effect.gen(function* () {
      const entry = yield* loadCustomSource(writeSource(VALID, "js"));
      expect(entry.key).toBe("myplatform");
    }),
  );

  // The file is the user's own code; the CLI must transpile whatever they wrote.
  it.effect("transpiles TypeScript syntax the runtime has to strip", () =>
    Effect.gen(function* () {
      const entry = yield* loadCustomSource(
        writeSource(`
          interface Entry { key: string; label: string; transformer: Record<string, string>; carries: unknown }
          const mapping = { my_id: "userId" } as const;
          const custom: Entry = { key: "tsplatform", label: "TS", transformer: { ...mapping }, carries: { passwords: { level: "no", note: "-" }, mfa: { level: "no", note: "-" }, metadata: { level: "no", note: "-" } } };
          export default custom satisfies Entry;
        `),
      );
      expect(entry.key).toBe("tsplatform");
    }),
  );

  it.effect("carries the optional hooks through", () =>
    Effect.gen(function* () {
      const entry = yield* loadCustomSource(
        writeSource(`export default {
          key: "hooked", label: "Hooked",
          transformer: { id: "userId" },
          carries: { passwords: { level: "no", note: "-" }, mfa: { level: "no", note: "-" }, metadata: { level: "no", note: "-" } },
          defaults: { passwordHasher: "bcrypt" },
          postTransform: (user) => { user.firstName = "set"; },
        };`),
      );

      expect(entry.defaults).toEqual({ passwordHasher: "bcrypt" });
      const user: Record<string, unknown> = {};
      entry.postTransform?.(user, {});
      expect(user.firstName).toBe("set");
    }),
  );

  it.effect("supplies a description when the author omitted one", () =>
    Effect.gen(function* () {
      const entry = yield* loadCustomSource(
        writeSource(
          `export default { key: "bare", label: "Bare", transformer: { id: "userId" }, carries: { passwords: { level: "no", note: "-" }, mfa: { level: "no", note: "-" }, metadata: { level: "no", note: "-" } } };`,
        ),
      );
      expect(entry.description).toBe("Custom source");
    }),
  );

  it.effect("reports a path that is not there", () =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(loadCustomSource("./nope.ts"))).toMatch(/No source file at/);
    }),
  );

  it.effect("reports a directory given instead of a file", () =>
    Effect.gen(function* () {
      fs.mkdirSync(path.join(workDir, "adir"), { recursive: true });
      expect(yield* Effect.flip(loadCustomSource("./adir"))).toMatch(/is a directory/);
    }),
  );

  // `--source` hashes the file before loading it, and reading a directory
  // threw a raw EISDIR ahead of the usage error.
  it.effect("--source reports a directory as a usage error, not EISDIR", () =>
    Effect.gen(function* () {
      fs.mkdirSync(path.join(workDir, "adir"), { recursive: true });
      expect(yield* Effect.flip(resolveSource("./adir"))).toMatch(/is a directory/);
    }),
  );

  it.effect("reports a file that does not parse, quoting the syntax error", () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(loadCustomSource(writeSource("export default { key: ,,, }"))),
      ).toMatch(/Could not load/);
    }),
  );

  it.effect("reports a file that throws while loading", () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          loadCustomSource(writeSource(`throw new Error("boom"); export default {};`)),
        ),
      ).toMatch(/Could not load .*boom/s);
    }),
  );

  it.effect("points at a named export when the default is missing", () =>
    Effect.gen(function* () {
      const file = writeSource(
        `export const myPlatform = { key: "x", label: "X", transformer: { a: "userId" } };`,
      );

      expect(yield* Effect.flip(loadCustomSource(file))).toMatch(
        /has no default export.*`myPlatform`.*did you mean `export default`/s,
      );
    }),
  );

  it.effect("reports a missing default with no named exports to suggest", () =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(loadCustomSource(writeSource("const unused = 1;")))).toMatch(
        /has no default export\.$/m,
      );
    }),
  );
});

describe("validateSource", () => {
  const valid = {
    key: "myplatform",
    label: "My Platform",
    transformer: { account_ref: "userId" },
    carries: {
      passwords: { level: "no", note: "None." },
      mfa: { level: "no", note: "None." },
      metadata: { level: "no", note: "None." },
    },
  };

  it("accepts a minimal valid entry", () => {
    expect(validateSource(valid, "f.ts").key).toBe("myplatform");
  });

  // The old migration-tool's docs say nothing about this file, and an agent
  // with only the CLI learns the format from wherever the error points.
  it("points a rejection at how to write a source", () => {
    try {
      validateSource(null, "f.ts");
      throw new Error("expected a rejection");
    } catch (error) {
      expect((error as UsageError).docsUrl).toContain(
        "docs/guides/development/migrating/custom-source",
      );
    }
  });

  it.each([
    ["a null default export", null, /is null, not an object/],
    ["a number default export", 42, /is number, not an object/],
    ["a string default export", "nope", /is string, not an object/],
  ])("rejects %s", (_label, value, expected) => {
    expect(() => validateSource(value, "f.ts")).toThrow(expected);
  });

  it.each([
    ["key", { ...valid, key: undefined }],
    ["key", { ...valid, key: "" }],
    ["key", { ...valid, key: "   " }],
    ["key", { ...valid, key: 7 }],
    ["label", { ...valid, label: undefined }],
    ["label", { ...valid, label: "" }],
  ])("rejects a bad %s naming the field", (field, value) => {
    expect(() => validateSource(value, "f.ts")).toThrow(new RegExp(`\`${field}\``));
  });

  it("rejects a non-string description", () => {
    expect(() => validateSource({ ...valid, description: 7 }, "f.ts")).toThrow(
      /`description` must be a string/,
    );
  });

  it.each([
    ["missing", { ...valid, transformer: undefined }],
    ["null", { ...valid, transformer: null }],
    ["an array", { ...valid, transformer: [] }],
    ["a string", { ...valid, transformer: "id" }],
  ])("rejects a transformer mapping that is %s", (_label, value) => {
    expect(() => validateSource(value, "f.ts")).toThrow(/`transformer`|`transformer\./);
  });

  it("names the offending entry when a mapping target is not a field name", () => {
    expect(() =>
      validateSource({ ...valid, transformer: { account_ref: "userId", bad: 7 } }, "f.ts"),
    ).toThrow(/`transformer.bad` must map to a Clerk field name, got number/);
  });

  // Without it the import runs to completion and creates every user with no
  // external_id — which is what makes a migration reversible.
  it("rejects a mapping with no userId target", () => {
    expect(() => validateSource({ ...valid, transformer: { a: "email" } }, "f.ts")).toThrow(
      /no source field maps to `userId`/,
    );
  });

  it.each([
    ["defaults", { ...valid, defaults: "nope" }],
    ["preTransform", { ...valid, preTransform: "nope" }],
    ["postTransform", { ...valid, postTransform: 7 }],
  ])("rejects a %s of the wrong type", (field, value) => {
    expect(() => validateSource(value, "f.ts")).toThrow(new RegExp(`\`${field}\``));
  });

  // `migrate sources` wraps each caveat as text: a number crashed it, and a
  // string printed one bullet per character.
  it.each([
    ["a non-string caveat", [42]],
    ["a string instead of a list", "text"],
  ])("rejects caveats holding %s", (_label, caveats) => {
    expect(() => validateSource({ ...valid, caveats }, "f.ts")).toThrow(
      /`caveats` must be an array of strings/,
    );
  });

  it.each([["clerk"], ["auth0"], ["supabase"]])(
    "rejects %s, which would shadow a built-in",
    (key) => {
      expect(() =>
        validateSource({ ...valid, key }, "f.ts", ["clerk", "auth0", "supabase"]),
      ).toThrow(/already a built-in source/);
    },
  );

  // What a source brings across is the first thing `sources` shows, and only
  // its author knows it.
  it("requires carries", () => {
    expect(() => validateSource({ ...valid, carries: undefined }, "f.ts")).toThrow(
      /`carries` must say what the source brings across/,
    );
  });

  it.each([
    ["a level that is not yes, no or partial", { level: "maybe", note: "x" }],
    ["no note", { level: "yes" }],
  ])("rejects a carries entry with %s", (_label, mfa) => {
    expect(() => validateSource({ ...valid, carries: { ...valid.carries, mfa } }, "f.ts")).toThrow(
      /`carries.mfa` must be/,
    );
  });

  it("names the file in every message, so the author knows which one", () => {
    expect(() => validateSource({}, "./their-file.ts")).toThrow(/\.\/their-file\.ts/);
  });

  it("fails with a usage error, so the global handler formats it", () => {
    expect(() => validateSource({}, "f.ts")).toThrow(UsageError);
  });
});
