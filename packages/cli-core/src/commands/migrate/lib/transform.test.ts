import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { describe, expect, it } from "@effect/vitest";
import type csvParser from "csv-parser";
import { Cause, Effect, Exit } from "effect";
import { ERROR_CODE, EXIT_CODE } from "../../../startup/errors.ts";
import { InvalidInputFileError, toFailure } from "../../../lib/errors.ts";
import { CommandFailure } from "../../../startup/failure.ts";
import { fakePlatform } from "../../../test/lib/platform.ts";
import clerkSource from "../sources/clerk.ts";
import type { SourceEntry } from "../types.ts";
import { registerCustomSource } from "../sources/registry.ts";
import { customSources, drive, realFileSystem } from "../test-helpers.ts";
import {
  consolidateClerkIdentifiers,
  flattenObjectSelectively,
  getFileType,
  loadUsersFromFile,
  normalizeUserData,
  parseCsv,
  transformKeys,
  transformUsers,
  validatePreparedUsers,
} from "./transform.ts";

// Under the file's own temp dir (see `src/test/setup.ts`), removed after the file.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-transform-"));
const realFs = realFileSystem();

/**
 * Loads `file` (relative to `workDir`) from the real disk, failing with what
 * the global handler would print.
 */
const load = (file: string, key: string) =>
  Effect.gen(function* () {
    const exit = yield* drive(
      loadUsersFromFile(file, key, { cwd: workDir }),
      fakePlatform({ fileSystem: realFs }).layer,
    );
    if (Exit.isFailure(exit)) {
      return yield* Effect.fail(new CommandFailure(toFailure(Cause.squash(exit.cause))));
    }
    return exit.value;
  });

describe("parseCsv", () => {
  // csv-parser only errors in modes the CLI does not use, so a stand-in
  // parser errors instead.
  const failingParser = (() =>
    new Transform({
      transform: (_chunk, _encoding, callback) => callback(new Error("unterminated quote")),
    })) as unknown as typeof csvParser;

  it.effect("fails with an invalid input file error when the parser errors", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        parseCsv("users.csv", "email\na@x.dev\n", undefined, failingParser),
      );

      expect(exit).toEqual(
        Exit.fail(
          new InvalidInputFileError({
            message: "Could not parse users.csv as CSV: unterminated quote",
          }),
        ),
      );
    }),
  );
});

describe("getFileType", () => {
  it.each([
    ["users.json", "application/json"],
    ["users.CSV", "text/csv"],
    ["users.ndjson", "application/json"],
    ["users.jsonl", "application/json"],
    ["users.txt", undefined],
    ["users", undefined],
  ])("%s -> %s", (file, expected) => {
    expect(getFileType(file)).toBe(expected as never);
  });
});

describe("flattenObjectSelectively", () => {
  it("flattens only paths the transformer references", () => {
    const result = flattenObjectSelectively(
      { _id: { $oid: "123" }, meta: { keep: "nested" }, email: "a@example.com" },
      { "_id.$oid": "userId", email: "email" },
    );
    expect(result).toEqual({
      "_id.$oid": "123",
      meta: { keep: "nested" },
      email: "a@example.com",
    });
  });

  it("leaves arrays intact", () => {
    expect(flattenObjectSelectively({ tags: [{ a: 1 }] }, { "tags.a": "x" })).toEqual({
      tags: [{ a: 1 }],
    });
  });
});

describe("transformKeys", () => {
  it("renames mapped fields and passes unmapped ones through", () => {
    expect(
      transformKeys(
        { id: "u1", primary_email_address: "a@example.com", extra: "kept" },
        clerkSource,
      ),
    ).toEqual({ userId: "u1", email: "a@example.com", extra: "kept" });
  });

  it.each([
    ["empty string", ""],
    ["stringified empty object", '"{}"'],
    ["null", null],
  ])("drops fields whose value is %s", (_label, value) => {
    expect(transformKeys({ id: "u1", first_name: value }, clerkSource)).toEqual({
      userId: "u1",
    });
  });
});

