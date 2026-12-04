import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "@effect/vitest";
import { Cause, Effect, Exit, type FileSystem } from "effect";
import { toFailure } from "../../../lib/errors.ts";
import { CommandFailure } from "../../../startup/failure.ts";
import { fakePlatform } from "../../../test/lib/platform.ts";
import { loadUsersFromFile, normalizeUserData, transformUsers } from "../lib/transform.ts";
import { drive, realFileSystem } from "../test-helpers.ts";
import type { FirebaseHashConfig, User } from "../types.ts";
import { isAuthJsVerified } from "./authjs.ts";
import { getSource, isSourcePath, sourceKeys, sources } from "./registry.ts";
import { isVerified, toIsoDate } from "./shared.ts";

const FIREBASE_HASH: FirebaseHashConfig = {
  base64_signer_key: "SIGNERKEY==",
  base64_salt_separator: "Bw==",
  rounds: 8,
  mem_cost: 14,
};

// The file's own temp dir (see `src/test/setup.ts`), removed after the file.
const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-sources-")));
const realFs = realFileSystem();

/**
 * Writes `records` to a uniquely-named file and loads it through `key` from
 * the real disk (or `fileSystem`), failing with what the global handler would
 * print.
 */
const load = Effect.fn("load")(function* (
  key: string,
  records: unknown,
  ext = "json",
  context = {},
  fileSystem: FileSystem.FileSystem = realFs,
) {
  const file = `${key}-${Math.abs(JSON.stringify(records).length)}-${ext}.${ext}`;
  fs.writeFileSync(
    path.join(workDir, file),
    typeof records === "string" ? records : JSON.stringify(records),
  );
  const exit = yield* drive(
    loadUsersFromFile(file, key, { context, cwd: workDir }),
    fakePlatform({ fileSystem }).layer,
  );
  if (Exit.isFailure(exit)) {
    return yield* Effect.fail(new CommandFailure(toFailure(Cause.squash(exit.cause))));
  }
  return exit.value;
});

const one = (key: string, record: Record<string, unknown>, context = {}) =>
  transformUsers([record], key, { validate: false, context }).transformedData[0] as
    | Record<string, unknown>
    | undefined;

describe("registry", () => {
  it("registers all seven platforms", () => {
    expect(sourceKeys()).toEqual([
      "clerk",
      "auth0",
      "authjs",
      "betterauth",
      "firebase",
      "supabase",
      "workos",
    ]);
  });

  it.each([...sources])("$key maps a source field to userId", (source) => {
    expect(Object.values(source.transformer)).toContain("userId");
  });

  it.each([...sources])("$key carries a label and description", (source) => {
    expect(source.label.length).toBeGreaterThan(0);
    expect(source.description.length).toBeGreaterThan(0);
  });

  it.each([...sources])("$key says what it carries, with a note for each", (source) => {
    for (const carry of Object.values(source.carries)) {
      expect(["yes", "no", "partial"]).toContain(carry.level);
      expect(carry.note.length).toBeGreaterThan(0);
    }
  });

  it("throws for an unregistered key", () => {
    expect(() => getSource("okta")).toThrow(/Source not found/);
  });
});

describe("isSourcePath", () => {
  it.each([["./mine.ts"], ["../up/mine.js"], ["/abs/mine.mjs"], ["mine.ts"], ["dir/mine.js"]])(
    "%s is a path",
    (value) => {
      expect(isSourcePath(value)).toBe(true);
    },
  );

  it.each([["clerk"], ["betterauth"], ["okta"]])("%s is a key", (value) => {
    expect(isSourcePath(value)).toBe(false);
  });
});

describe("isVerified", () => {
  // A CSV export stringifies everything, so the boolean style must read
  // "false" as false. Treating it as truthy would mark unconfirmed addresses
  // verified on import — the exact thing the routing exists to prevent.
  it.each([
    [true, true],
    ["true", true],
    [1, true],
    ["1", true],
    [false, false],
    ["false", false],
    [0, false],
    ["0", false],
    ["", false],
    [null, false],
    [undefined, false],
    // A CSV re-saved by a spreadsheet, or written by psql.
    ["TRUE", true],
    ["FALSE", false],
    ["t", true],
    ["f", false],
    ["Yes", true],
  ])("boolean style: %j -> %j", (value, expected) => {
    expect(isVerified(value, "boolean")).toBe(expected);
  });

  // The timestamp style is presence-based: any real confirmation time counts,
  // and SQL NULL arrives from a CSV export as one of several spellings.
  it.each([
    ["2024-06-29 20:25:06+00", true],
    ["2024-01-15T10:30:00.000Z", true],
    ["", false],
    ["   ", false],
    ["null", false],
    ["NULL", false],
    ["\\N", false],
    [null, false],
    [undefined, false],
  ])("timestamp style: %j -> %j", (value, expected) => {
    expect(isVerified(value, "timestamp")).toBe(expected);
  });
});

