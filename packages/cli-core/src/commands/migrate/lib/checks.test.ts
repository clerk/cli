import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { UserSettingsJSON } from "../../../lib/fapi.ts";
import type { User } from "../types.ts";
import { checkImport, hashShapeProblem, passwordIsOnlySignIn, type CheckInput } from "./checks.ts";

const BCRYPT = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

/** Settings as given, with no way to sign in but what they list. */
const bare = (attributes: object, social: object = {}) =>
  ({ attributes, social }) as unknown as UserSettingsJSON;

/**
 * Settings with a way to sign in besides a password (SSO), so users without
 * one import: Clerk refuses them on an instance with no other way in.
 */
const settings = (attributes: object, social: object = {}) =>
  ({ ...bare(attributes, social), enterprise_sso: { enabled: true } }) as UserSettingsJSON;

const EMAIL_REQUIRED = settings({ email_address: { enabled: true, required: true } });

const user = (userId: string, fields: Partial<User> = {}): User =>
  ({ userId, email: `${userId}@x.dev`, ...fields }) as User;

let originalFetch: typeof globalThis.fetch;
/** Users `GET /v1/users` finds, whatever the filter. */
let existing: Record<string, unknown>[];

beforeAll(() => {
  originalFetch = globalThis.fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  existing = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input.toString());
    // BAPI strips the `+` the lookup puts on each external_id.
    const wanted = new Set([...url.searchParams.values()].map((value) => value.replace(/^\+/, "")));
    return Response.json(
      existing.filter((candidate) =>
        [
          candidate.external_id,
          candidate.username,
          ...((candidate.email_addresses as { email_address: string }[] | undefined) ?? []).map(
            (email) => email.email_address,
          ),
        ].some((value) => wanted.has(value as string)),
      ),
    );
  }) as typeof fetch;
});

function input(overrides: Partial<CheckInput> = {}): CheckInput {
  return {
    users: [],
    failures: [],
    settings: null,
    instanceType: "prod",
    target: {
      env: "production",
      instanceId: "ins_1",
      instanceType: "prod",
      keySource: "--secret-key",
    },
    secretKey: "sk_live_x",
    schedule: Object.assign(async <T>(fn: () => Promise<T>) => fn(), { pause: () => {} }),
    ...overrides,
  };
}

const reasonsOf = async (overrides: Partial<CheckInput>) =>
  Object.fromEntries(
    (await checkImport(input(overrides))).rejects.map((reject) => [reject.sourceId, reject.reason]),
  );