describe("normalizeUserData", () => {
  it.each([
    ["comma-delimited emails", { email: "a@x.dev,b@x.dev" }, { email: ["a@x.dev", "b@x.dev"] }],
    ["pipe-delimited emails", { email: "a@x.dev|b@x.dev" }, { email: ["a@x.dev", "b@x.dev"] }],
    ["JSON array string", { email: '["a@x.dev"]' }, { email: ["a@x.dev"] }],
    ["string boolean", { banned: "true" }, { banned: true }],
    ["numeric boolean", { banned: 1 }, { banned: true }],
    ["numeric string limit", { createOrganizationsLimit: "5" }, { createOrganizationsLimit: 5 }],
    ["JSON metadata", { publicMetadata: '{"plan":"pro"}' }, { publicMetadata: { plan: "pro" } }],
    ["date string", { createdAt: "2024-01-01" }, { createdAt: "2024-01-01T00:00:00.000Z" }],
    ["numeric user ID", { userId: 42 }, { userId: "42" }],
    ["epoch milliseconds", { createdAt: 1704067200000 }, { createdAt: "2024-01-01T00:00:00.000Z" }],
    // As milliseconds this would be January 1970.
    ["epoch seconds", { createdAt: 1704067200 }, { createdAt: "2024-01-01T00:00:00.000Z" }],
  ])("normalizes %s", (_label, input, expected) => {
    expect(normalizeUserData(input)).toMatchObject(expected);
  });

  it("deletes fields that normalize to nothing", () => {
    const result = normalizeUserData({ email: "  ", publicMetadata: "", createdAt: "" });
    expect("email" in result).toBe(false);
    expect("publicMetadata" in result).toBe(false);
    expect("createdAt" in result).toBe(false);
  });

  it("leaves an unparseable date as-is for the schema to reject", () => {
    expect(normalizeUserData({ createdAt: "yesterday" }).createdAt).toBe("yesterday");
  });
});

describe("consolidateClerkIdentifiers", () => {
  it("merges primary and verified emails, deduping", () => {
    const user: Record<string, unknown> = {
      email: "a@x.dev",
      emailAddresses: ["a@x.dev", "b@x.dev"],
      unverifiedEmailAddresses: ["b@x.dev", "c@x.dev"],
    };
    consolidateClerkIdentifiers(user);
    expect(user.email).toEqual(["a@x.dev", "b@x.dev"]);
    expect(user.emailAddresses).toBeUndefined();
    // b@x.dev is already verified, so it must not reappear as unverified.
    expect(user.unverifiedEmailAddresses).toEqual(["c@x.dev"]);
  });

  it("drops the unverified list when every entry is already verified", () => {
    const user: Record<string, unknown> = {
      phone: "+15555550100",
      phoneNumbers: ["+15555550101"],
      unverifiedPhoneNumbers: ["+15555550101"],
    };
    consolidateClerkIdentifiers(user);
    expect(user.phone).toEqual(["+15555550100", "+15555550101"]);
    expect("unverifiedPhoneNumbers" in user).toBe(false);
  });

  // The Dashboard lists an unverified primary under unverified_email_addresses.
  it.each([
    ["email", "unverifiedEmailAddresses", "a@x.dev"],
    ["phone", "unverifiedPhoneNumbers", "+15555550100"],
  ])("keeps an unverified primary %s unverified", (primaryKey, unverifiedKey, value) => {
    const user: Record<string, unknown> = { [primaryKey]: value, [unverifiedKey]: [value] };
    consolidateClerkIdentifiers(user);
    expect(primaryKey in user).toBe(false);
    expect(user[unverifiedKey]).toEqual([value]);
  });
});