describe("dates with no offset", () => {
  // SQL and CSV exports write `2024-08-24 03:40:02` with no offset. Read in
  // local time, the same file imports differently on every clock, and the
  // epoch default stops being 0 off UTC. Pin a non-UTC zone so CI sees it too.
  // Undone after each test (`unstubEnvs`).
  beforeEach(() => {
    vi.stubEnv("TZ", "America/New_York");
  });

  it("the epoch as a date string is no Auth.js verification", () => {
    expect(isAuthJsVerified("1970-01-01 00:00:00")).toBe(false);
  });

  it("a source timestamp converts as UTC", () => {
    expect(toIsoDate("2024-08-24 03:40:02")).toBe("2024-08-24T03:40:02.000Z");
  });

  it("a CSV createdAt and legalAcceptedAt normalize as UTC", () => {
    const result = normalizeUserData({
      createdAt: "2024-08-24 03:40:02",
      legalAcceptedAt: "2024-08-24T03:40:02.5",
    });
    expect(result.createdAt).toBe("2024-08-24T03:40:02.000Z");
    expect(result.legalAcceptedAt).toBe("2024-08-24T03:40:02.500Z");
  });
});

describe("auth0", () => {
  const base = { user_id: "auth0|abc", email: "a@x.dev", passwordHash: "$2b$10$hash" };

  it.effect("maps identity, name and metadata onto the Clerk schema", () =>
    Effect.gen(function* () {
      const { users } = yield* load("auth0", [
        { ...base, email_verified: true, given_name: "Ada", family_name: "Lovelace" },
      ]);
      expect(users[0]).toMatchObject({
        userId: "auth0|abc",
        email: "a@x.dev",
        firstName: "Ada",
        lastName: "Lovelace",
        password: "$2b$10$hash",
        passwordHasher: "bcrypt",
      });
    }),
  );

  it.each([
    [true, "email", undefined],
    [false, undefined, "a@x.dev"],
    [undefined, undefined, "a@x.dev"],
  ])("email_verified=%j routes the address correctly", (verified, kept, unverified) => {
    const user = one("auth0", { ...base, email_verified: verified });
    expect(user?.email).toBe(kept ? "a@x.dev" : undefined);
    expect(user?.unverifiedEmailAddresses).toBe(unverified);
  });

  it("routes an unverified phone away from the primary field", () => {
    const user = one("auth0", { ...base, phone_number: "+15555550100", phone_verified: false });
    expect(user?.phone).toBeUndefined();
    expect(user?.unverifiedPhoneNumbers).toBe("+15555550100");
  });

  it("drops the platform's verification markers", () => {
    const user = one("auth0", { ...base, email_verified: true, phone_verified: true });
    expect("emailVerified" in (user ?? {})).toBe(false);
    expect("phoneVerified" in (user ?? {})).toBe(false);
  });

  // `user_metadata` is the user's own to edit in Auth0, which is what Clerk's
  // unsafe metadata is; public metadata is read-only to the user.
  it.effect("sends user_metadata to unsafe metadata and app_metadata to private", () =>
    Effect.gen(function* () {
      const { users } = yield* load("auth0", [
        {
          ...base,
          email_verified: true,
          user_metadata: { theme: "dark" },
          app_metadata: { plan: "pro" },
        },
      ]);
      expect(users[0]?.unsafeMetadata).toEqual({ theme: "dark" });
      expect(users[0]?.publicMetadata).toBeUndefined();
      expect(users[0]?.privateMetadata).toEqual({ plan: "pro" });
    }),
  );

  it.each([
    [true, true],
    ["true", true],
    [false, undefined],
    [undefined, undefined],
  ])("blocked=%j is carried as banned=%j", (blocked, expected) => {
    expect(one("auth0", { ...base, blocked })?.banned).toBe(expected as boolean | undefined);
  });

  it("splits name when given_name and family_name are absent", () => {
    const user = one("auth0", { ...base, name: "Ada King Lovelace" });
    expect(user).toMatchObject({ firstName: "Ada", lastName: "King Lovelace" });
  });

  it("prefers given_name/family_name over name", () => {
    const user = one("auth0", { ...base, name: "a@x.dev", given_name: "Ada", family_name: "L" });
    expect(user).toMatchObject({ firstName: "Ada", lastName: "L" });
  });

  it("leaves Auth0's email-default name unset", () => {
    const user = one("auth0", { ...base, name: "a@x.dev" });
    expect(user?.firstName).toBeUndefined();
  });

  // Only the user's own address is a placeholder.
  it("keeps a one-word name with an @ that is not the user's email", () => {
    const user = one("auth0", { ...base, name: "ada@work" });
    expect(user?.firstName).toBe("ada@work");
  });
});