describe("rejects", () => {
  // Each one is a user POST /v1/users refuses (clerk_go create_service.go).
  describe("what the create refuses", () => {
    const EMAIL_ON = { email_address: { enabled: true } };
    // Phone sign-up is off: SMS codes still count as a second factor.
    const SMS_MFA = {
      phone_number: {
        enabled: false,
        used_for_second_factor: true,
        second_factors: ["phone_code"],
      },
    };

    test.each([
      ["first_name", { lastName: "L" }, "no first name, which this instance requires"],
      ["last_name", { firstName: "F" }, "no last name, which this instance requires"],
    ] as const)("a missing required %s", async (attribute, fields, reason) => {
      const reasons = await reasonsOf({
        users: [user("a", fields), user("b", { firstName: "F", lastName: "L" })],
        settings: settings({ ...EMAIL_ON, [attribute]: { enabled: true, required: true } }),
      });
      expect(reasons).toEqual({ a: reason });
    });

    test.each([
      [
        "totpSecret",
        "authenticator_app",
        "has an authenticator app (TOTP) secret, and this instance has authenticator apps off",
      ],
      ["backupCodes", "backup_code", "has backup codes, and this instance has backup codes off"],
    ] as const)("%s with %s off, offering to turn it on", async (field, attribute, reason) => {
      const value = field === "backupCodes" ? ["code1"] : "SECRET";
      const checks = await checkImport(
        input({
          users: [user("a", { [field]: value })],
          // SMS codes as a second factor, so backup codes can be turned on alone.
          settings: settings({ ...EMAIL_ON, ...SMS_MFA, [attribute]: { enabled: false } }),
        }),
      );
      expect(checks.rejects).toEqual([{ sourceId: "a", reason }]);
      expect(checks.fixes.map((fix) => fix.command).join("\n")).toContain(
        `"auth_multi_factor":{"${attribute}":{"enabled":true}}`,
      );
    });

    // Clerk refuses backup codes as the only second factor: a lone "Enable
    // backup codes" patch would fail.
    test.each<[string, Partial<User>]>([
      ["backup codes only", { backupCodes: ["code1"] }],
      ["backup codes and TOTP", { backupCodes: ["code1"], totpSecret: "SECRET" }],
    ])(
      "%s with no other second factor, turning authenticator apps on in the same patch",
      async (_, fields) => {
        const checks = await checkImport(
          input({ users: [user("a", fields)], settings: settings(EMAIL_ON) }),
        );
        expect(checks.fixes.map((fix) => fix.label)).toEqual([
          "Enable authenticator apps and backup codes",
        ]);
        expect(checks.fixes[0]?.command).toContain(
          `"auth_multi_factor":{"authenticator_app":{"enabled":true},"backup_code":{"enabled":true}}`,
        );
      },
    );

    test("SMS marked as a second factor with no strategies, turning authenticator apps on too", async () => {
      // Clerk allows this with phone sign-up off, and counts no second factor.
      const checks = await checkImport(
        input({
          users: [user("a", { backupCodes: ["code1"] })],
          settings: settings({
            ...EMAIL_ON,
            phone_number: { enabled: false, used_for_second_factor: true, second_factors: [] },
          }),
        }),
      );
      expect(checks.fixes.map((fix) => fix.label)).toEqual([
        "Enable authenticator apps and backup codes",
      ]);
      expect(checks.fixes[0]?.command).toContain(
        `"auth_multi_factor":{"authenticator_app":{"enabled":true},"backup_code":{"enabled":true}}`,
      );
    });

    test("authenticator apps on, offering backup codes alone", async () => {
      const checks = await checkImport(
        input({
          users: [user("a", { backupCodes: ["code1"] })],
          settings: settings({
            ...EMAIL_ON,
            authenticator_app: {
              enabled: true,
              used_for_second_factor: true,
              second_factors: ["totp"],
            },
          }),
        }),
      );
      expect(checks.fixes.map((fix) => fix.label)).toEqual(["Enable backup codes"]);
    });

    test("no password where password is the only way to sign in", async () => {
      const passwordOnly = bare({
        email_address: { enabled: true, used_for_first_factor: false, first_factors: [] },
        // Clerk's real shape: a password is never itself a listed first factor.
        password: { enabled: true, used_for_first_factor: false, first_factors: [] },
      });
      const reasons = await reasonsOf({
        users: [user("a"), user("b", { password: BCRYPT, passwordHasher: "bcrypt" })],
        settings: passwordOnly,
      });
      expect(reasons).toEqual({
        a: "no password, and password is this instance's only way to sign in",
      });
    });

    // Firebase or Supabase phone-auth users, into an instance with phone off.
    test("a user left with no identifier once disabled ones are stripped", async () => {
      const reasons = await reasonsOf({
        users: [user("phone-only", { email: undefined, phone: "+15555550100" }), user("b")],
        settings: settings({ email_address: { enabled: true }, phone_number: { enabled: false } }),
      });
      expect(reasons).toEqual({
        "phone-only":
          "has no identifier this instance accepts (its email or phone is turned off, or its username is one Clerk refuses)",
      });
    });

    describe("legal consent", () => {
      const LEGAL = {
        ...settings(EMAIL_ON),
        sign_up: { legal_consent_enabled: true },
      } as unknown as UserSettingsJSON;
      const users = [user("a"), user("b", { legalAcceptedAt: "2024-01-01T00:00:00.000Z" })];

      test("rejects a user with no acceptance on record, naming the flag", async () => {
        expect((await reasonsOf({ users, settings: LEGAL })).a).toContain("--skip-legal-checks");
      });

      test("with skipLegalChecks, imports them with skip_legal_checks and a warning", async () => {
        const checks = await checkImport(input({ users, settings: LEGAL, skipLegalChecks: true }));
        expect(checks.rejects).toEqual([]);
        expect(checks.importable.map((u) => u.skipLegalChecks)).toEqual([true, undefined]);
        expect(checks.warnings.join("\n")).toContain("1 user has no legal acceptance on record");
      });
    });
  });

  test("a user that failed validation", async () => {
    const checks = await checkImport(
      input({ failures: [{ userId: "bad", row: 0, error: "Invalid email", path: ["email"] }] }),
    );
    expect(checks.rejects).toEqual([
      { sourceId: "bad", reason: "invalid: Invalid email", inFile: true },
    ]);
    expect(checks.total).toBe(1);
  });

  test("a duplicate source ID, email, phone or username within the file", async () => {
    expect(
      await reasonsOf({
        users: [
          user("a"),
          user("a", { email: "other@x.dev" }),
          user("b", { email: "A@x.dev" }),
          user("c", { phone: "+15555550100" }),
          user("d", { phone: "+15555550100" }),
          // The same number, punctuated.
          user("f", { phone: "+1 555-555-0100" }),
          user("g", { username: "Ada" }),
          // Clerk lowercases usernames.
          user("h", { username: "ada" }),
        ],
      }),
    ).toEqual({
      a: "duplicate source ID in the file",
      b: "email is also used by an earlier user in the file, which is kept",
      d: "phone number is also used by an earlier user in the file, which is kept",
      f: "phone number is also used by an earlier user in the file, which is kept",
      h: "username is also used by an earlier user in the file, which is kept",
    });
  });

  // Only what the create carries can clash: an extra email is attached after
  // it, and a clash there is a note on the user, not a failure.
  test("an extra email or phone shared with an earlier user is no duplicate", async () => {
    expect(
      await reasonsOf({
        users: [
          user("a", {
            emailAddresses: ["shared@x.dev"],
            phone: ["+15555550101", "+15555550100"],
          }),
          user("b", {
            emailAddresses: ["shared@x.dev"],
            phone: ["+15555550102", "+15555550100"],
          }),
        ],
      }),
    ).toEqual({});
  });

  // A stripped email never goes out, so it cannot clash with anything.
  test("an email the instance would strip is no duplicate", async () => {
    existing = [{ id: "user_1", email_addresses: [{ email_address: "taken@x.dev" }] }];
    const users = [
      user("a", { email: "same@x.dev", username: "a" }),
      user("b", { email: "same@x.dev", username: "b" }),
      user("c", { email: "taken@x.dev", username: "c" }),
    ];
    const checks = await checkImport(
      input({ users, settings: settings({ username: { enabled: true } }) }),
    );
    expect(checks.rejects).toEqual([]);
    expect(checks.importable.map((u) => [u.userId, u.email])).toEqual([
      ["a", undefined],
      ["b", undefined],
      ["c", undefined],
    ]);
    // The warning still describes the file: the emails are dropped.
    expect(checks.warnings.join("\n")).toContain(
      "3 users have an email, which this instance is not set up to store",
    );
  });

  // --reserve-unverified puts unverified identifiers on the create, so they
  // clash there as a primary would; without it they are attached after.
  test.each([
    [
      true,
      {
        b: "email is also used by an earlier user in the file, which is kept",
        c: "email is already used by a user in the instance",
      },
    ],
    [false, {}],
  ])(
    "with reserveUnverified %p, unverified emails that clash are duplicates",
    async (reserveUnverified, expected) => {
      existing = [{ id: "user_1", email_addresses: [{ email_address: "taken@x.dev" }] }];
      expect(
        await reasonsOf({
          reserveUnverified,
          users: [
            user("a", { unverifiedEmailAddresses: ["shared@x.dev"] }),
            user("b", { unverifiedEmailAddresses: ["shared@x.dev"] }),
            user("c", { unverifiedEmailAddresses: ["taken@x.dev"] }),
          ],
        }),
      ).toEqual(expected);
    },
  );

  // An adopted user's create already ran without reserving, so its unverified
  // email is attached later, whatever this run's flag says: no clash.
  test("an adopted user's unverified email counts by its own create's mode", async () => {
    expect(
      await reasonsOf({
        reserveUnverified: true,
        adoptedSourceIds: new Set(["b"]),
        users: [
          user("a", { unverifiedEmailAddresses: ["shared@x.dev"] }),
          user("b", { unverifiedEmailAddresses: ["shared@x.dev"] }),
        ],
      }),
    ).toEqual({});
  });

  // The source's order decides which duplicate survives, so the dry run says.
  test("a duplicate names the earlier user kept in its place", async () => {
    const checks = await checkImport(
      input({
        users: [user("email|1", { email: "a@x.dev" }), user("auth0|1", { email: "a@x.dev" })],
      }),
    );
    expect(checks.rejects).toEqual([
      {
        sourceId: "auth0|1",
        reason: "email is also used by an earlier user in the file, which is kept",
        keptSourceId: "email|1",
        inFile: true,
      },
    ]);
  });

  // G20: an unverified email is attached after the user exists, so it cannot
  // satisfy a sign-up requirement.
  test("a user with only an unverified email, where email is required", async () => {
    expect(
      await reasonsOf({
        settings: EMAIL_REQUIRED,
        users: [
          user("ok"),
          user("unverified", { email: undefined, unverifiedEmailAddresses: ["u@x.dev"] }),
          user("none", { email: undefined, username: "none" }),
        ],
      }),
    ).toEqual({
      unverified:
        "only has an unverified email, and this instance requires an email (--reserve-unverified imports it reserved: usable for sign-in, though the auth platform never verified it)",
      none: "no email, which this instance requires",
    });
  });

  // A continue of a run that kept them unverified refuses --reserve-unverified.
  test("doesn't suggest --reserve-unverified to a continue that refuses it", async () => {
    expect(
      await reasonsOf({
        settings: EMAIL_REQUIRED,
        reserveLocked: true,
        users: [user("unverified", { email: undefined, unverifiedEmailAddresses: ["u@x.dev"] })],
      }),
    ).toEqual({
      unverified: "only has an unverified email, and this instance requires an email",
    });
  });

  // Reserved is usable for sign-in, so it meets the requirement (checked live
  // against the E2E test app, which requires an email).
  test("a reserved email meets an email requirement", async () => {
    expect(
      await reasonsOf({
        settings: EMAIL_REQUIRED,
        reserveUnverified: true,
        users: [user("unverified", { email: undefined, unverifiedEmailAddresses: ["u@x.dev"] })],
      }),
    ).toEqual({});
  });

  test("a password that is not the shape its hasher says", async () => {
    expect(
      await reasonsOf({
        users: [
          user("good", { password: BCRYPT, passwordHasher: "bcrypt" }),
          user("bad", { password: "not-a-hash", passwordHasher: "bcrypt" }),
        ],
      }),
    ).toEqual({
      bad: "password is not a bcrypt hash Clerk can verify ($2a$/$2b$/$2y$, cost 4 to 15, 60 characters)",
    });
  });

  test("a user already in the instance, by source ID, email or username", async () => {
    existing = [
      { id: "user_1", external_id: "by-id" },
      { id: "user_2", email_addresses: [{ email_address: "by-email@x.dev" }] },
      { id: "user_3", username: "taken" },
    ];

    expect(
      await reasonsOf({
        users: [
          user("by-id"),
          user("by-email"),
          user("by-username", { username: "Taken" }),
          user("new"),
        ],
      }),
    ).toEqual({
      "by-id": "already in the instance, with this source ID",
      "by-email": "email is already used by a user in the instance",
      "by-username": "username is already taken in the instance",
    });
  });

  // A repeated record (an export that paged past a sign-up) must not take the
  // kept copy down with it.
  // Adopted means created by this run, but only for its own record: another
  // user that shares its email would still clash at create.
  test("an adopted user's identifiers still clash with other users", async () => {
    existing = [
      {
        id: "user_mine",
        external_id: "mine",
        email_addresses: [{ email_address: "mine@x.dev" }, { email_address: "shared@x.dev" }],
      },
    ];
    expect(
      await reasonsOf({
        users: [
          user("mine", { emailAddresses: ["shared@x.dev"] }),
          user("other", { email: "shared@x.dev" }),
        ],
        adoptedClerkIds: new Set(["user_mine"]),
      }),
    ).toEqual({ other: "email is already used by a user in the instance" });
  });

  test("a repeated source ID rejects only the later copy", async () => {
    const checks = await checkImport(input({ users: [user("a"), user("a")] }));
    expect(checks.importable.map((u) => u.userId)).toEqual(["a"]);
    expect(checks.rejects).toEqual([
      { sourceId: "a", reason: "duplicate source ID in the file", keptSourceId: "a", inFile: true },
    ]);
  });

  test("a rejected user does not claim its email from a later one", async () => {
    const checks = await checkImport(
      input({
        users: [
          user("skipped", { email: "same@x.dev", skipReason: "anonymous Better Auth user" }),
          user("kept", { email: "same@x.dev" }),
        ],
      }),
    );
    expect(checks.importable.map((u) => u.userId)).toEqual(["kept"]);
  });

  // A continued run found this user behind its own in-flight create.
  test("not a user the continued run adopted", async () => {
    existing = [{ id: "user_1", external_id: "mine" }];

    expect(
      await reasonsOf({ users: [user("mine")], adoptedClerkIds: new Set(["user_1"]) }),
    ).toEqual({});
  });

  test("a supabase user whose only provider is disabled", async () => {
    const rows = [
      { id: "only-discord", raw_app_meta_data: { providers: ["discord"] } },
      { id: "has-email", raw_app_meta_data: { providers: ["email", "discord"] } },
    ];
    expect(
      await reasonsOf({
        settings: settings(
          { email_address: { enabled: true } },
          { oauth_google: { enabled: true } },
        ),
        supabaseRows: rows,
        users: [user("only-discord"), user("has-email")],
      }),
    ).toEqual({ "only-discord": "only signs in with Discord, which is not enabled in Clerk" });
  });

  // A disabled provider strands only a user with no other way in.
  test("a supabase user on a disabled provider who can sign in by email or phone code", async () => {
    const rows = [
      { id: "email", raw_app_meta_data: { providers: ["discord"] } },
      { id: "phone", raw_app_meta_data: { providers: ["discord"] } },
      { id: "neither", raw_app_meta_data: { providers: ["discord"] } },
    ];
    expect(
      await reasonsOf({
        settings: settings({
          email_address: {
            enabled: true,
            used_for_first_factor: true,
            first_factors: ["email_code"],
          },
          phone_number: {
            enabled: true,
            used_for_first_factor: true,
            first_factors: ["phone_code"],
          },
          username: { enabled: true },
        }),
        supabaseRows: rows,
        users: [
          user("email"),
          user("phone", { email: undefined, phone: "+15555550100" }),
          user("neither", { email: undefined, username: "neither" }),
        ],
      }),
    ).toEqual({ neither: "only signs in with Discord, which is not enabled in Clerk" });
  });

  // The create would strip it, so it can't be what saves the user.
  test("an email Clerk refuses is no way in for a supabase user on a disabled provider", async () => {
    expect(
      await reasonsOf({
        settings: settings({
          email_address: {
            enabled: true,
            used_for_first_factor: true,
            first_factors: ["email_code"],
          },
          username: { enabled: true },
        }),
        supabaseRows: [{ id: "u", raw_app_meta_data: { providers: ["discord"] } }],
        users: [user("u", { email: "u@x.test", username: "uname" })],
      }),
    ).toEqual({ u: "only signs in with Discord, which is not enabled in Clerk" });
  });

  test("a phone not in E.164 form is no way in for a supabase user on a disabled provider", async () => {
    expect(
      await reasonsOf({
        settings: {
          ...settings({
            phone_number: {
              enabled: true,
              used_for_first_factor: true,
              first_factors: ["phone_code"],
            },
            username: { enabled: true },
          }),
          username_settings: { min_length: 4, max_length: 64, allow_numeric_usernames: true },
        } as unknown as UserSettingsJSON,
        supabaseRows: [{ id: "u", raw_app_meta_data: { providers: ["discord"] } }],
        users: [user("u", { email: undefined, username: "12345", phone: "(555) 123-4567" })],
      }),
    ).toEqual({ u: "only signs in with Discord, which is not enabled in Clerk" });
  });

  test("an unverified email is no way in for a supabase user on a disabled provider", async () => {
    expect(
      await reasonsOf({
        settings: settings({
          email_address: {
            enabled: true,
            used_for_first_factor: true,
            first_factors: ["email_link"],
          },
        }),
        supabaseRows: [{ id: "u", raw_app_meta_data: { providers: ["discord"] } }],
        users: [user("u", { email: undefined, unverifiedEmailAddresses: ["u@x.dev"] })],
      }),
    ).toEqual({ u: "only signs in with Discord, which is not enabled in Clerk" });
  });

  // A reserved identifier signs in by code, and is verified the first time.
  test("a reserved email is a way in for a supabase user on a disabled provider", async () => {
    expect(
      await reasonsOf({
        settings: settings({
          email_address: {
            enabled: true,
            used_for_first_factor: true,
            first_factors: ["email_link"],
          },
        }),
        reserveUnverified: true,
        supabaseRows: [{ id: "u", raw_app_meta_data: { providers: ["discord"] } }],
        users: [user("u", { email: undefined, unverifiedEmailAddresses: ["u@x.dev"] })],
      }),
    ).toEqual({});
  });

  // Clerk can't turn on a provider it doesn't offer, so none is suggested.
  test("a provider Clerk doesn't offer is named as such, with no fix", async () => {
    const rows = [
      { id: "figma", raw_app_meta_data: { providers: ["figma"] } },
      { id: "both", raw_app_meta_data: { providers: ["discord", "figma"] } },
    ];
    const checks = await checkImport(
      input({
        settings: settings({ email_address: { enabled: true } }),
        supabaseRows: rows,
        users: [user("figma"), user("both")],
      }),
    );
    expect(Object.fromEntries(checks.rejects.map((r) => [r.sourceId, r.reason]))).toEqual({
      figma: "only signs in with Figma, which is not offered by Clerk",
      both: "only signs in with Discord (not enabled in Clerk), Figma (not offered by Clerk)",
    });
    expect(checks.fixes.map((fix) => fix.label)).not.toContain("Enable Figma sign-in");
  });

  // Each reject names that user's providers, not every disabled one in the file.
  // Counts only: Auth0 users are never rejected for a provider, but the run
  // still says which providers to enable before they import.
  test("a source's own provider reading offers the fix, and rejects no one", async () => {
    const checks = await checkImport(
      input({
        settings: settings(
          { email_address: { enabled: true } },
          { oauth_google: { enabled: true } },
        ),
        socialProviders: (u) => (u.userId.startsWith("github|") ? ["github"] : ["google"]),
        users: [user("github|1"), user("google-oauth2|2")],
      }),
    );
    expect(checks.rejects).toEqual([]);
    expect(checks.fixes.map((fix) => fix.label)).toContain("Enable GitHub sign-in");
    expect(checks.fixes.map((fix) => fix.label)).not.toContain("Enable Google sign-in");
  });

  test("a supabase reject names only that user's own providers", async () => {
    const rows = [
      { id: "discord", raw_app_meta_data: { providers: ["discord"] } },
      { id: "twitch", raw_app_meta_data: { providers: ["twitch"] } },
    ];
    expect(
      await reasonsOf({
        settings: settings({ email_address: { enabled: true } }),
        supabaseRows: rows,
        users: [user("discord"), user("twitch")],
      }),
    ).toEqual({
      discord: "only signs in with Discord, which is not enabled in Clerk",
      twitch: "only signs in with Twitch, which is not enabled in Clerk",
    });
  });

  test("the users past a development instance's headroom, in file order", async () => {
    const checks = await checkImport(
      input({
        instanceType: "dev",
        existingUsers: 98,
        users: [user("a"), user("b"), user("c")],
      }),
    );
    expect(checks.importable.map((entry) => entry.userId)).toEqual(["a", "b"]);
    expect(checks.rejects).toEqual([
      {
        sourceId: "c",
        reason:
          "over the development instance's 100-user limit (raised by Clerk? set CLERK_MIGRATE_DEV_USER_LIMIT)",
      },
    ]);
    expect(checks.quota).toEqual({
      existing: 98,
      limit: 100,
      limitSource: "default",
      headroom: 2,
      over: 1,
    });
  });

  // A continued run's adopted users exist already and are never created
  // again: the live count has them, and only new users take headroom.
  test("an adopted user takes no headroom, wherever it sits in the file", async () => {
    const checks = await checkImport(
      input({
        instanceType: "dev",
        existingUsers: 99,
        adoptedClerkIds: new Set(["user_c"]),
        adoptedSourceIds: new Set(["c"]),
        users: [user("a"), user("b"), user("c")],
      }),
    );
    expect(checks.importable.map((entry) => entry.userId)).toEqual(["a", "c"]);
    expect(checks.rejects.map((reject) => reject.sourceId)).toEqual(["b"]);
    expect(checks.quota).toEqual({
      existing: 99,
      limit: 100,
      limitSource: "default",
      headroom: 1,
      over: 1,
    });
  });

  // The checks stop creates; an adopted user needs none, so a reject would
  // only leave it `creating` for good.
  test("an adopted user is never rejected", async () => {
    const checks = await checkImport(
      input({
        settings: {
          ...settings({ email_address: { enabled: true } }),
          sign_up: { legal_consent_enabled: true },
        } as never,
        adoptedSourceIds: new Set(["a"]),
        users: [user("a"), user("b")],
      }),
    );
    expect(checks.importable.map((entry) => entry.userId)).toEqual(["a"]);
    expect(checks.rejects.map((reject) => reject.sourceId)).toEqual(["b"]);
  });

  // Both would go to importUsers as the one adopted user.
  // The adopted user is in Clerk with that email, so the earlier record's
  // create would be the one Clerk refuses.
  test("rejects an earlier record that shares an adopted user's email", async () => {
    const checks = await checkImport(
      input({
        adoptedSourceIds: new Set(["late"]),
        users: [user("early", { email: "same@x.dev" }), user("late", { email: "same@x.dev" })],
      }),
    );
    expect(checks.importable.map((entry) => entry.userId)).toEqual(["late"]);
    expect(checks.rejects).toEqual([
      {
        sourceId: "early",
        reason: "shares an email, phone or username with a user an earlier attempt already created",
        keptSourceId: "late",
        inFile: true,
      },
    ]);
  });

  // A, rejected for B's email, no longer holds its phone against C.
  test("a record rejected for an adopted user's email leaves its phone to a later one", async () => {
    const checks = await checkImport(
      input({
        adoptedSourceIds: new Set(["b"]),
        users: [
          user("a", { email: "x@x.dev", phone: "+15555550100" }),
          user("b", { email: "x@x.dev" }),
          user("c", { email: "c@x.dev", phone: "+15555550100" }),
        ],
      }),
    );
    expect(checks.importable.map((entry) => entry.userId)).toEqual(["b", "c"]);
    expect(checks.rejects).toEqual([
      {
        sourceId: "a",
        reason: "shares an email, phone or username with a user an earlier attempt already created",
        keptSourceId: "b",
        inFile: true,
      },
    ]);
  });

  test("a second record with an adopted user's source ID is still rejected", async () => {
    const checks = await checkImport(
      input({
        adoptedSourceIds: new Set(["a"]),
        users: [user("a"), user("a", { email: "z@x.dev" })],
      }),
    );
    expect(checks.importable).toHaveLength(1);
    expect(checks.rejects).toEqual([
      { sourceId: "a", reason: "duplicate source ID in the file", keptSourceId: "a", inFile: true },
    ]);
  });

  test("warns that an unreadable user count was checked as empty", async () => {
    const checks = await checkImport(
      input({ instanceType: "dev", existingUsers: null, users: [user("a")] }),
    );
    expect(checks.warnings.join("\n")).toContain("Could not read how many users");
  });

  test("CLERK_MIGRATE_DEV_USER_LIMIT raises the headroom", async () => {
    process.env.CLERK_MIGRATE_DEV_USER_LIMIT = "500";
    try {
      const checks = await checkImport(
        input({ instanceType: "dev", existingUsers: 98, users: [user("a"), user("b"), user("c")] }),
      );
      expect(checks.rejects).toEqual([]);
      expect(checks.quota).toEqual({
        existing: 98,
        limit: 500,
        limitSource: "env",
        headroom: 402,
        over: 0,
      });
    } finally {
      delete process.env.CLERK_MIGRATE_DEV_USER_LIMIT;
    }
  });

  test("the instance's own limit wins over CLERK_MIGRATE_DEV_USER_LIMIT, and names support", async () => {
    process.env.CLERK_MIGRATE_DEV_USER_LIMIT = "500";
    try {
      const checks = await checkImport(
        input({
          instanceType: "dev",
          maxAllowedUsers: 99,
          existingUsers: 98,
          users: [user("a"), user("b")],
        }),
      );
      expect(checks.rejects).toEqual([
        {
          sourceId: "b",
          reason: "over this instance's 99-user limit (contact support to raise it)",
        },
      ]);
      expect(checks.quota).toMatchObject({ limit: 99, limitSource: "instance", headroom: 1 });
    } finally {
      delete process.env.CLERK_MIGRATE_DEV_USER_LIMIT;
    }
  });

  test("a production instance with a reported limit is held to it", async () => {
    const checks = await checkImport(
      input({ instanceType: "prod", maxAllowedUsers: 1, existingUsers: 1, users: [user("a")] }),
    );
    expect(checks.rejects).toEqual([
      {
        sourceId: "a",
        reason: "over this instance's 1-user limit (upgrade to a paid plan to remove it)",
      },
    ]);
    expect(checks.quota).toMatchObject({ limit: 1, limitSource: "instance", headroom: 0 });
  });

  test("a reported null limit checks no quota", async () => {
    const checks = await checkImport(
      input({ instanceType: "dev", maxAllowedUsers: null, existingUsers: 500, users: [user("a")] }),
    );
    expect(checks.rejects).toEqual([]);
    expect(checks.quota).toBeUndefined();
  });

  // Skipped, not rejected: a reject stops the import without --allow-partial,
  // and nobody is meant to bring these users across.
  test("a user its source asked to skip is skipped, with the source's reason", async () => {
    const checks = await checkImport(
      input({ users: [user("a", { skipReason: "anonymous Better Auth user" }), user("b")] }),
    );
    expect(checks.rejects).toEqual([]);
    expect(checks.skipped).toEqual([
      { sourceId: "a", reason: "anonymous Better Auth user", inFile: true },
    ]);
    expect(checks.skippedReasons).toEqual([{ reason: "anonymous Better Auth user", count: 1 }]);
    expect(checks.importable.map((entry) => entry.userId)).toEqual(["b"]);
  });

  describe("emails Clerk refuses", () => {
    test("a user whose only identifier is a placeholder email is rejected", async () => {
      const checks = await checkImport(
        input({ users: [user("a", { email: "15551234@phone.local" })] }),
      );
      // One fixed reason, so these group in the report and the address
      // itself stays out of users.ndjson.
      expect(checks.rejects).toEqual([
        {
          sourceId: "a",
          reason: "only has emails Clerk refuses (malformed, or a domain that can't receive mail)",
          inFile: true,
        },
      ]);
    });

    test.each([
      ["a@localhost", "no dotted domain"],
      ["not-an-email", "no @"],
      ["a b@x.dev", "a space"],
      ["ada@corp.internal", "a private TLD"],
    ])("drops %p (%s) and keeps the user on its other email", async (bad) => {
      const checks = await checkImport(
        input({ users: [user("a", { email: "a@x.dev", emailAddresses: [bad] })] }),
      );
      expect(checks.rejects).toEqual([]);
      expect(checks.importable[0]?.emailAddresses).toBeUndefined();
    });

    // clerk_go accepts a non-ASCII local part; Zod's email check did not.
    test("keeps a non-ASCII address", async () => {
      const checks = await checkImport(input({ users: [user("a", { email: "josé@x.dev" })] }));
      expect(checks.importable).toEqual([user("a", { email: "josé@x.dev" })]);
    });

    test("a placeholder email is dropped, and the user imports on what is left", async () => {
      const checks = await checkImport(
        input({
          users: [
            user("a", {
              email: "a@x.dev",
              unverifiedEmailAddresses: ["anon-1@anonymous.invalid"],
            }),
          ],
        }),
      );
      expect(checks.rejects).toEqual([]);
      expect(checks.importable).toEqual([user("a", { email: "a@x.dev" })]);
      expect(checks.warnings).toContain(
        "1 user has an email Clerk refuses (malformed, or a domain such as .local or .invalid), which is dropped",
      );
    });

    test("Clerk's own .clerk.test addresses are kept", async () => {
      const checks = await checkImport(
        input({ users: [user("a", { email: "a@dev.clerk.test" })] }),
      );
      expect(checks.importable).toEqual([user("a", { email: "a@dev.clerk.test" })]);
    });
  });

  describe("names Clerk refuses", () => {
    test.each([
      ["+447836887904"],
      ["4165550123"],
      ["https://spam.example"],
      ["see x.com/win"],
      ["<b>Ada</b>"],
      ["   "],
      ["\u200b"],
      ["é".repeat(129)],
    ])("%p is dropped, and the user still imports", async (firstName) => {
      const checks = await checkImport(input({ users: [user("a", { firstName, lastName: "L" })] }));
      expect(checks.rejects).toEqual([]);
      expect(checks.importable).toEqual([user("a", { lastName: "L" })]);
      expect(checks.warnings).toContain(
        "1 user has a name Clerk refuses (a phone number, a URL, HTML, blank, or over 256 bytes), which is dropped",
      );
    });

    // Clerk accepts an email as a name, and a URL that is part of one.
    test.each([
      ["Ada"],
      ["Mary-Jane O'Neil"],
      ["Louis XIV"],
      ["Agent 007"],
      ["redacted.io"],
      ["ada@x.dev"],
      ["ada@x.dev/x"],
      // 256 bytes exactly.
      ["é".repeat(128)],
    ])("%p is kept", async (firstName) => {
      const checks = await checkImport(input({ users: [user("a", { firstName })] }));
      expect(checks.importable).toEqual([user("a", { firstName })]);
    });
  });

  describe("usernames", () => {
    const withUsernames = (rules: object) =>
      ({
        attributes: { email_address: { enabled: true }, username: { enabled: true } },
        social: {},
        enterprise_sso: { enabled: true },
        username_settings: { min_length: 4, max_length: 64, ...rules },
      }) as unknown as UserSettingsJSON;
    const reasonFor = async (username: string, rules: object = {}) =>
      (
        await checkImport(
          input({ settings: withUsernames(rules), users: [user("a", { username })] }),
        )
      ).rejects[0]?.reason;

    test.each([
      ["ada_l-1", {}],
      ["ada.l", { allow_extended_special_characters: true }],
    ])("%p is accepted", async (username, rules) => {
      expect(await reasonFor(username, rules)).toBeUndefined();
    });

    test("a . needs extended special characters", async () => {
      expect(await reasonFor("ada.lovelace")).toContain("turn on extended special characters");
    });

    test.each([
      ["ada", "4–64 characters"],
      ["12345", "no letters"],
      ["ada@x", "characters Clerk does not allow"],
    ])("%p is rejected: %s", async (username, reason) => {
      expect(await reasonFor(username)).toContain(reason);
    });

    // With numeric usernames on, Clerk refuses any phone not in E.164 form.
    describe("phones, with numeric usernames on", () => {
      const numeric = (on: boolean, phones = true) =>
        ({
          attributes: {
            email_address: { enabled: true },
            phone_number: { enabled: phones },
            username: { enabled: true },
          },
          social: {},
          enterprise_sso: { enabled: true },
          username_settings: { min_length: 4, max_length: 64, allow_numeric_usernames: on },
        }) as unknown as UserSettingsJSON;

      test("one not in E.164 form is dropped, and the user kept on their email", async () => {
        const checks = await checkImport(
          input({ settings: numeric(true), users: [user("a", { phone: "(415) 555-0100" })] }),
        );
        expect(checks.rejects).toEqual([]);
        expect(checks.importable).toEqual([user("a")]);
        expect(checks.warnings).toContain(
          "1 user has a phone not in E.164 form, which is dropped: with numeric usernames on, Clerk requires E.164",
        );
      });

      // Clerk trims a phone before its E.164 check (create_service.go).
      test("one with spaces around it is kept", async () => {
        const checks = await checkImport(
          input({ settings: numeric(true), users: [user("a", { phone: " +14155550100 " })] }),
        );
        expect(checks.rejects).toEqual([]);
        expect(checks.importable).toEqual([user("a", { phone: " +14155550100 " })]);
        expect(checks.warnings).toEqual([]);
      });

      test("a user with only such phones is rejected", async () => {
        expect(
          await reasonsOf({
            settings: numeric(true),
            users: [user("a", { email: undefined, phone: "415 555 0100" })],
          }),
        ).toEqual({
          a: "only has phones not in E.164 form, which this instance refuses (numeric usernames are on)",
        });
      });

      test("a user with only a refused email and such phones is rejected for both", async () => {
        expect(
          await reasonsOf({
            settings: numeric(true),
            users: [user("a", { email: "15551234@phone.local", phone: "415 555 0100" })],
          }),
        ).toEqual({
          a: "only has emails Clerk refuses and phones not in E.164 form (numeric usernames are on)",
        });
      });

      // The file has a phone; dropping it is what leaves the requirement unmet.
      test("a required phone that is dropped is blamed on E.164, not a missing phone", async () => {
        const required = {
          ...numeric(true),
          attributes: {
            email_address: { enabled: true },
            phone_number: { enabled: true, required: true },
            username: { enabled: true },
          },
        } as unknown as UserSettingsJSON;
        expect(
          await reasonsOf({ settings: required, users: [user("a", { phone: "415 555 0100" })] }),
        ).toEqual({
          a: "its phones aren't in E.164 form, and this instance requires a phone number (numeric usernames are on)",
        });
      });

      // The fix is withheld for these phones, so the reject says why.
      test("a numeric username's reject names the phones turning it on would cost", async () => {
        expect(
          await reasonsOf({
            settings: numeric(false),
            users: [user("a", { username: "12345" }), user("b", { phone: "(415) 555-0100" })],
          }),
        ).toEqual({
          a: "username has no letters; turn on numeric usernames to allow it, though Clerk would then refuse the file's 1 phone not in E.164 form",
        });
      });

      // Phones off are stripped before the create, so Clerk never sees them.
      describe("with phones off", () => {
        test("a numeric username's reject offers the fix, with no word on phones", async () => {
          const checks = await checkImport(
            input({
              settings: numeric(false, false),
              users: [user("a", { username: "12345" }), user("b", { phone: "(415) 555-0100" })],
            }),
          );
          expect(checks.rejects).toEqual([
            {
              sourceId: "a",
              reason: "username has no letters; turn on numeric usernames to allow it",
            },
          ]);
          expect(checks.fixes.map((fix) => fix.label)).toContain(
            "Allow numeric usernames (Clerk then requires phone numbers in E.164 form, on import and at sign-up)",
          );
        });

        test("a phone not in E.164 form is stripped, not blamed on E.164", async () => {
          const checks = await checkImport(
            input({
              settings: numeric(true, false),
              users: [user("a", { username: "12345", phone: "(415) 555-0100" })],
            }),
          );
          expect(checks.rejects).toEqual([]);
          expect(checks.importable).toEqual([user("a", { username: "12345" })]);
          expect(checks.warnings.join("\n")).not.toContain("E.164");
        });
      });
    });

    // Clerk checks a username with usernames off too, but nothing signs in
    // with it there, so it costs the user nothing to lose it.
    test("with usernames off, one Clerk would refuse is dropped, not rejected", async () => {
      const checks = await checkImport(
        input({ settings: EMAIL_REQUIRED, users: [user("a", { username: "a.b" })] }),
      );
      expect(checks.rejects).toEqual([]);
      expect(checks.importable).toEqual([user("a")]);
      expect(checks.warnings).toContain(
        "1 user has a username Clerk refuses, which is dropped: this instance has usernames off",
      );
    });

    // Clerk never checks whether usernames are on (create_service.go).
    test("with usernames off, a valid one is kept and said to be stored", async () => {
      const checks = await checkImport(
        input({ settings: EMAIL_REQUIRED, users: [user("a", { username: "ada" })] }),
      );
      expect(checks.importable).toEqual([user("a", { username: "ada" })]);
      expect(checks.warnings).toContain(
        "1 user has a username, which this instance does not use: it is stored, and works only once usernames are turned on",
      );
    });
  });

  test("groups the rejects by reason", async () => {
    const checks = await checkImport(
      input({
        settings: EMAIL_REQUIRED,
        users: [
          user("a", { email: undefined, username: "a" }),
          user("b", { email: undefined, username: "b" }),
        ],
      }),
    );
    expect(checks.rejectReasons).toEqual([
      { reason: "no email, which this instance requires", count: 2 },
    ]);
  });
});