describe("validatePreparedUsers", () => {
  it("keeps valid users and counts the rest", () => {
    const result = validatePreparedUsers([
      { userId: "u1", email: "a@x.dev" },
      { userId: "u2" },
      { userId: "u3", username: "carol" },
    ]);
    expect(result.users.map((user) => user.userId)).toEqual(["u1", "u3"]);
    expect(result.validationFailed).toBe(1);
    expect(result.failures).toMatchObject([{ userId: "u2", row: 2 }]);
  });

  // A failed row is never imported, so a bad hasher is an ordinary reject that
  // `--allow-partial` can skip, whatever else is wrong with the row.
  it("fails only the rows with an unknown password hasher, naming it", () => {
    const result = validatePreparedUsers([
      { userId: "u1", email: "a@x.dev", password: "d", passwordHasher: "rot13" },
      { email: "b@x.dev", password: "d", passwordHasher: "rot13" },
      { userId: "u3", email: "c@x.dev" },
    ]);
    expect(result.users.map((user) => user.userId)).toEqual(["u3"]);
    expect(result.failures).toMatchObject([
      { userId: "u1", path: ["passwordHasher"] },
      { userId: "row-2", row: 2 },
    ]);
    expect(result.failures[0]?.error).toMatch(
      /^Unknown password hasher "rot13"\. Expected one of:/,
    );
  });
});

describe("transformUsers", () => {
  it("maps, consolidates and validates a Clerk export", () => {
    const { transformedData, validationFailed } = transformUsers(
      [
        {
          id: "u1",
          primary_email_address: "a@x.dev",
          verified_email_addresses: ["a@x.dev", "b@x.dev"],
          first_name: "Alice",
        },
      ],
      "clerk",
    );
    expect(validationFailed).toBe(0);
    expect(transformedData[0]).toMatchObject({
      userId: "u1",
      email: ["a@x.dev", "b@x.dev"],
      firstName: "Alice",
    });
  });

  it.effect("rejects an async postTransform rather than lose its changes", () =>
    Effect.gen(function* () {
      yield* customSources;
      registerCustomSource({
        ...clerkSource,
        key: "async-post",
        // A source file is untyped at runtime, so nothing stops it being async.
        postTransform: (async (user: Record<string, unknown>) => {
          await Promise.resolve();
          user.firstName = "late";
        }) as unknown as SourceEntry["postTransform"],
      });
      expect(() => transformUsers([{ id: "u1" }], "async-post")).toThrow(
        /"async-post" source's postTransform returned a promise/,
      );
    }),
  );

  it.effect("rejects a postTransform that returns a non-native thenable", () =>
    Effect.gen(function* () {
      yield* customSources;
      registerCustomSource({
        ...clerkSource,
        key: "thenable-post",
        postTransform: (() => ({
          // A thenable that is not a Promise is what this test is about.
          // oxlint-disable-next-line unicorn/no-thenable
          then: () => undefined,
        })) as unknown as SourceEntry["postTransform"],
      });
      expect(() => transformUsers([{ id: "u1" }], "thenable-post")).toThrow(
        /"thenable-post" source's postTransform returned a promise/,
      );
    }),
  );

  it.effect("names the source and the row when postTransform throws", () =>
    Effect.gen(function* () {
      yield* customSources;
      registerCustomSource({
        ...clerkSource,
        key: "throwing-post",
        postTransform: (user) => {
          if (user.userId === "u2") throw new Error("boom");
        },
      });
      expect(() => transformUsers([{ id: "u1" }, { id: "u2" }], "throwing-post")).toThrow(
        expect.objectContaining({
          message: 'The "throwing-post" source\'s postTransform failed on row 2: boom',
          code: ERROR_CODE.USAGE_ERROR,
          exitCode: EXIT_CODE.USAGE,
        }),
      );
    }),
  );

  it("passes a postTransform's own CliError through with its code", () => {
    const hashed = {
      localId: "f1",
      email: "a@example.com",
      passwordHash: "SGFzaA==",
      salt: "U2FsdA==",
    };
    expect(() => transformUsers([hashed], "firebase")).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(/^This export contains Firebase password hashes/),
        code: ERROR_CODE.USAGE_ERROR,
        exitCode: EXIT_CODE.USAGE,
        docsUrl: expect.stringContaining("/migrating/firebase"),
      }),
    );
  });

  it("skips validation when asked, so analysis passes see every row", () => {
    const { transformedData, validationFailed } = transformUsers([{ id: "u1" }], "clerk", {
      validate: false,
    });
    expect(transformedData).toHaveLength(1);
    expect(validationFailed).toBe(0);
  });
});