describe("workos", () => {
  const base = { id: "user_01ABC", email: "a@x.dev" };

  it.effect("maps identity, name and metadata onto the Clerk schema", () =>
    Effect.gen(function* () {
      const { users } = yield* load("workos", [
        { ...base, email_verified: true, first_name: "Ada", last_name: "Lovelace" },
      ]);
      expect(users[0]).toMatchObject({
        userId: "user_01ABC",
        email: "a@x.dev",
        firstName: "Ada",
        lastName: "Lovelace",
      });
    }),
  );

  it.each([
    [true, "email", undefined],
    [false, undefined, "a@x.dev"],
    [undefined, undefined, "a@x.dev"],
  ])("email_verified=%j routes the address correctly", (verified, kept, unverified) => {
    const user = one("workos", { ...base, email_verified: verified });
    expect(user?.email).toBe(kept ? "a@x.dev" : undefined);
    expect(user?.unverifiedEmailAddresses).toBe(unverified);
  });

  // Backend-set on WorkOS, so never where the user could change it in Clerk.
  it.effect("sends metadata to private metadata, with external_id merged in", () =>
    Effect.gen(function* () {
      const { users } = yield* load("workos", [
        { ...base, email_verified: true, metadata: { plan: "pro" }, external_id: "cust_1" },
      ]);
      expect(users[0]?.privateMetadata).toEqual({ plan: "pro", workosExternalId: "cust_1" });
      expect(users[0]?.unsafeMetadata).toBeUndefined();
    }),
  );

  // The WorkOS id stays the Clerk external_id; the tenant's own ID is kept
  // where users cannot edit it.
  it.effect("puts WorkOS's external_id in private metadata", () =>
    Effect.gen(function* () {
      const { users } = yield* load("workos", [
        { ...base, email_verified: true, external_id: "cust_1" },
      ]);
      expect(users[0]?.userId).toBe("user_01ABC");
      expect(users[0]?.privateMetadata).toEqual({ workosExternalId: "cust_1" });
      expect("workosExternalId" in (users[0] ?? {})).toBe(false);
    }),
  );

  // No other transformer omits it. WorkOS never returns a digest, so naming a
  // hasher would imply a password column that cannot exist.
  it("names no password hasher, because WorkOS returns no hashes", () => {
    expect(getSource("workos").defaults).toBeUndefined();
  });

  // The export carries these so whoever runs the migration can see who used
  // social sign-in; Clerk's import has no field for them.
  it.effect("drops OAuth identities carried through from the export", () =>
    Effect.gen(function* () {
      const { users } = yield* load("workos", [
        { ...base, email_verified: true, identities: [{ provider: "GoogleOAuth", idp_id: "1" }] },
      ]);
      expect(users[0]?.userId).toBe("user_01ABC");
      expect("identities" in (users[0] ?? {})).toBe(false);
    }),
  );
});

describe("authjs", () => {
  const base = { id: "cuid1", email: "a@x.dev" };

  // Auth.js lets `name` be any string; only the user's own email is dropped.
  it.each([
    ["jane@acme", "jane@acme"],
    ["a@x.dev", undefined],
  ])("name %j becomes first name %j", (name, firstName) => {
    expect(one("authjs", { ...base, name })?.firstName).toBe(firstName);
  });

  it("treats a confirmation timestamp as verified", () => {
    const user = one("authjs", { ...base, email_verified: "2024-01-15T10:30:00.000Z" });
    expect(user?.email).toBe("a@x.dev");
    expect(user?.unverifiedEmailAddresses).toBeUndefined();
  });

  it.each([
    [null],
    [""],
    [undefined],
    [0],
    ["0"],
    ["not-a-date"],
    // The epoch as a date string is the same default as `0`.
    ["1970-01-01T00:00:00.000Z"],
  ])("treats email_verified=%j as unverified", (value) => {
    const user = one("authjs", { ...base, email_verified: value });
    expect(user?.unverifiedEmailAddresses).toBe("a@x.dev");
  });

  // A SQLite integer column exports as digits, and Postgres or MySQL as a
  // date string: each is a real verification.
  it.each([[1700000000000], ["1700000000000"], ["2024-06-29 20:25:06+00"]])(
    "treats email_verified=%j as verified",
    (value) => {
      const user = one("authjs", { ...base, email_verified: value });
      expect(user?.email).toBe("a@x.dev");
    },
  );

  it.each([
    ["Jane Doe", "Jane", "Doe"],
    ["Mary Jane Watson", "Mary", "Jane Watson"],
    ["  Ada   Lovelace  ", "Ada", "Lovelace"],
  ])("splits %j into %j / %j", (name, firstName, lastName) => {
    const user = one("authjs", { ...base, name });
    expect(user?.firstName).toBe(firstName);
    expect(user?.lastName).toBe(lastName);
  });

  it("keeps a single-word name as the first name, without inventing a last name", () => {
    const user = one("authjs", { ...base, name: "Prince" });
    expect(user?.firstName).toBe("Prince");
    expect(user?.lastName).toBeUndefined();
    expect("name" in (user ?? {})).toBe(false);
  });

  it.effect("imports without a password, since Auth.js core is passwordless", () =>
    Effect.gen(function* () {
      const { users } = yield* load("authjs", [{ ...base, email_verified: "2024-01-01" }]);
      expect(users[0]?.password).toBeUndefined();
      expect(users[0]?.passwordHasher).toBeUndefined();
    }),
  );
});