describe("warnings", () => {
  test("a field the instance is not set up to store", async () => {
    const checks = await checkImport(
      input({
        settings: settings({ email_address: { enabled: true }, phone_number: { enabled: false } }),
        users: [user("a", { phone: "+15555550100" })],
      }),
    );
    expect(checks.warnings).toContain(
      "1 user has a phone number, which this instance is not set up to store",
    );
    expect(checks.rejects).toEqual([]);
  });

  // Clerk refuses the whole create when it is sent an identifier the instance
  // has off, so the dropped phone has to actually be dropped.
  test("strips identifiers the instance has off from the importable users", async () => {
    const checks = await checkImport(
      input({
        settings: settings({ email_address: { enabled: true }, phone_number: { enabled: false } }),
        users: [
          user("a", {
            phone: "+15555550100",
            unverifiedPhoneNumbers: ["+15555550101"],
            username: "ada.l",
          }),
        ],
      }),
    );
    expect(checks.importable).toEqual([user("a")]);
  });

  // Clerk keeps an email or phone the instance signs in or does MFA with,
  // whatever the sign-up setting (`IsEnabledOrFactor` in clerk_go).
  test.each([
    ["sign-in", { enabled: false, used_for_first_factor: true, first_factors: ["phone_code"] }],
    ["MFA", { enabled: false, used_for_second_factor: true, second_factors: ["phone_code"] }],
  ])("keeps a phone used only for %s, with no warning or fix", async (_label, phone_number) => {
    const phoneOnly = user("p", { email: undefined, phone: "+15555550100" });
    const checks = await checkImport(
      input({
        settings: settings({ email_address: { enabled: true }, phone_number }),
        users: [user("a", { phone: "+15555550101" }), phoneOnly],
      }),
    );
    expect(checks.rejects).toEqual([]);
    expect(checks.importable).toEqual([user("a", { phone: "+15555550101" }), phoneOnly]);
    expect(checks.warnings).toEqual([]);
    expect(checks.fixes).toEqual([]);
  });

  // Clerk validates a name but never checks its setting (create_service.go).
  test("says a name is kept, not dropped, when names are off", async () => {
    const checks = await checkImport(
      input({
        settings: settings({ email_address: { enabled: true }, first_name: { enabled: false } }),
        users: [user("a", { firstName: "Ada" })],
      }),
    );
    expect(checks.importable).toEqual([user("a", { firstName: "Ada" })]);
    expect(checks.warnings).toEqual([
      "1 user has a first name, which this instance does not use: it is stored, and shows only once first names are turned on",
    ]);
    expect(checks.fixes.map((fix) => fix.label)).toEqual(["Enable First name"]);
  });

  // A rejected user brings no name across, so turning names on helps nobody.
  test("names no fix for a name only rejected users carry", async () => {
    const checks = await checkImport(
      input({
        settings: bare({
          email_address: { enabled: true, used_for_first_factor: false, first_factors: [] },
          password: { enabled: true, used_for_first_factor: false, first_factors: [] },
          first_name: { enabled: false },
        }),
        users: [user("a", { firstName: "Ada" })],
      }),
    );
    expect(checks.rejects).toEqual([
      { sourceId: "a", reason: "no password, and password is this instance's only way to sign in" },
    ]);
    expect(checks.warnings).toEqual([]);
    expect(checks.fixes).toEqual([]);
  });

  // A required name rejects the users without one, and making it optional
  // clears that reject, so the fix counts them.
  test("still offers to make a required name optional for the users it rejects", async () => {
    const checks = await checkImport(
      input({
        settings: settings({
          email_address: { enabled: true },
          first_name: { enabled: true, required: true },
        }),
        users: [user("a"), user("b", { firstName: "Ada" })],
      }),
    );
    expect(checks.rejects).toEqual([
      { sourceId: "a", reason: "no first name, which this instance requires" },
    ]);
    expect(checks.fixes.map((fix) => fix.label)).toEqual(["Make First name optional at sign-up"]);
  });

  // Turning passwords on keeps a password, but a rejected user brings none.
  test("names no password fix for a password only rejected users carry", async () => {
    const checks = await checkImport(
      input({
        settings: settings({
          email_address: { enabled: true },
          phone_number: { enabled: true, required: true },
          password: { enabled: false },
        }),
        users: [user("a", { password: BCRYPT, passwordHasher: "bcrypt" })],
      }),
    );
    expect(checks.rejects.map((reject) => reject.sourceId)).toEqual(["a"]);
    expect(checks.fixes.map((fix) => fix.label)).toEqual(["Make Phone optional at sign-up"]);
  });

  // Clerk stores a username with usernames off, so turning them on only keeps
  // it, and a rejected user brings none across.
  test("names no username fix for a username only rejected users carry", async () => {
    const checks = await checkImport(
      input({
        settings: bare({
          email_address: { enabled: true, used_for_first_factor: false, first_factors: [] },
          password: { enabled: true, used_for_first_factor: false, first_factors: [] },
          username: { enabled: false },
        }),
        users: [user("a", { username: "ada" })],
      }),
    );
    expect(checks.rejects.map((reject) => reject.sourceId)).toEqual(["a"]);
    expect(checks.fixes).toEqual([]);
  });

  // Turning authenticator apps on clears the TOTP reject, but the user is
  // still stopped by something no setting clears, so it imports nobody.
  test.each([
    ["a bad hash", { password: "x", passwordHasher: "bcrypt" }],
    ["a skip reason", { skipReason: "anonymous Better Auth user" }],
    ["only emails Clerk refuses", { email: "15551234@phone.local" }],
  ] as const)("names no fix for a user with %s", async (_, fields) => {
    const checks = await checkImport(
      input({
        settings: settings({
          email_address: { enabled: true },
          authenticator_app: { enabled: false },
        }),
        users: [user("a", { totpSecret: "SECRET", ...fields })],
      }),
    );
    expect(checks.fixes).toEqual([]);
  });

  // "a" fills the one place left, so its phone still earns a fix. Turning
  // authenticator apps on would clear the reject of "b", who has no room.
  test("names no fix for users the user limit leaves out", async () => {
    const checks = await checkImport(
      input({
        maxAllowedUsers: 2,
        existingUsers: 1,
        settings: settings({
          email_address: { enabled: true },
          phone_number: { enabled: false },
          authenticator_app: { enabled: false },
        }),
        users: [user("a", { phone: "+15555550100" }), user("b", { totpSecret: "SECRET" })],
      }),
    );
    expect(checks.rejects.map((reject) => reject.sourceId).sort()).toEqual(["b"]);
    expect(checks.fixes.map((fix) => fix.label)).toEqual(["Enable Phone"]);
  });

  test("says a password is kept, not dropped, when passwords are off", async () => {
    const checks = await checkImport(
      input({
        settings: settings({ email_address: { enabled: true }, password: { enabled: false } }),
        users: [user("a", { password: BCRYPT, passwordHasher: "bcrypt" })],
      }),
    );
    expect(checks.warnings).toContain(
      "1 user has a password, which this instance does not use: it is stored, and works only once passwords are turned on",
    );
  });

  // Clerk's ban has no end, so a source's temporary ban would outlast itself.
  test("a ban that was due to end", async () => {
    const checks = await checkImport(
      input({
        users: [
          user("a", { banned: true, banEndsAt: "2026-11-01T00:00:00.000Z" }),
          user("b", { banned: true, banEndsAt: "2026-12-01T00:00:00.000Z" }),
          user("c", { banned: true }),
        ],
      }),
    );
    expect(checks.warnings).toContain(
      "2 users have bans that end by 2026-12-01; Clerk's ban has no end, so they stay banned until unbanned in Clerk",
    );
  });

  test("fields Clerk has no place for", async () => {
    const checks = await checkImport(
      input({ users: [user("a")], unknownFields: { department: 3, role: 1 } }),
    );
    expect(checks.warnings).toContain("Clerk won't store: department (3 users), role (1 user)");
  });

  test("passwords a source had to drop", async () => {
    const checks = await checkImport(input({ users: [user("a", { passwordDropped: true })] }));
    expect(checks.warnings[0]).toContain("1 password Clerk cannot verify will be dropped");
  });
});

