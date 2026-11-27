import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Cause, Effect, Exit, FileSystem } from "effect";
import { toFailure, UsageError } from "../../../lib/errors.ts";
import { realFileSystem } from "../test-helpers.ts";
import type { SourceEntry } from "../types.ts";
import { loadCustomSource as loadEffect, validateSource as validateEffect } from "./load-custom.ts";
import { __resetCustomSourcesForTesting } from "./registry.ts";
import { resolveSource as resolveEffect } from "./resolve.ts";

let workDir: string;
let counter = 0;

beforeAll(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-custom-")));
});

afterAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

/** Runs a load on the real disk, rejecting with what the global handler would print. */
async function onDisk<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>): Promise<A> {
  const exit = await Effect.runPromiseExit(
    effect.pipe(Effect.provideService(FileSystem.FileSystem, realFileSystem())),
  );
  if (Exit.isFailure(exit)) throw new Error(toFailure(Cause.squash(exit.cause)).message);
  return exit.value;
}

const loadCustomSource = async (file: string) => onDisk(loadEffect(file, { cwd: workDir }));
const resolveSource = async (value: string) => onDisk(resolveEffect(value, { cwd: workDir }));

/** Validates synchronously, throwing the tagged failure. */
function validateSource(value: unknown, file: string, reserved?: readonly string[]): SourceEntry {
  const result = Effect.runSync(Effect.result(validateEffect(value, file, reserved)));
  if (result._tag === "Failure") throw result.failure;
  return result.success;
}