describe("betterauth", () => {
  const base = { user_id: "ba1", email: "a@x.dev", email_verified: true };

  it.each([
    [1, "anonymous Better Auth user"],
    [true, "anonymous Better Auth user"],
    [0, undefined],
    [undefined, undefined],
  ])("isAnonymous=%j sets skipReason %j", (isAnonymous, expected) => {
    const user = one("betterauth", { ...base, isAnonymous });
    expect(user?.skipReason).toBe(expected);
    expect("isAnonymous" in (user ?? {})).toBe(false);
  });

  // Better Auth's own scrypt: a 16-byte hex salt, a colon, a 64-byte hex key.
  const SALT = "a".repeat(32);
  const KEY = "b".repeat(128);

  it.effect.each([
    [`${SALT}:${KEY}`, `scrypt:16384:16:1$${SALT}$${KEY}`, "scrypt_werkzeug"],
    [
      "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy",
      "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy",
      "bcrypt",
    ],
    [
      "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy",
      "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy",
      "bcrypt",
    ],
    [
      "$2y$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy",
      "$2y$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy",
      "bcrypt",
    ],
    [
      "$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA",
      "$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA",
      "argon2id",
    ],
    [
      "$argon2i$v=19$m=4096,t=3,p=1$c2FsdA$aGFzaA",
      "$argon2i$v=19$m=4096,t=3,p=1$c2FsdA$aGFzaA",
      "argon2i",
    ],
  ])("detects the hasher per user: %s", ([stored, password, passwordHasher]) =>
    Effect.gen(function* () {
      const { users } = yield* load("betterauth", [{ ...base, password_hash: stored }]);
      expect(users[0]).toMatchObject({ password, passwordHasher });
      expect(users[0]?.passwordDropped).toBeUndefined();
    }),
  );

  // Imported without the password rather than rejected: the user can still
  // sign in another way, or reset it.
  it.effect.each([
    ["plaintext"],
    ["$pbkdf2$abc"],
    [`${SALT}:short`],
    // The argon2 prefix alone: Clerk decodes the whole digest on create.
    ["$argon2id$v=19$m=65536,t=3,p=4$notreal"],
  ])("drops a password it cannot verify (%s) and imports the user", ([stored]) =>
    Effect.gen(function* () {
      const { users, validationFailed } = yield* load("betterauth", [
        { ...base, password_hash: stored },
      ]);
      expect(validationFailed).toBe(0);
      expect(users[0]?.password).toBeUndefined();
      expect(users[0]?.passwordHasher).toBeUndefined();
      expect(users[0]?.passwordDropped).toBe(true);
    }),
  );

  it.effect("names no hasher for a user without a password", () =>
    Effect.gen(function* () {
      const { users } = yield* load("betterauth", [base]);
      expect(users[0]?.passwordHasher).toBeUndefined();
      expect(users[0]?.passwordDropped).toBeUndefined();
    }),
  );

  it("routes an unverified phone", () => {
    const user = one("betterauth", {
      ...base,
      phone_number: "+15555550100",
      phone_number_verified: false,
    });
    expect(user?.unverifiedPhoneNumbers).toBe("+15555550100");
  });

  it.each([
    [true, true],
    [1, true],
    ["true", true],
    [false, undefined],
    [0, undefined],
    [undefined, undefined],
  ])("banned=%j is carried through as %j", (banned, expected) => {
    expect(one("betterauth", { ...base, banned })?.banned).toBe(expected as boolean | undefined);
  });

  // The prefix alone said bcrypt, so the user was rejected instead of dropped.
  it.effect("drops a malformed bcrypt hash, and imports the user", () =>
    Effect.gen(function* () {
      const { users } = yield* load("betterauth", [{ ...base, password_hash: "$2a$10$hash" }]);
      expect(users[0]?.password).toBeUndefined();
      expect(users[0]?.passwordDropped).toBe(true);
    }),
  );

  // The export drops a password it could not settle, and says so here.
  it.effect("carries the export's dropped password as passwordDropped", () =>
    Effect.gen(function* () {
      const { users } = yield* load("betterauth", [{ ...base, password_dropped: true }]);
      expect(users[0]?.passwordDropped).toBe(true);
      expect(users[0]?.password).toBeUndefined();
    }),
  );

  // Clerk's ban has no end: the checks warn using the one Better Auth set.
  it("a ban with an expiry keeps its end date; one without is permanent", () => {
    expect(
      one("betterauth", { ...base, banned: true, banExpires: "2999-01-01T00:00:00.000Z" }),
    ).toMatchObject({ banned: true, banEndsAt: "2999-01-01T00:00:00.000Z" });
    const permanent = one("betterauth", { ...base, banned: true, banExpires: null });
    expect(permanent?.banned).toBe(true);
    expect(permanent).not.toHaveProperty("banEndsAt");
  });

  // Better Auth lifts an expired ban only at the next sign-in, so the column
  // can still say banned long after the ban ended.
  it.each([
    ["an expiry in the past", "2020-01-01T00:00:00.000Z", undefined],
    ["an expiry in the future", "2999-01-01T00:00:00.000Z", true],
    ["epoch seconds in the past", 1_577_836_800, undefined],
    ["epoch milliseconds in the future", 32_472_144_000_000, true],
    // A CSV of a Drizzle SQLite `integer({ mode: "timestamp" })` column.
    ["epoch seconds in the future, as a string", "32472144000", true],
    ["epoch seconds in the past, as a string", "1577836800", undefined],
    ["epoch milliseconds in the future, as a string", "32472144000000", true],
    ["an unreadable expiry", "soon", true],
  ])("a ban with %s -> banned %j", (_label, banExpires, expected) => {
    const user = one("betterauth", { ...base, banned: true, banExpires });
    expect(user?.banned).toBe(expected as boolean | undefined);
  });

  it.effect("drops plugin-only columns during validation", () =>
    Effect.gen(function* () {
      const { users } = yield* load("betterauth", [
        { ...base, role: "admin", display_username: "ADA", two_factor_enabled: true },
      ]);
      const user = users[0] as Record<string, unknown>;
      expect("role" in user).toBe(false);
      expect("display_username" in user).toBe(false);
      expect("two_factor_enabled" in user).toBe(false);
    }),
  );
});