describe("fixes", () => {
  // A check that strips a value hands the duplicate checks a copy of the record.
  test("leave out a user already in the instance whose record a check changed", async () => {
    existing = [{ id: "user_1", external_id: "a" }];
    const checks = await checkImport(
      input({
        settings: settings({ email_address: { enabled: true }, first_name: { enabled: false } }),
        users: [user("a", { firstName: "Ada", lastName: "<b>Lovelace</b>" }), user("b")],
      }),
    );
    expect(checks.fixes).toEqual([]);
  });

  // A re-run: the users already imported would gain nothing from the change.
  test("leave out a user already in the instance", async () => {
    existing = [{ id: "user_1", external_id: "a" }];
    const checks = await checkImport(
      input({
        settings: settings({ email_address: { enabled: true }, first_name: { enabled: false } }),
        users: [user("a", { firstName: "Ada" }), user("b")],
      }),
    );
    expect(checks.fixes).toEqual([]);
  });

  test("print a `clerk config patch` per flagged setting, targeting the instance", async () => {
    const checks = await checkImport(
      input({
        settings: settings({
          email_address: { enabled: true, required: true },
          username: { enabled: true },
        }),
        target: {
          env: "production",
          appId: "app_1",
          instanceId: "ins_1",
          instanceType: "prod",
          keySource: "linked profile",
        },
        users: [user("a"), user("b", { email: undefined, username: "b" })],
      }),
    );
    expect(checks.fixes).toEqual([
      {
        label: "Make Email optional at sign-up",
        command: `clerk config patch --app app_1 --instance ins_1 --json '{"auth_email":{"required_for_sign_up":false}}'`,
      },
    ]);
  });

  // Without --instance, `clerk config patch` changes the linked profile's
  // development instance, not the one a --secret-key import targets; without
  // --app, the linked profile's app. A key names neither app nor profile.
  test("name the instance, and leave the app to fill in, when the key came from --secret-key", async () => {
    const checks = await checkImport(
      input({
        settings: EMAIL_REQUIRED,
        users: [user("b", { email: undefined, username: "b" })],
      }),
    );
    expect(checks.fixes[0]?.command).toStartWith(
      "clerk config patch --app APP_ID --instance ins_1 --json",
    );
  });

  test("point at the Dashboard when the instance could not be named", async () => {
    const checks = await checkImport(
      input({
        settings: EMAIL_REQUIRED,
        target: {
          env: "production",
          instanceId: "key_0123",
          instanceType: "prod",
          keySource: "--secret-key",
        },
        users: [user("b", { email: undefined, username: "b" })],
      }),
    );
    expect(checks.fixes[0]).toEqual({
      label: "Make Email optional at sign-up",
      url: "https://dashboard.clerk.com",
    });
  });

  // The rejects name the option; the fix gives the command for it.
  test.each([
    [
      "12345",
      "allow_numeric_usernames",
      "Allow numeric usernames (Clerk then requires phone numbers in E.164 form, on import and at sign-up)",
    ],
    [
      "ada.l",
      "allow_extended_special_characters",
      "Allow extended special characters in usernames",
    ],
  ])("offer the username option %p needs", async (username, rule, label) => {
    const checks = await checkImport(
      input({
        settings: settings({ email_address: { enabled: true }, username: { enabled: true } }),
        users: [user("a", { username }), user("b", { username: "ada" })],
      }),
    );
    expect(checks.fixes).toEqual([
      {
        label,
        command: `clerk config patch --app APP_ID --instance ins_1 --json '{"auth_username":{"${rule}":true}}'`,
      },
    ]);
  });

  // With numeric usernames on, Clerk refuses a phone not in E.164 form, so
  // the fix would cost those users their phone.
  test("offer no numeric-username fix to a file with a phone not in E.164 form", async () => {
    const checks = await checkImport(
      input({
        settings: settings({
          email_address: { enabled: true },
          phone_number: { enabled: true },
          username: { enabled: true },
        }),
        users: [user("a", { username: "12345" }), user("b", { phone: "(415) 555-0100" })],
      }),
    );
    expect(checks.fixes.map((fix) => fix.label).join("\n")).not.toContain("numeric usernames");
  });

  test("offer nothing when the settings could not be read", async () => {
    const checks = await checkImport(input({ users: [user("a")] }));
    expect(checks.fixes).toEqual([]);
    expect(checks.settingsUnavailable).toBe(true);
  });
});