describe("loadUsersFromFile", () => {
  it.effect("reads a JSON export", () =>
    Effect.gen(function* () {
      fs.writeFileSync(
        path.join(workDir, "users.json"),
        JSON.stringify([{ id: "u1", primary_email_address: "a@x.dev" }]),
      );
      const { users } = yield* load("users.json", "clerk");
      expect(users).toHaveLength(1);
      expect(users[0]?.userId).toBe("u1");
    }),
  );

  it.effect("reads a CSV export, including quoted commas", () =>
    Effect.gen(function* () {
      fs.writeFileSync(
        path.join(workDir, "users.csv"),
        'id,primary_email_address,verified_email_addresses\nu2,a@x.dev,"a@x.dev,b@x.dev"\n',
      );
      const { users } = yield* load("users.csv", "clerk");
      expect(users[0]?.userId).toBe("u2");
      expect(users[0]?.email).toEqual(["a@x.dev", "b@x.dev"]);
    }),
  );

  // Excel's "CSV UTF-8" starts with a BOM, which hid the first column.
  it.effect("reads a CSV that starts with a BOM", () =>
    Effect.gen(function* () {
      fs.writeFileSync(
        path.join(workDir, "bom.csv"),
        "\uFEFFid,primary_email_address\nu3,a@x.dev\n",
      );
      const { users } = yield* load("bom.csv", "clerk");
      expect(users[0]?.userId).toBe("u3");
    }),
  );

  it.effect("reads a JSON file that starts with a BOM", () =>
    Effect.gen(function* () {
      fs.writeFileSync(
        path.join(workDir, "bom.json"),
        `\uFEFF${JSON.stringify([{ id: "u4", primary_email_address: "a@x.dev" }])}`,
      );
      const { users } = yield* load("bom.json", "clerk");
      expect(users[0]?.userId).toBe("u4");
    }),
  );

  // What Auth0's bulk export job writes, for tenants over 1,000 users.
  it.effect.each(["users-bulk.json", "users-bulk.ndjson"])("reads NDJSON from %s", (file) =>
    Effect.gen(function* () {
      fs.writeFileSync(
        path.join(workDir, file),
        '{"id":"u5","primary_email_address":"a@x.dev"}\n{"id":"u6","primary_email_address":"b@x.dev"}\n',
      );
      const { users } = yield* load(file, "clerk");
      expect(users.map((user) => user.userId)).toEqual(["u5", "u6"]);
    }),
  );

  it.effect("names the file when it is not valid JSON", () =>
    Effect.gen(function* () {
      fs.writeFileSync(path.join(workDir, "broken.json"), "[{");
      const error = yield* Effect.flip(load("broken.json", "clerk"));
      expect(error.failure).toMatchObject({ kind: "cli" });
      expect(error.message).toContain("broken.json is not valid JSON");
    }),
  );

  // `#` starts a value, not a comment: dropping the row would lose the user
  // and record nothing.
  it.effect("keeps a CSV row whose first cell starts with #", () =>
    Effect.gen(function* () {
      fs.writeFileSync(path.join(workDir, "hash.csv"), "id,primary_email_address\n#7,a@x.dev\n");
      const { users } = yield* load("hash.csv", "clerk");
      expect(users.map((user) => user.userId)).toEqual(["#7"]);
    }),
  );

  it.effect("keeps a row's own value over the source's default", () =>
    Effect.gen(function* () {
      const source: SourceEntry = clerkSource;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          source.defaults = { passwordHasher: "bcrypt" };
        }),
        () =>
          Effect.sync(() => {
            delete source.defaults;
          }),
      );
      fs.writeFileSync(
        path.join(workDir, "hasher.json"),
        JSON.stringify([
          {
            id: "u1",
            primary_email_address: "a@x.dev",
            password_digest: "d",
            password_hasher: "argon2id",
          },
        ]),
      );
      const { users } = yield* load("hasher.json", "clerk");
      expect(users[0]?.passwordHasher).toBe("argon2id");
    }),
  );

  it.effect("a custom preTransform's rows win over a CSV file", () =>
    Effect.gen(function* () {
      yield* customSources;
      registerCustomSource({
        ...clerkSource,
        key: "rows-from-pretransform",
        preTransform: (filePath) => ({
          filePath,
          data: [{ id: "from-pretransform", primary_email_address: "p@x.dev" }],
        }),
      });
      fs.writeFileSync(
        path.join(workDir, "ignored.csv"),
        "id,primary_email_address\nfile,f@x.dev\n",
      );
      const { users } = yield* load("ignored.csv", "rows-from-pretransform");
      expect(users.map((user) => user.userId)).toEqual(["from-pretransform"]);
    }),
  );

  // The hook runs before the file is read: JSON this CLI can't parse is its to parse.
  it.effect("a custom preTransform parses a JSON file the CLI can't", () =>
    Effect.gen(function* () {
      yield* customSources;
      registerCustomSource({
        ...clerkSource,
        key: "json-with-comments",
        preTransform: (filePath) => ({
          filePath,
          data: JSON.parse(
            fs.readFileSync(filePath, "utf-8").replace(/^\s*\/\/.*$/gm, ""),
          ) as Record<string, unknown>[],
        }),
      });
      fs.writeFileSync(
        path.join(workDir, "commented.json"),
        '// exported 2026-10-28\n[{ "id": "c1", "primary_email_address": "c@x.dev" }]\n',
      );
      const { users } = yield* load("commented.json", "json-with-comments");
      expect(users.map((user) => user.userId)).toEqual(["c1"]);
    }),
  );

  it.effect("rejects a JSON file that is not an array of users", () =>
    Effect.gen(function* () {
      fs.writeFileSync(path.join(workDir, "wrapped.json"), JSON.stringify({ users: [] }));
      expect(yield* Effect.flip(load("wrapped.json", "clerk"))).toMatchObject({
        failure: { kind: "cli" },
      });
    }),
  );

  it.effect("rejects a JSON row that is not a user object, naming the row", () =>
    Effect.gen(function* () {
      fs.writeFileSync(path.join(workDir, "null-row.json"), JSON.stringify([{ id: "u1" }, null]));
      expect((yield* Effect.flip(load("null-row.json", "clerk"))).message).toContain(
        "null-row.json: row 2 is not a user object.",
      );
    }),
  );

  it.effect("reads the users out of an export's envelope", () =>
    Effect.gen(function* () {
      const envelope = (users: unknown[]) =>
        JSON.stringify({ clerkMigrate: 1, source: "clerk", exportedAt: "", runId: "r", users });
      fs.writeFileSync(
        path.join(workDir, "envelope.json"),
        envelope([{ id: "u1", primary_email_address: "a@x.dev" }]),
      );
      const { users } = yield* load("envelope.json", "clerk");
      expect(users.map((user) => user.userId)).toEqual(["u1"]);

      fs.writeFileSync(path.join(workDir, "envelope-null.json"), envelope([null]));
      expect((yield* Effect.flip(load("envelope-null.json", "clerk"))).message).toContain(
        "envelope-null.json: row 1 is not a user object.",
      );
    }),
  );
});