describe("firebase", () => {
  const base = { localId: "fb1", email: "a@x.dev", emailVerified: true };

  it.each([
    [true, true],
    ["true", true],
    [false, undefined],
    [undefined, undefined],
  ])("disabled=%j carries as banned=%j", (disabled, expected) => {
    expect(one("firebase", { ...base, disabled })?.banned).toBe(expected as boolean | undefined);
  });
  // Without the skip, each would fail validation as missing an identifier,
  // which reads like a broken file.
  it("skips a user with no email or phone, as an anonymous one is", () => {
    const result = transformUsers([{ localId: "anon", createdAt: "1700000000000" }], "firebase");
    expect(result.validationFailed).toBe(0);
    expect(result.transformedData[0]?.skipReason).toBe(
      "anonymous in Firebase, or with no email or phone",
    );
  });

  it("does not skip a user with only a phone", () => {
    expect(
      one("firebase", { localId: "p1", phoneNumber: "+14165550123" })?.skipReason,
    ).toBeUndefined();
  });

  // Firebase has no phone-verified field, so nothing routes a phone unverified.
  it("imports a phone verified", () => {
    const user = one("firebase", { localId: "p1", phoneNumber: "+14165550123" });
    expect(user?.phone).toBe("+14165550123");
    expect(user?.unverifiedPhoneNumbers).toBeUndefined();
  });

  it("says in its caveats that phones import verified", () => {
    expect(getSource("firebase").caveats?.join(" ")).toContain("Phones import verified");
  });

  const withHash = { ...base, passwordHash: "SGFzaA==", salt: "U2FsdA==" };

  it.effect("builds the scrypt digest Clerk expects, parameters inline", () =>
    Effect.gen(function* () {
      const { users } = yield* load("firebase", { users: [withHash] }, "json", {
        firebaseHashConfig: FIREBASE_HASH,
      });
      expect(users[0]?.password).toBe("SGFzaA==$U2FsdA==$SIGNERKEY==$Bw==$8$14");
      expect(users[0]?.passwordHasher).toBe("scrypt_firebase");
    }),
  );

  it.effect("refuses to import hashes without the project's hash parameters", () =>
    Effect.gen(function* () {
      expect((yield* Effect.flip(load("firebase", { users: [withHash] }))).message).toMatch(
        /Firebase password hashes/,
      );
    }),
  );

  it.effect("imports a passwordless export with no hash parameters at all", () =>
    Effect.gen(function* () {
      const { users } = yield* load("firebase", { users: [base] });
      expect(users).toHaveLength(1);
      expect(users[0]?.password).toBeUndefined();
    }),
  );

  it.effect("unwraps the { users: [...] } export shape", () =>
    Effect.gen(function* () {
      const { users } = yield* load("firebase", { users: [base, { ...base, localId: "fb2" }] });
      expect(users.map((u) => u.userId)).toEqual(["fb1", "fb2"]);
    }),
  );

  it.effect("accepts a bare array too", () =>
    Effect.gen(function* () {
      const { users } = yield* load("firebase", [base]);
      expect(users).toHaveLength(1);
    }),
  );

  it.effect("rejects a JSON export that is neither", () =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(load("firebase", { records: [] }))).toBeInstanceOf(CommandFailure);
    }),
  );

  it.effect("rejects a wrapped row that is not a user object", () =>
    Effect.gen(function* () {
      expect((yield* Effect.flip(load("firebase", { users: [base, null] }))).message).toMatch(
        /row 2 is not a user object/,
      );
    }),
  );

  // Named, not prepended: a copy with a header row would leave the hashes and
  // salts in a temp file nobody deletes.
  it.effect("names the columns of a headerless CSV export, writing no copy", () =>
    Effect.gen(function* () {
      const csv = "fb9,a@x.dev,true,,,Ada Lovelace,,,,,,,,,,,,,,,,,,1704067200000,,,,,\n";
      // The real disk, recording every call that would put a file on it.
      const written: string[] = [];
      const writes = [
        "copy",
        "copyFile",
        "makeTempDirectory",
        "makeTempDirectoryScoped",
        "makeTempFile",
        "makeTempFileScoped",
        "writeFile",
        "writeFileString",
      ] as const;
      const recording: FileSystem.FileSystem = { ...realFs };
      for (const name of writes) {
        const original = realFs[name] as (...args: unknown[]) => unknown;
        Object.assign(recording, {
          [name]: (...args: unknown[]) => {
            written.push(name);
            return original(...args);
          },
        });
      }
      const { users } = yield* load("firebase", csv, "csv", {}, recording);
      expect(users[0]).toMatchObject({ userId: "fb9", email: "a@x.dev", firstName: "Ada" });
      expect(written).toEqual([]);
    }),
  );

  it.each([
    ["1704067200000", "2024-01-01T00:00:00.000Z"],
    [1704067200000, "2024-01-01T00:00:00.000Z"],
  ])("converts the Unix-millisecond createdAt %j", (createdAt, expected) => {
    expect(one("firebase", { ...base, createdAt })?.createdAt).toBe(expected);
  });

  it.each([
    [true, true],
    ["true", true],
    [false, false],
    ["false", false],
  ])("emailVerified=%j keeps the address primary: %j", (emailVerified, verified) => {
    const user = one("firebase", { ...base, emailVerified });
    expect(user?.email !== undefined).toBe(verified);
  });
});

