import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliError, ERROR_CODE, EXIT_CODE } from "../../../lib/errors.ts";
import clerkSource from "../sources/clerk.ts";
import type { SourceEntry } from "../types.ts";
import { __resetCustomSourcesForTesting, registerCustomSource } from "../sources/registry.ts";
import {
  consolidateClerkIdentifiers,
  flattenObjectSelectively,
  getFileType,
  loadUsersFromFile,
  normalizeUserData,
  readCsv,
  transformKeys,
  transformUsers,
  validatePreparedUsers,
} from "./transform.ts";

const BCRYPT_A = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAdg.HtgaJq7ZzFa6bTkQ3oPLwuvK";
const BCRYPT_B = "$2a$10$wT0xGq1Zr5eHk7Ls9Vb2uOyD4nCjA8fPiXmR3tYhE6vQzNsKd1lBe";

let workDir: string;
let originalCwd: string;

beforeAll(() => {
  originalCwd = process.cwd();
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-transform-"));
  process.chdir(workDir);
});

afterAll(() => {
  process.chdir(originalCwd);
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe("getFileType", () => {
  test.each([
    ["users.json", "application/json"],
    ["users.CSV", "text/csv"],
    ["users.ndjson", "application/json"],
    ["users.jsonl", "application/json"],
    ["users.txt", undefined],
    ["users", undefined],
  ])("%s -> %p", (file, expected) => {
    expect(getFileType(file)).toBe(expected as never);
  });
});

describe("flattenObjectSelectively", () => {
  test("flattens only paths the transformer references", () => {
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

  test("leaves arrays intact", () => {
    expect(flattenObjectSelectively({ tags: [{ a: 1 }] }, { "tags.a": "x" })).toEqual({
      tags: [{ a: 1 }],
    });
  });
});

describe("transformKeys", () => {
  test("renames mapped fields and passes unmapped ones through", () => {
    expect(
      transformKeys(
        { id: "u1", primary_email_address: "a@example.com", extra: "kept" },
        clerkSource,
      ),
    ).toEqual({ userId: "u1", email: "a@example.com", extra: "kept" });
  });

  test.each([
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
  test.each([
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

  test("deletes fields that normalize to nothing", () => {
    const result = normalizeUserData({ email: "  ", publicMetadata: "", createdAt: "" });
    expect("email" in result).toBe(false);
    expect("publicMetadata" in result).toBe(false);
    expect("createdAt" in result).toBe(false);
  });

  test("leaves an unparseable date as-is for the schema to reject", () => {
    expect(normalizeUserData({ createdAt: "yesterday" }).createdAt).toBe("yesterday");
  });

  test("normalizes a single backup code to a one-element array", () => {
    expect(normalizeUserData({ backupCodes: BCRYPT_A }).backupCodes).toEqual([BCRYPT_A]);
  });

  test("splits pipe-joined backup codes", () => {
    expect(normalizeUserData({ backupCodes: `${BCRYPT_A}|${BCRYPT_B}` }).backupCodes).toEqual([
      BCRYPT_A,
      BCRYPT_B,
    ]);
  });

  test("deletes empty backup codes", () => {
    expect("backupCodes" in normalizeUserData({ backupCodes: "" })).toBe(false);
    expect("backupCodes" in normalizeUserData({ backupCodes: '""' })).toBe(false);
  });

  // Only backup codes are wrapped: the identifier fields keep taking a bare string.
  test("leaves a single identifier as a bare string", () => {
    expect(normalizeUserData({ emailAddresses: "a@example.com" }).emailAddresses).toBe(
      "a@example.com",
    );
  });
});

describe("consolidateClerkIdentifiers", () => {
  test("merges primary and verified emails, deduping", () => {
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

  test("drops the unverified list when every entry is already verified", () => {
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
  test.each([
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
  test("keeps valid users and counts the rest", () => {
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
  test("fails only the rows with an unknown password hasher, naming it", () => {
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
    expect(result.failures[0]?.error).toStartWith(
      'Unknown password hasher "rot13". Expected one of:',
    );
  });
});

describe("transformUsers", () => {
  test("maps, consolidates and validates a Clerk export", () => {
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

  test("accepts a Dashboard row with a single backup code", () => {
    const { transformedData, validationFailed } = transformUsers(
      [{ id: "u1", primary_email_address: "a@example.com", backup_codes: BCRYPT_A }],
      "clerk",
    );
    expect(validationFailed).toBe(0);
    expect(transformedData[0]).toMatchObject({ userId: "u1", backupCodes: [BCRYPT_A] });
  });

  test("rejects an async postTransform rather than lose its changes", () => {
    registerCustomSource({
      ...clerkSource,
      key: "async-post",
      // A source file is untyped at runtime, so nothing stops it being async.
      postTransform: (async (user: Record<string, unknown>) => {
        await Promise.resolve();
        user.firstName = "late";
      }) as unknown as SourceEntry["postTransform"],
    });
    try {
      expect(() => transformUsers([{ id: "u1" }], "async-post")).toThrow(
        /"async-post" source's postTransform returned a promise/,
      );
    } finally {
      __resetCustomSourcesForTesting();
    }
  });

  test("rejects a postTransform that returns a non-native thenable", () => {
    registerCustomSource({
      ...clerkSource,
      key: "thenable-post",
      postTransform: (() => ({ then: () => undefined })) as unknown as SourceEntry["postTransform"],
    });
    try {
      expect(() => transformUsers([{ id: "u1" }], "thenable-post")).toThrow(
        /"thenable-post" source's postTransform returned a promise/,
      );
    } finally {
      __resetCustomSourcesForTesting();
    }
  });

  test("names the source and the row when postTransform throws", () => {
    registerCustomSource({
      ...clerkSource,
      key: "throwing-post",
      postTransform: (user) => {
        if (user.userId === "u2") throw new Error("boom");
      },
    });
    try {
      expect(() => transformUsers([{ id: "u1" }, { id: "u2" }], "throwing-post")).toThrow(
        expect.objectContaining({
          message: 'The "throwing-post" source\'s postTransform failed on row 2: boom',
          code: ERROR_CODE.USAGE_ERROR,
          exitCode: EXIT_CODE.USAGE,
        }),
      );
    } finally {
      __resetCustomSourcesForTesting();
    }
  });

  test("passes a postTransform's own CliError through with its code", () => {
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

  test("skips validation when asked, so analysis passes see every row", () => {
    const { transformedData, validationFailed } = transformUsers([{ id: "u1" }], "clerk", {
      validate: false,
    });
    expect(transformedData).toHaveLength(1);
    expect(validationFailed).toBe(0);
  });
});

describe("loadUsersFromFile", () => {
  test("reads a JSON export", async () => {
    fs.writeFileSync(
      path.join(workDir, "users.json"),
      JSON.stringify([{ id: "u1", primary_email_address: "a@x.dev" }]),
    );
    const { users } = await loadUsersFromFile("users.json", "clerk");
    expect(users).toHaveLength(1);
    expect(users[0]?.userId).toBe("u1");
  });

  test("reads a CSV export, including quoted commas", async () => {
    fs.writeFileSync(
      path.join(workDir, "users.csv"),
      'id,primary_email_address,verified_email_addresses\nu2,a@x.dev,"a@x.dev,b@x.dev"\n',
    );
    const { users } = await loadUsersFromFile("users.csv", "clerk");
    expect(users[0]?.userId).toBe("u2");
    expect(users[0]?.email).toEqual(["a@x.dev", "b@x.dev"]);
  });

  test("reads a Dashboard CSV with one, several, or no backup codes", async () => {
    fs.writeFileSync(
      path.join(workDir, "dash.csv"),
      `id,primary_email_address,backup_codes\nu1,a@x.dev,${BCRYPT_A}\nu2,b@x.dev,${BCRYPT_A}|${BCRYPT_B}\nu3,c@x.dev,\n`,
    );
    const { users, validationFailed } = await loadUsersFromFile("dash.csv", "clerk");
    expect(validationFailed).toBe(0);
    expect(users.map((user) => user.backupCodes)).toEqual([
      [BCRYPT_A],
      [BCRYPT_A, BCRYPT_B],
      undefined,
    ]);
  });

  // Excel's "CSV UTF-8" starts with a BOM, which hid the first column.
  test("reads a CSV that starts with a BOM", async () => {
    fs.writeFileSync(path.join(workDir, "bom.csv"), "\uFEFFid,primary_email_address\nu3,a@x.dev\n");
    const { users } = await loadUsersFromFile("bom.csv", "clerk");
    expect(users[0]?.userId).toBe("u3");
  });

  test("reads a JSON file that starts with a BOM", async () => {
    fs.writeFileSync(
      path.join(workDir, "bom.json"),
      `\uFEFF${JSON.stringify([{ id: "u4", primary_email_address: "a@x.dev" }])}`,
    );
    const { users } = await loadUsersFromFile("bom.json", "clerk");
    expect(users[0]?.userId).toBe("u4");
  });

  // What Auth0's bulk export job writes, for tenants over 1,000 users.
  test.each([["users-bulk.json"], ["users-bulk.ndjson"]])("reads NDJSON from %s", async (file) => {
    fs.writeFileSync(
      path.join(workDir, file),
      '{"id":"u5","primary_email_address":"a@x.dev"}\n{"id":"u6","primary_email_address":"b@x.dev"}\n',
    );
    const { users } = await loadUsersFromFile(file, "clerk");
    expect(users.map((user) => user.userId)).toEqual(["u5", "u6"]);
  });

  test("names the file when it is not valid JSON", async () => {
    fs.writeFileSync(path.join(workDir, "broken.json"), "[{");
    const error = (await loadUsersFromFile("broken.json", "clerk").catch(
      (e: unknown) => e,
    )) as CliError;
    expect(error).toBeInstanceOf(CliError);
    expect(error.message).toContain("broken.json is not valid JSON");
  });

  test("rejects a CSV whose header repeats a column, as a usage error naming the file", async () => {
    fs.writeFileSync(path.join(workDir, "repeat.csv"), "id,id\nu8,u9\n");
    const error = (await loadUsersFromFile("repeat.csv", "clerk").catch(
      (e: unknown) => e,
    )) as CliError;
    expect(error).toBeInstanceOf(CliError);
    expect(error.exitCode).toBe(EXIT_CODE.USAGE);
    expect(error.message).toContain(
      'Couldn\'t read repeat.csv: the header row has the column "id" twice',
    );
  });

  // csv-parser emits no "headers" event for headers it's given.
  test("checks required columns against headers it's given", async () => {
    fs.writeFileSync(path.join(workDir, "given.csv"), "u1,a@x.dev\n");
    await expect(
      readCsv(path.join(workDir, "given.csv"), ["id", "mail"], ["email"]),
    ).rejects.toThrow('the CSV has no "email" column');
  });

  // Spreadsheets pad rows with empty columns.
  test("reads a CSV with repeated blank header columns", async () => {
    fs.writeFileSync(
      path.join(workDir, "blank.csv"),
      "id,primary_email_address,,\nu10,a@x.dev,,\n",
    );
    const { users } = await loadUsersFromFile("blank.csv", "clerk");
    expect(users.map((user) => user.userId)).toEqual(["u10"]);
  });

  // `#` starts a value, not a comment: dropping the row would lose the user
  // and record nothing.
  test("keeps a CSV row whose first cell starts with #", async () => {
    fs.writeFileSync(path.join(workDir, "hash.csv"), "id,primary_email_address\n#7,a@x.dev\n");
    const { users } = await loadUsersFromFile("hash.csv", "clerk");
    expect(users.map((user) => user.userId)).toEqual(["#7"]);
  });

  test("keeps a row's own value over the source's default", async () => {
    const source: SourceEntry = clerkSource;
    source.defaults = { passwordHasher: "bcrypt" };
    try {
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
      const { users } = await loadUsersFromFile("hasher.json", "clerk");
      expect(users[0]?.passwordHasher).toBe("argon2id");
    } finally {
      delete source.defaults;
    }
  });

  test("a custom preTransform's rows win over a CSV file", async () => {
    registerCustomSource({
      ...clerkSource,
      key: "rows-from-pretransform",
      preTransform: (filePath) => ({
        filePath,
        data: [{ id: "from-pretransform", primary_email_address: "p@x.dev" }],
      }),
    });
    try {
      fs.writeFileSync(
        path.join(workDir, "ignored.csv"),
        "id,primary_email_address\nfile,f@x.dev\n",
      );
      const { users } = await loadUsersFromFile("ignored.csv", "rows-from-pretransform");
      expect(users.map((user) => user.userId)).toEqual(["from-pretransform"]);
    } finally {
      __resetCustomSourcesForTesting();
    }
  });

  // The hook runs before the file is read: JSON this CLI can't parse is its to parse.
  test("a custom preTransform parses a JSON file the CLI can't", async () => {
    registerCustomSource({
      ...clerkSource,
      key: "json-with-comments",
      preTransform: (filePath) => ({
        filePath,
        data: JSON.parse(fs.readFileSync(filePath, "utf-8").replace(/^\s*\/\/.*$/gm, "")) as Record<
          string,
          unknown
        >[],
      }),
    });
    try {
      fs.writeFileSync(
        path.join(workDir, "commented.json"),
        '// exported 2026-10-28\n[{ "id": "c1", "primary_email_address": "c@x.dev" }]\n',
      );
      const { users } = await loadUsersFromFile("commented.json", "json-with-comments");
      expect(users.map((user) => user.userId)).toEqual(["c1"]);
    } finally {
      __resetCustomSourcesForTesting();
    }
  });

  test("rejects a JSON file that is not an array of users", async () => {
    fs.writeFileSync(path.join(workDir, "wrapped.json"), JSON.stringify({ users: [] }));
    await expect(loadUsersFromFile("wrapped.json", "clerk")).rejects.toThrow(CliError);
  });

  test("rejects a JSON row that is not a user object, naming the row", async () => {
    fs.writeFileSync(path.join(workDir, "null-row.json"), JSON.stringify([{ id: "u1" }, null]));
    await expect(loadUsersFromFile("null-row.json", "clerk")).rejects.toThrow(
      new CliError("null-row.json: row 2 is not a user object."),
    );
  });

  test("reads the users out of an export's envelope", async () => {
    const envelope = (users: unknown[]) =>
      JSON.stringify({ clerkMigrate: 1, source: "clerk", exportedAt: "", runId: "r", users });
    fs.writeFileSync(
      path.join(workDir, "envelope.json"),
      envelope([{ id: "u1", primary_email_address: "a@x.dev" }]),
    );
    const { users } = await loadUsersFromFile("envelope.json", "clerk");
    expect(users.map((user) => user.userId)).toEqual(["u1"]);

    fs.writeFileSync(path.join(workDir, "envelope-null.json"), envelope([null]));
    await expect(loadUsersFromFile("envelope-null.json", "clerk")).rejects.toThrow(
      new CliError("envelope-null.json: row 1 is not a user object."),
    );
  });
});