describe("passwordIsOnlySignIn", () => {
  const withFactors = (factors: Record<string, string[]>, social: object = {}) =>
    bare(
      Object.fromEntries(
        Object.entries(factors).map(([name, first_factors]) => [
          name,
          { enabled: true, used_for_first_factor: first_factors.length > 0, first_factors },
        ]),
      ),
      social,
    );

  // Clerk's shape: `password` lists no first factors of its own.
  test.each([
    ["password alone", { password: [] }, {}, true],
    ["password, and an email used only for sign-up", { password: [], email_address: [] }, {}, true],
    // Mirrors clerk_go: neither a passkey nor a reset is a way in on its own.
    ["password and passkey", { password: [], passkey: ["passkey"] }, {}, true],
    [
      "password and a reset code",
      { password: [], email_address: ["reset_password_email_code"] },
      {},
      true,
    ],
    ["password and email codes", { password: [], email_address: ["email_code"] }, {}, false],
    [
      "password and Google",
      { password: [] },
      { oauth_google: { enabled: true, authenticatable: true } },
      false,
    ],
    ["email links without passwords", { email_address: ["email_link"] }, {}, false],
  ])("%s -> %p", (_label, factors, social, expected) => {
    expect(passwordIsOnlySignIn(withFactors(factors, social))).toBe(expected);
  });
});