describe("supabase", () => {
  // What `export supabase` hands over: first_name only when the metadata has
  // one, the rest left in the metadata for this source to split.
  it.each([
    ["an OAuth name", { name: "Jane Doe" }, "Jane", "Doe"],
    [
      "a display name beside a real last name",
      { display_name: "Jane Doe", last_name: "Doe" },
      "Jane",
      "Doe",
    ],
  ])("splits %s from the metadata", (_label, meta, firstName, lastName) => {
    const user = one("supabase", {
      id: "s1",
      email: "a@x.dev",
      last_name: (meta as { last_name?: string }).last_name,
      raw_user_meta_data: meta,
    });
    expect(user).toMatchObject({ firstName, lastName });
  });

  // `NULL` is how SQL tools write an empty column into a CSV.
  it.effect("reads NULL cells in a CSV as empty, not as values", () =>
    Effect.gen(function* () {
      const { users, failures } = yield* load(
        "supabase",
        [
          "id,email,email_confirmed_at,encrypted_password,phone,raw_user_meta_data,deleted_at,created_at",
          "s1,a@x.dev,2024-01-01,NULL,NULL,NULL,NULL,NULL",
        ].join("\n"),
        "csv",
      );

      expect(failures).toEqual([]);
      expect(users).toHaveLength(1);
      expect(users[0]).toMatchObject({ userId: "s1", email: "a@x.dev" });
      for (const field of [
        "skipReason",
        "phone",
        "unverifiedPhoneNumbers",
        "passwordDropped",
        "createdAt",
      ]) {
        expect(users[0]).not.toHaveProperty(field);
      }
    }),
  );

  it.effect("keeps a name that reads as NULL", () =>
    Effect.gen(function* () {
      const { users } = yield* load(
        "supabase",
        [
          "id,email,email_confirmed_at,last_name,deleted_at",
          "s2,b@x.dev,2024-01-01,Null,NULL",
        ].join("\n"),
        "csv",
      );

      expect(users[0]).toMatchObject({ userId: "s2", lastName: "Null" });
      expect(users[0]).not.toHaveProperty("skipReason");
    }),
  );

  const base = { id: "sb1", email: "a@x.dev", email_confirmed_at: "2024-06-29 20:25:06.126079+00" };

  // Supabase accepts argon2 hashes on import, so the hasher is read per user.
  it.each([
    ["$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy", "bcrypt"],
    ["$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo", "argon2id"],
    ["$argon2i$v=19$m=4096,t=3,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo", "argon2i"],
  ])("detects the hasher for %j", (encrypted_password, hasher) => {
    const user = one("supabase", { ...base, encrypted_password });
    expect(user?.passwordHasher).toBe(hasher);
    expect(user?.password).toBe(encrypted_password);
  });

  // The prefix alone said bcrypt, so the user was rejected instead of dropped.
  // Go's bcrypt refuses a cost under 4 at sign-in, so that digest is unusable.
  it.each([
    ["$2a$10$hash"],
    ["$2a$31$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy"],
    ["$2a$03$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy"],
  ])("drops a malformed bcrypt hash (%j), and imports the user", (encrypted_password) => {
    const user = one("supabase", { ...base, encrypted_password });
    expect(user?.password).toBeUndefined();
    expect(user?.passwordDropped).toBe(true);
  });

  it("drops a hash no hasher fits, and imports the user", () => {
    const user = one("supabase", { ...base, encrypted_password: "md5:abc" });
    expect(user?.password).toBeUndefined();
    expect(user?.passwordDropped).toBe(true);
  });

  it("skips a soft-deleted user", () => {
    const user = one("supabase", { ...base, deleted_at: "2026-01-01 00:00:00+00" });
    expect(user?.skipReason).toBe("deleted in Supabase");
    expect("deletedAt" in (user ?? {})).toBe(false);
  });

  // Supabase's anonymous sign-in leaves no email or phone; without the skip,
  // each would fail validation as missing an identifier.
  it.each([[true], ["true"]])("skips an anonymous user (is_anonymous %j)", (is_anonymous) => {
    const result = transformUsers([{ id: "anon", is_anonymous }], "supabase");
    expect(result.validationFailed).toBe(0);
    expect(result.transformedData[0]?.skipReason).toBe(
      "anonymous in Supabase, with no email or phone",
    );
    expect("isAnonymous" in (result.transformedData[0] ?? {})).toBe(false);
  });

  it.each([
    ["14165550123", "+14165550123"],
    ["+14165550123", "+14165550123"],
  ])("phone %j imports as %j", (phone, expected) => {
    const user = one("supabase", { ...base, phone, phone_confirmed_at: "2024-06-29 20:25:06+00" });
    expect(user?.phone).toBe(expected);
  });

  it("adds the + to an unconfirmed phone too", () => {
    expect(one("supabase", { ...base, phone: "14165550123" })?.unverifiedPhoneNumbers).toBe(
      "+14165550123",
    );
  });

  // An expired ban means the user is active again in Supabase.
  it.each([
    ["2999-01-01 00:00:00+00", true],
    ["2020-01-01 00:00:00+00", undefined],
    [undefined, undefined],
  ])("banned_until=%j carries as banned=%j", (bannedUntil, expected) => {
    const user = one("supabase", { ...base, banned_until: bannedUntil });
    expect(user?.banned).toBe(expected as boolean | undefined);
    expect("bannedUntil" in (user ?? {})).toBe(false);
  });

  // Clerk's ban has no end: a temporary one keeps its end date for the checks
  // to warn about, and a far-future "permanent" one does not.
  it("a temporary ban keeps its end date; a permanent one does not", () => {
    const soon = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString();
    expect(one("supabase", { ...base, banned_until: soon })).toMatchObject({
      banned: true,
      banEndsAt: soon,
    });
    const permanent = one("supabase", { ...base, banned_until: "2999-01-01 00:00:00+00" });
    expect(permanent?.banned).toBe(true);
    expect(permanent).not.toHaveProperty("banEndsAt");
  });

  // The hasher comes from each digest, so a user without one gets none. Loaded
  // from a file, because that is where source defaults are applied.
  it.effect("gives a passwordless user no password hasher", () =>
    Effect.gen(function* () {
      const { users } = yield* load("supabase", [
        { id: "s1", email: "a@x.dev", encrypted_password: "" },
      ]);
      expect(users[0]).not.toHaveProperty("passwordHasher");
    }),
  );

  it.effect("maps the bcrypt password and converts the PostgreSQL timestamp", () =>
    Effect.gen(function* () {
      const { users } = yield* load("supabase", [
        {
          ...base,
          encrypted_password: "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy",
          created_at: "2024-06-29 20:25:06.126079+00",
        },
      ]);
      expect(users[0]).toMatchObject({
        password: "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy",
        passwordHasher: "bcrypt",
        createdAt: "2024-06-29T20:25:06.126Z",
      });
    }),
  );

  it.each([
    ["2024-06-29 20:25:06+00", true],
    [null, false],
    ["", false],
  ])("email_confirmed_at=%j means verified: %j", (confirmedAt, verified) => {
    const user = one("supabase", { ...base, email_confirmed_at: confirmedAt });
    expect(user?.email !== undefined).toBe(verified);
  });

  it("falls back to user metadata for a missing first name", () => {
    const user = one("supabase", {
      ...base,
      raw_user_meta_data: { display_name: "Ada Lovelace" },
    });
    expect(user?.firstName).toBe("Ada");
    expect(user?.lastName).toBe("Lovelace");
  });

  // A CSV carries the metadata as JSON text.
  it("falls back to metadata given as JSON text, as a CSV carries it", () => {
    const user = one("supabase", {
      ...base,
      raw_user_meta_data: JSON.stringify({ display_name: "Ada Lovelace" }),
    });
    expect(user?.firstName).toBe("Ada");
  });

  it.each([
    ["an object", { first_name: "Mary Ann", last_name: "Doe" }],
    ["JSON text", JSON.stringify({ first_name: "Mary Ann", last_name: "Doe" })],
  ])("maps separate metadata name fields as-is, given as %s", (_, raw_user_meta_data) => {
    const user = one("supabase", { ...base, raw_user_meta_data });
    expect(user?.firstName).toBe("Mary Ann");
    expect(user?.lastName).toBe("Doe");
  });

  // Supabase's own social logins write `full_name`.
  it("splits a metadata full_name", () => {
    const user = one("supabase", { ...base, raw_user_meta_data: { full_name: "Ada Lovelace" } });
    expect(user?.firstName).toBe("Ada");
    expect(user?.lastName).toBe("Lovelace");
  });

  it("prefers explicit name columns over metadata", () => {
    const user = one("supabase", {
      ...base,
      first_name: "Grace",
      raw_user_meta_data: { display_name: "Ada Lovelace" },
    });
    expect(user?.firstName).toBe("Grace");
  });

  it.each([
    ["ada#0", "ada"],
    ["ada#1234", "ada"],
  ])("strips the Discord discriminator from %j", (displayName, expected) => {
    const user = one("supabase", { ...base, raw_user_meta_data: { display_name: displayName } });
    expect(user?.firstName).toBe(expected);
  });

  it("drops a name that was nothing but a discriminator", () => {
    const user = one("supabase", { ...base, first_name: "#0" });
    expect(user?.firstName).toBeUndefined();
  });
});