afterEach(() => {
  __resetCustomSourcesForTesting();
});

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
  test("loads a user-authored TypeScript source", async () => {
    const entry = await loadCustomSource(writeSource(VALID));

    expect(entry).toMatchObject({
      key: "myplatform",
      label: "My Platform",
      transformer: { account_ref: "userId", contact_email: "email" },
    });
  });

  test("loads plain JavaScript too", async () => {
    const entry = await loadCustomSource(writeSource(VALID, "js"));
    expect(entry.key).toBe("myplatform");
  });

  // The file is the user's own code; the CLI must transpile whatever they wrote.
  test("transpiles TypeScript syntax the runtime has to strip", async () => {
    const entry = await loadCustomSource(
      writeSource(`
        interface Entry { key: string; label: string; transformer: Record<string, string>; carries: unknown }
        const mapping = { my_id: "userId" } as const;
        const custom: Entry = { key: "tsplatform", label: "TS", transformer: { ...mapping }, carries: { passwords: { level: "no", note: "-" }, mfa: { level: "no", note: "-" }, metadata: { level: "no", note: "-" } } };
        export default custom satisfies Entry;
      `),
    );
    expect(entry.key).toBe("tsplatform");
  });

  test("carries the optional hooks through", async () => {
    const entry = await loadCustomSource(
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
  });

  test("supplies a description when the author omitted one", async () => {
    const entry = await loadCustomSource(
      writeSource(
        `export default { key: "bare", label: "Bare", transformer: { id: "userId" }, carries: { passwords: { level: "no", note: "-" }, mfa: { level: "no", note: "-" }, metadata: { level: "no", note: "-" } } };`,
      ),
    );
    expect(entry.description).toBe("Custom source");
  });

  test("reports a path that is not there", async () => {
    await expect(loadCustomSource("./nope.ts")).rejects.toThrow(/No source file at/);
  });

  test("reports a directory given instead of a file", async () => {
    fs.mkdirSync(path.join(workDir, "adir"), { recursive: true });
    await expect(loadCustomSource("./adir")).rejects.toThrow(/is a directory/);
  });

  // `--source` hashes the file before loading it, and reading a directory
  // threw a raw EISDIR ahead of the usage error.
  test("--source reports a directory as a usage error, not EISDIR", async () => {
    fs.mkdirSync(path.join(workDir, "adir"), { recursive: true });
    await expect(resolveSource("./adir")).rejects.toThrow(/is a directory/);
  });

  test("reports a file that does not parse, quoting the syntax error", async () => {
    await expect(loadCustomSource(writeSource("export default { key: ,,, }"))).rejects.toThrow(
      /Could not load/,
    );
  });

  test("reports a file that throws while loading", async () => {
    await expect(
      loadCustomSource(writeSource(`throw new Error("boom"); export default {};`)),
    ).rejects.toThrow(/Could not load .*boom/s);
  });

  test("points at a named export when the default is missing", async () => {
    const file = writeSource(
      `export const myPlatform = { key: "x", label: "X", transformer: { a: "userId" } };`,
    );

    await expect(loadCustomSource(file)).rejects.toThrow(
      /has no default export.*`myPlatform`.*did you mean `export default`/s,
    );
  });

  test("reports a missing default with no named exports to suggest", async () => {
    await expect(loadCustomSource(writeSource("const unused = 1;"))).rejects.toThrow(
      /has no default export\.$/m,
    );
  });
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

  test("accepts a minimal valid entry", () => {
    expect(validateSource(valid, "f.ts").key).toBe("myplatform");
  });

  // The old migration-tool's docs say nothing about this file, and an agent
  // with only the CLI learns the format from wherever the error points.
  test("points a rejection at how to write a source", () => {
    try {
      validateSource(null, "f.ts");
      throw new Error("expected a rejection");
    } catch (error) {
      expect((error as UsageError).docsUrl).toContain(
        "docs/guides/development/migrating/custom-source",
      );
    }
  });

  test.each([
    ["a null default export", null, /is null, not an object/],
    ["a number default export", 42, /is number, not an object/],
    ["a string default export", "nope", /is string, not an object/],
  ])("rejects %s", (_label, value, expected) => {
    expect(() => validateSource(value, "f.ts")).toThrow(expected);
  });

  test.each([
    ["key", { ...valid, key: undefined }],
    ["key", { ...valid, key: "" }],
    ["key", { ...valid, key: "   " }],
    ["key", { ...valid, key: 7 }],
    ["label", { ...valid, label: undefined }],
    ["label", { ...valid, label: "" }],
  ])("rejects a bad %s naming the field", (field, value) => {
    expect(() => validateSource(value, "f.ts")).toThrow(new RegExp(`\`${field}\``));
  });

  test("rejects a non-string description", () => {
    expect(() => validateSource({ ...valid, description: 7 }, "f.ts")).toThrow(
      /`description` must be a string/,
    );
  });

  test.each([
    ["missing", { ...valid, transformer: undefined }],
    ["null", { ...valid, transformer: null }],
    ["an array", { ...valid, transformer: [] }],
    ["a string", { ...valid, transformer: "id" }],
  ])("rejects a transformer mapping that is %s", (_label, value) => {
    expect(() => validateSource(value, "f.ts")).toThrow(/`transformer`|`transformer\./);
  });

  test("names the offending entry when a mapping target is not a field name", () => {
    expect(() =>
      validateSource({ ...valid, transformer: { account_ref: "userId", bad: 7 } }, "f.ts"),
    ).toThrow(/`transformer.bad` must map to a Clerk field name, got number/);
  });

  // Without it the import runs to completion and creates every user with no
  // external_id — which is what makes a migration reversible.
  test("rejects a mapping with no userId target", () => {
    expect(() => validateSource({ ...valid, transformer: { a: "email" } }, "f.ts")).toThrow(
      /no source field maps to `userId`/,
    );
  });

  test.each([
    ["defaults", { ...valid, defaults: "nope" }],
    ["preTransform", { ...valid, preTransform: "nope" }],
    ["postTransform", { ...valid, postTransform: 7 }],
  ])("rejects a %s of the wrong type", (field, value) => {
    expect(() => validateSource(value, "f.ts")).toThrow(new RegExp(`\`${field}\``));
  });

  // `migrate sources` wraps each caveat as text: a number crashed it, and a
  // string printed one bullet per character.
  test.each([
    ["a non-string caveat", [42]],
    ["a string instead of a list", "text"],
  ])("rejects caveats holding %s", (_label, caveats) => {
    expect(() => validateSource({ ...valid, caveats }, "f.ts")).toThrow(
      /`caveats` must be an array of strings/,
    );
  });

  test.each([["clerk"], ["auth0"], ["supabase"]])(
    "rejects %s, which would shadow a built-in",
    (key) => {
      expect(() =>
        validateSource({ ...valid, key }, "f.ts", ["clerk", "auth0", "supabase"]),
      ).toThrow(/already a built-in source/);
    },
  );

  // What a source brings across is the first thing `sources` shows, and only
  // its author knows it.
  test("requires carries", () => {
    expect(() => validateSource({ ...valid, carries: undefined }, "f.ts")).toThrow(
      /`carries` must say what the source brings across/,
    );
  });

  test.each([
    ["a level that is not yes, no or partial", { level: "maybe", note: "x" }],
    ["no note", { level: "yes" }],
  ])("rejects a carries entry with %s", (_label, mfa) => {
    expect(() => validateSource({ ...valid, carries: { ...valid.carries, mfa } }, "f.ts")).toThrow(
      /`carries.mfa` must be/,
    );
  });

  test("names the file in every message, so the author knows which one", () => {
    expect(() => validateSource({}, "./their-file.ts")).toThrow(/\.\/their-file\.ts/);
  });

  test("fails with a usage error, so the global handler formats it", () => {
    expect(() => validateSource({}, "f.ts")).toThrow(UsageError);
  });
});