describe("hashShapeProblem", () => {
  test.each([
    [BCRYPT, "bcrypt"],
    ["hash$salt$signer$sep$8$14", "scrypt_firebase"],
    // A project with no salt separator.
    ["hash$salt$signer$$8$14", "scrypt_firebase"],
    ["$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA", "argon2id"],
    ["$argon2i$v=19$m=1048576,t=20,p=16$c2FsdA$aGFzaA", "argon2i"],
    [`scrypt:16384:16:1$${"a".repeat(32)}$${"b".repeat(128)}`, "scrypt_werkzeug"],
    // Not checked: a bad digest there fails only at sign-in.
    ["anything", "pbkdf2_sha256"],
  ])("accepts %s as %s", (password, hasher) => {
    expect(hashShapeProblem(password, hasher)).toBeUndefined();
  });

  test.each([
    ["$2a$10$short", "bcrypt"],
    // Stored by Clerk, but Go's bcrypt refuses it at sign-in.
    ["$2a$03$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy", "bcrypt"],
    ["hash$salt$signer$sep$eight$14", "scrypt_firebase"],
    ["hash$salt", "scrypt_firebase"],
    ["hash$$signer$sep$8$14", "scrypt_firebase"],
    // Clerk decodes every segment as base64.
    ["not base64!$salt$signer$sep$8$14", "scrypt_firebase"],
    ["hash$sa=lt$signer$sep$8$14", "scrypt_firebase"],
    ["argon2id$...", "argon2id"],
    // Shapes clerk_go's argon2.DecodeHash refuses, or argon2 cannot run.
    ["$argon2id$v=19$m=65536,t=3,p=4$notreal", "argon2id"],
    ["$argon2id$v=16$m=65536,t=3,p=4$c2FsdA$aGFzaA", "argon2id"],
    ["$argon2id$v=19$m=65536,t=3,p=4$c2FsdA==$aGFzaA", "argon2id"],
    ["$argon2id$v=19$m=65536,t=3,p=4$c2FsdB$aGFzaA", "argon2id"],
    ["$argon2id$v=19$m=2097152,t=3,p=4$c2FsdA$aGFzaA", "argon2id"],
    ["$argon2id$v=19$m=65536,t=21,p=4$c2FsdA$aGFzaA", "argon2id"],
    ["$argon2id$v=19$m=65536,t=3,p=17$c2FsdA$aGFzaA", "argon2id"],
    ["$argon2id$v=19$m=65536,t=0,p=4$c2FsdA$aGFzaA", "argon2id"],
    // The variant has to match the hasher.
    ["$argon2i$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA", "argon2id"],
    ["scrypt:16384:16:1$salt$not-hex!", "scrypt_werkzeug"],
  ])("rejects %s as %s", (password, hasher) => {
    expect(hashShapeProblem(password, hasher)).toBeDefined();
  });
});