// The Dashboard's CSV prefixes a TAB to a value a spreadsheet would run as a
// formula (clerk_go pkg/csvsafe).
describe("clerk", () => {
  it.each([
    ["\t=Ada", "=Ada"],
    ["\t@ada", "@ada"],
    ["\t＋Ada", "＋Ada"],
    ["\tAda", "\tAda"],
  ])("first name %j imports as %j", (firstName, expected) => {
    expect(
      one("clerk", { id: "u1", primary_email_address: "a@x.dev", first_name: firstName })
        ?.firstName,
    ).toBe(expected);
  });

  it("unprefixes each address in a list", () => {
    const user = one("clerk", {
      id: "u1",
      primary_email_address: "a@x.dev",
      unverified_email_addresses: "\t-b@x.dev",
    });
    expect(user?.unverifiedEmailAddresses).toEqual(["-b@x.dev"]);
  });

  // The TAB has to come off before the primary is matched against the lists,
  // or a phone is sent twice, or an unverified one is created verified.
  it("a prefixed phone that is primary and verified is one phone", () => {
    const user = one("clerk", {
      id: "u1",
      primary_phone_number: "\t+15555550100",
      verified_phone_numbers: "\t+15555550100",
    });
    expect(user?.phone).toEqual(["+15555550100"]);
  });

  it("a prefixed primary phone listed as unverified stays unverified", () => {
    const user = one("clerk", {
      id: "u1",
      primary_email_address: "a@x.dev",
      primary_phone_number: "\t+15555550100",
      unverified_phone_numbers: "\t+15555550100",
    });
    expect(user?.phone).toBeUndefined();
    expect(user?.unverifiedPhoneNumbers).toEqual(["+15555550100"]);
  });

  // The schema accepts an array for a primary identifier, so it must not throw.
  it("reads a primary email given as an array", () => {
    const user = one("clerk", {
      id: "u1",
      primary_email_address: [" a@x.dev ", "b@x.dev"],
      verified_email_addresses: ["b@x.dev"],
    });
    expect(user?.email).toEqual(["a@x.dev", "b@x.dev"]);
  });

  it("an array primary listed as unverified stays unverified", () => {
    const user = one("clerk", {
      id: "u1",
      primary_phone_number: ["+15555550100"],
      primary_email_address: "a@x.dev",
      unverified_phone_numbers: [" +15555550100 "],
    });
    expect(user?.phone).toBeUndefined();
    expect(user?.unverifiedPhoneNumbers).toEqual(["+15555550100"]);
  });

  it("a prefixed primary email listed as unverified stays unverified", () => {
    const user = one("clerk", {
      id: "u1",
      primary_email_address: "\t+a@x.dev",
      unverified_email_addresses: "\t+a@x.dev",
    });
    expect(user?.email).toBeUndefined();
    expect(user?.unverifiedEmailAddresses).toEqual(["+a@x.dev"]);
  });
});

// The CLI's own exports add these; reporting them as "Clerk won't store" on
// every import would be noise about the CLI itself.
describe("fields the CLI's own export adds", () => {
  it.effect.each([
    [
      "supabase",
      {
        id: "s1",
        email: "a@x.dev",
        email_confirmed_at: "2024-01-01",
        raw_app_meta_data: { providers: ["email"] },
      },
    ],
    [
      "betterauth",
      { user_id: "b1", email: "a@x.dev", email_verified: true, updated_at: "2024-01-01" },
    ],
  ] as const)("%s reports no unknown fields", ([key, record]) =>
    Effect.gen(function* () {
      const { unknownFields } = yield* load(key, [record]);
      expect(unknownFields).toEqual({});
    }),
  );
});

describe("auth0 social providers", () => {
  it.each([
    ["github|1", ["github"]],
    ["google-oauth2|1", ["google"]],
    ["windowslive|1", ["microsoft"]],
    ["linkedin|1", ["linkedin_oidc"]],
    ["amazon|1", ["amazon"]],
    ["auth0|1", []],
    ["samlp|acme|1", []],
    ["email|1", []],
    ["plain-id", []],
  ])("%s signs in with %j", (userId, expected) => {
    expect(getSource("auth0").socialProviders?.({ userId } as User)).toEqual(expected);
  });
});

describe("authjs social providers", () => {
  // `providers` is the export's own field: it must reach the checks, not be
  // reported as a field Clerk won't store.
  it("carries the export's providers to the checks, by Clerk's names", () => {
    const result = transformUsers(
      [
        {
          id: "aj1",
          email: "a@x.dev",
          email_verified: "2024-01-01",
          providers: ["github", "azure-ad"],
        },
      ],
      "authjs",
    );
    const user = result.transformedData[0] as User;
    expect(getSource("authjs").socialProviders?.(user)).toEqual(["github", "microsoft"]);
    expect(result.unknownFields).toEqual({});
  });
});

describe("invalid records", () => {
  // Firebase skips such a user instead; see "skips a user with no email or phone".
  const INVALID: [string, Record<string, unknown>][] = [
    ["auth0", { user_id: "a1" }],
    ["authjs", { id: "a2" }],
    ["betterauth", { user_id: "a3" }],
    ["supabase", { id: "a5" }],
  ];

  it.effect.each(INVALID)(
    "%s reports a user with no identifier instead of crashing",
    ([key, record]) =>
      Effect.gen(function* () {
        const { users, validationFailed, failures } = yield* load(key, [
          record,
          { ...record, ...identifierFor(key) },
        ]);

        expect(validationFailed).toBe(1);
        expect(users).toHaveLength(1);

        expect(failures).toHaveLength(1);
      }),
  );
});

/** The per-platform source field that becomes a Clerk identifier. */
function identifierFor(key: string, email = "ok@x.dev"): Record<string, unknown> {
  if (key === "auth0") return { email, email_verified: true };
  if (key === "authjs") return { email, email_verified: "2024-01-01" };
  if (key === "betterauth") return { email, email_verified: true };
  if (key === "firebase") return { email, emailVerified: true };
  return { email, email_confirmed_at: "2024-01-01 00:00:00+00" };
}
