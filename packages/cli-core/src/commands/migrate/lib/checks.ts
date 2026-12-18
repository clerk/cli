/**
 * `checkImport()`: what the instance will do with each user, worked out before
 * anything is written.
 *
 * Every import runs these checks, and `--dry-run` stops after them. They sort
 * the file into three piles:
 *
 * - **Rejects** — users Clerk would refuse, or that the run would refuse on
 *   Clerk's behalf. Any reject stops the import unless `--allow-partial` is
 *   passed, and then each one is recorded as `skipped` with its reason.
 * - **Warnings** — users that import, but lose something on the way: a field
 *   the instance is not set up to store, a field Clerk has no place for, a
 *   password it cannot verify.
 * - **Importable** — everyone else, in file order.
 *
 * Each rejected user gets the first reason that applies to them, so the counts
 * add up to the file.
 */
import { isClerkInstanceId } from "./target.ts";
import { plural } from "./plural.ts";

import type { UserSettingsJSON } from "../../../lib/fapi.ts";
import type { SpinnerControls } from "../../../lib/spinner.ts";
import { isEnabled, isRequired, type AttributeName } from "../../users/interactive/attributes.ts";
import { splitIdentifiers } from "../import-users.ts";
import type { User } from "../types.ts";
import { analyzeFields, hasValue } from "./analysis.ts";
import { argon2Variant } from "../sources/shared.ts";
import { decodesLikeClerk } from "./firebase-hash.ts";
import {
  clerkOffersProvider,
  enabledSocialProviders,
  providerLabel,
  toClerkStrategy,
} from "./clerk-config.ts";
import { resolveUserLimit, type UserLimitSource } from "./instance.ts";
import { buildChangePayload, buildSettingChanges } from "./modify-settings.ts";
import { acceptsIdentifier, buildReadinessReport, type ReadinessItem } from "./readiness.ts";
import type { ApiScheduler } from "./scheduler.ts";
import {
  countSocialProviders,
  findDisabledProviders,
  findUsersWithOnlyDisabledProviders,
  getUserProviders,
} from "./supabase-providers.ts";
import type { ClerkTarget } from "./target.ts";
import type { ValidationFailure } from "./transform.ts";
import { lookupUsers, type LookedUpUser } from "./user-lookup.ts";

export type Reject = {
  sourceId: string;
  reason: string;
  /** For a duplicate: the earlier user in the file that is kept instead. */
  keptSourceId?: string;
  /**
   * Caused by the file's own data, so the same file rejects it again: no
   * setting or instance change lets it in on a continue.
   */
  inFile?: true;
};

export type ReasonCount = { reason: string; count: number };

/**
 * A setting change that would stop users being flagged: a `clerk config patch`
 * command, or a Dashboard link when the instance can't be named for one.
 */
export type Fix = { label: string; command?: string; url?: string };

const DASHBOARD_URL = "https://dashboard.clerk.com";

/** What a fix command names the app with when the key named none. */
export const APP_ID_PLACEHOLDER = "APP_ID";

export type Quota = {
  /** Users already in the instance, or `null` when the count could not be read. */
  existing: number | null;
  limit: number;
  /** Whether Clerk reported the limit, or it is `CLERK_MIGRATE_DEV_USER_LIMIT` or the default. */
  limitSource: UserLimitSource;
  headroom: number;
  /** Importable users over the headroom. */
  over: number;
};

export type ImportChecks = {
  /** Users in the file being considered, valid or not. */
  total: number;
  /** Users that pass every check, in file order. */
  importable: User[];
  /** Users that do not, each with the first reason that applies to them. */
  rejects: Reject[];
  rejectReasons: ReasonCount[];
  /**
   * Users their source asked to skip (a soft-deleted or anonymous account),
   * with its reason. Left out like a reject, but never a reason to stop the
   * import: nobody is meant to bring them across.
   */
  skipped: Reject[];
  skippedReasons: ReasonCount[];
  warnings: string[];
  fixes: Fix[];
  quota?: Quota;
  /** True when the instance's settings could not be read. */
  settingsUnavailable: boolean;
};

export type CheckInput = {
  users: User[];
  failures: ValidationFailure[];
  /** Fields the source produced that Clerk has no place for → how many users carry each. */
  unknownFields?: Record<string, number>;
  /** The raw Supabase rows, for the provider checks. Absent for any other source. */
  supabaseRows?: Record<string, unknown>[];
  /** Another source's reading of each user's social providers, for the readiness check. */
  socialProviders?: (user: User) => string[];
  settings: UserSettingsJSON | null;
  /** Users already in the instance, for the quota. Only read when a limit applies. */
  existingUsers?: number | null;
  /**
   * `max_allowed_users` from `GET /v1/instance`: `null` for no limit, absent
   * when Clerk did not say. See {@link resolveUserLimit}.
   */
  maxAllowedUsers?: number | null;
  instanceType: "dev" | "prod";
  target: ClerkTarget;
  secretKey: string;
  schedule: ApiScheduler;
  /**
   * Import users with no legal acceptance into an instance that requires it,
   * sending `skip_legal_checks`. Without it they are rejected.
   */
  skipLegalChecks?: boolean;
  /** Unverified identifiers are created reserved, so they meet a requirement. */
  reserveUnverified?: boolean;
  /**
   * A continue of a run that kept unverified identifiers unverified. It refuses
   * --reserve-unverified, so the reject reasons don't suggest it.
   */
  reserveLocked?: boolean;
  /**
   * Source IDs of adopted users whose create reserved their unverified
   * identifiers: those exist reserved, whatever this run's flag says.
   */
  reservedSourceIds?: Set<string>;
  /**
   * Clerk IDs a continued run found behind its own in-flight creates: finding
   * them in the instance is expected.
   */
  adoptedClerkIds?: Set<string>;
  /**
   * Source IDs of those adopted users. Each already exists in Clerk, so none
   * is rejected: the checks stop creates, and these need none. They count
   * toward no quota either; the instance's live count has them already. Their
   * create ran in the mode its `creating` line records, so this run's flag
   * does not decide what they reserved.
   */
  adoptedSourceIds?: Set<string>;
  spinner?: SpinnerControls;
};

// --- Hash shapes -----------------------------------------------------------

/**
 * Why a password digest cannot be what its hasher says it is, for the hashers
 * whose shape is cheap and certain to check.
 *
 * Every other hasher's shape is not checked here: BAPI validates it at
 * create, so a bad digest there fails that user mid-import.
 */
export function hashShapeProblem(password: string, hasher: string): string | undefined {
  switch (hasher) {
    case "bcrypt":
      // clerk_go caps the cost at 15 (pkg/hash/bcrypt.go), and Go's bcrypt
      // refuses any cost under 4 at sign-in, so that password could never work.
      return /^\$2[aby]\$(0[4-9]|1[0-5])\$[./A-Za-z0-9]{53}$/.test(password)
        ? undefined
        : "password is not a bcrypt hash Clerk can verify ($2a$/$2b$/$2y$, cost 4 to 15, 60 characters)";
    case "scrypt_firebase": {
      const parts = password.split("$");
      const numeric = (value: string | undefined) => /^\d+$/.test(value ?? "");
      return parts.length === 6 &&
        // The salt separator (parts[3]) may be empty.
        parts.slice(0, 3).every(Boolean) &&
        // Clerk decodes all four as base64 (`Validate` in pkg/hash/scrypt.go).
        parts.slice(0, 4).every(decodesLikeClerk) &&
        numeric(parts[4]) &&
        numeric(parts[5])
        ? undefined
        : "password is not a Firebase scrypt digest (hash$salt$signerKey$saltSeparator$rounds$memCost)";
    }
    case "argon2i":
    case "argon2id":
      return argon2Variant(password) === hasher
        ? undefined
        : `password is not an ${hasher} hash Clerk can verify ($${hasher}$v=19$m=…,t=…,p=…$salt$hash)`;
    case "scrypt_werkzeug":
      return /^scrypt:\d+:\d+:\d+\$[^$]+\$[0-9a-f]+$/i.test(password)
        ? undefined
        : "password is not a Werkzeug scrypt hash (scrypt:N:r:p$salt$hex)";
    default:
      return undefined;
  }
}

// --- Per-user checks -------------------------------------------------------

/**
 * Identifiers Clerk creates a user under. A required one the user does not
 * carry leaves nothing to create them with.
 *
 * An email or phone counts only when it is verified: an unverified one is
 * attached after the user exists, so it cannot satisfy a sign-up requirement.
 * With `reserveUnverified` it goes on the create as reserved, which does.
 * `suggestReserve` names that flag in the reason, unless the run refuses it.
 */
function missingRequiredIdentifier(
  user: User,
  settings: UserSettingsJSON | null,
  reserveUnverified = false,
  suggestReserve = true,
): string | undefined {
  if (!settings) return undefined;
  const required = (attribute: AttributeName) => isRequired(settings, attribute);
  const identifiers = splitIdentifiers(user);
  const reserved = (unverified: string[]) => reserveUnverified && unverified.length > 0;
  const hint = suggestReserve
    ? " (--reserve-unverified imports it reserved: usable for sign-in, though the auth platform never verified it)"
    : "";

  if (
    required("email_address") &&
    !identifiers.primaryEmail &&
    !reserved(identifiers.unverifiedEmails)
  ) {
    return identifiers.unverifiedEmails.length > 0
      ? `only has an unverified email, and this instance requires an email${hint}`
      : "no email, which this instance requires";
  }
  if (
    required("phone_number") &&
    !identifiers.primaryPhone &&
    !reserved(identifiers.unverifiedPhones)
  ) {
    return identifiers.unverifiedPhones.length > 0
      ? `only has an unverified phone number, and this instance requires one${hint}`
      : "no phone number, which this instance requires";
  }
  if (required("username") && !hasValue(user.username)) {
    return "no username, which this instance requires";
  }
  return undefined;
}

/** A required first or last name the user lacks: `POST /v1/users` refuses it. */
function missingRequiredName(user: User, settings: UserSettingsJSON | null): string | undefined {
  if (!settings) return undefined;
  if (isRequired(settings, "first_name") && !hasValue(user.firstName)) {
    return "no first name, which this instance requires";
  }
  if (isRequired(settings, "last_name") && !hasValue(user.lastName)) {
    return "no last name, which this instance requires";
  }
  return undefined;
}

/** MFA a user can carry, and the setting `POST /v1/users` refuses it without. */
const MFA_SETTINGS = [
  {
    field: "totpSecret",
    attribute: "authenticator_app",
    reason: "has an authenticator app (TOTP) secret, and this instance has authenticator apps off",
    label: "Enable authenticator apps",
    path: ["auth_multi_factor", "authenticator_app", "enabled"],
  },
  {
    field: "backupCodes",
    attribute: "backup_code",
    reason: "has backup codes, and this instance has backup codes off",
    label: "Enable backup codes",
    path: ["auth_multi_factor", "backup_code", "enabled"],
  },
] as const;

/**
 * MFA the instance has off. Rejected rather than dropped: importing the user
 * without it would quietly take away their second factor.
 */
function mfaProblem(user: User, settings: UserSettingsJSON | null): string | undefined {
  if (!settings) return undefined;
  return MFA_SETTINGS.find(
    ({ field, attribute }) => hasValue(user[field]) && !isEnabled(settings, attribute),
  )?.reason;
}

/** Sign-in strategies that don't count as a way in without a password, per clerk_go. */
const NOT_ALTERNATIVE_SIGN_IN = new Set([
  "passkey",
  "ticket",
  "reset_password_email_code",
  "reset_password_phone_code",
]);

/**
 * True when the instance offers no way to sign in but a password. Clerk then
 * refuses `skip_password_requirement`, so a user without a digest can't be
 * created. Mirrors `create_service.go`: `FirstFactors()` minus the strategies
 * that are no way in on their own. Clerk never lists `password` itself as a
 * first factor, and a password reset doesn't count.
 *
 * ponytail: Google One Tap counts for Clerk when Google uses custom
 * credentials, which FAPI doesn't serve; a Google set up for One Tap alone
 * reads as no way in, so those users are rejected rather than created.
 */
export function passwordIsOnlySignIn(settings: UserSettingsJSON): boolean {
  const strategies = firstFactorStrategies(settings);
  for (const [strategy, social] of Object.entries(settings.social ?? {})) {
    if (social?.enabled && social.authenticatable) strategies.add(strategy);
  }
  if (settings.enterprise_sso?.enabled) strategies.add("enterprise_sso");
  return [...strategies].every((strategy) => NOT_ALTERNATIVE_SIGN_IN.has(strategy));
}

/** The first-factor strategies the instance's identifiers offer (`email_code`, `password`, …). */
function firstFactorStrategies(settings: UserSettingsJSON): Set<string> {
  const strategies = new Set<string>();
  for (const attribute of Object.values(settings.attributes ?? {})) {
    if (attribute?.used_for_first_factor) {
      for (const strategy of attribute.first_factors ?? []) strategies.add(strategy);
    }
  }
  return strategies;
}

/** True when the instance needs legal acceptance this user has no record of. */
function lacksLegalAcceptance(user: User, settings: UserSettingsJSON | null): boolean {
  return (
    Boolean(settings?.sign_up?.legal_consent_enabled) &&
    !user.legalAcceptedAt &&
    !user.skipLegalChecks
  );
}

/** What FAPI serves under `username_settings`; `@clerk/shared` types only the lengths. */
type UsernameSettings = {
  min_length?: number;
  max_length?: number;
  allow_extended_special_characters?: boolean;
  allow_numeric_usernames?: boolean;
};

const USERNAME_DEFAULT = /^[a-zA-Z0-9_-]+$/;
const USERNAME_EXTENDED = /^[a-zA-Z0-9!#$'+.^_`~-]+$/;

const PHONE_FIELDS = ["phone", "phoneNumbers", "unverifiedPhoneNumbers"] as const;

/**
 * Numeric usernames make Clerk require phones in E.164 form, on import and at
 * sign-up (`requireE164` in clerk_go's create_service.go). Clerk trims the
 * phone before it checks.
 */
const isE164 = (phone: string) => /^\+[1-9]\d{1,14}$/.test(phone.trim());

/**
 * The file's phones Clerk would refuse once numeric usernames are on. None
 * where the instance has phones off: they are stripped before the create.
 */
function loosePhoneCount(users: User[], settings: UserSettingsJSON | null): number {
  if (settings && !acceptsIdentifier(settings, "phone_number")) return 0;
  return users.reduce((count, user) => {
    const { primaryPhone, additionalPhones, unverifiedPhones } = splitIdentifiers(user);
    const phones = [primaryPhone, ...additionalPhones, ...unverifiedPhones];
    return count + phones.filter((phone) => phone !== undefined && !isE164(phone)).length;
  }, 0);
}

/** The username options a reject asks for, and the config leaf that turns each on. */
const USERNAME_OPTIONS = [
  {
    rule: "allow_numeric_usernames",
    // Clerk ties strict E.164 phones to this setting (create_service.go).
    label:
      "Allow numeric usernames (Clerk then requires phone numbers in E.164 form, on import and at sign-up)",
    needs: (username: string) => !/[a-zA-Z]/.test(username),
  },
  {
    rule: "allow_extended_special_characters",
    label: "Allow extended special characters in usernames",
    needs: (username: string) =>
      !USERNAME_DEFAULT.test(username) && USERNAME_EXTENDED.test(username),
  },
] as const;

/**
 * Clerk's username rules, mirrored from `validate.Username` in clerk_go, so a
 * username the instance would refuse is a reject here rather than a failed
 * create. Clerk checks them with usernames off too.
 */
function usernameProblem(
  user: User,
  settings: UserSettingsJSON | null,
  loosePhones = 0,
): string | undefined {
  const username = user.username;
  if (!settings || typeof username !== "string" || !username) return undefined;

  const rules = (settings as { username_settings?: UsernameSettings }).username_settings ?? {};
  const length = [...username].length;
  if (rules.min_length !== undefined && rules.max_length !== undefined) {
    if (length < rules.min_length || length > rules.max_length) {
      return `username is not ${rules.min_length}–${rules.max_length} characters, which this instance requires`;
    }
  }
  if (!rules.allow_numeric_usernames && !/[a-zA-Z]/.test(username)) {
    const phones =
      loosePhones > 0
        ? `, though Clerk would then refuse the file's ${plural(loosePhones, "phone")} not in E.164 form`
        : "";
    return `username has no letters; turn on numeric usernames to allow it${phones}`;
  }
  if (rules.allow_extended_special_characters) {
    if (!USERNAME_EXTENDED.test(username)) return "username has characters Clerk does not allow";
    if (/^\+[1-9]\d{1,14}$/.test(username))
      return "username is a phone number, which Clerk does not allow";
    return undefined;
  }
  if (!USERNAME_DEFAULT.test(username)) {
    return USERNAME_EXTENDED.test(username)
      ? "username has special characters this instance does not allow; turn on extended special characters"
      : "username has characters Clerk does not allow";
  }
  return undefined;
}

/**
 * TLDs Clerk refuses for any email: clerk_go's `emailaddress.nonRoutableTLDs`,
 * where placeholder addresses live (`…@phone.local`, `anon-…@anonymous.invalid`),
 * plus the common private ones the public suffix list leaves out.
 *
 * ponytail: Clerk refuses any TLD not on the public suffix list; this names
 * the usual ones instead of taking the list as a dependency.
 */
const NON_ROUTABLE_TLDS = new Set([
  "arpa",
  "local",
  "invalid",
  "example",
  "test",
  "internal",
  "lan",
  "corp",
  "home",
  "localdomain",
  "intranet",
  "private",
]);

/**
 * An address shape Clerk accepts, loosely: one `@`, no spaces, a dotted host,
 * a local part of at most 64 bytes and 254 in all. Non-ASCII is fine, as it
 * is in clerk_go (`josé@x.dev`).
 */
function isEmailShaped(email: string): boolean {
  const at = email.lastIndexOf("@");
  return (
    /^[^\s@]+@[^\s@]+\.[^\s@.]+$/.test(email) &&
    Buffer.byteLength(email.slice(0, at)) <= 64 &&
    email.length <= 254
  );
}
const EMAIL_FIELDS = ["email", "emailAddresses", "unverifiedEmailAddresses"] as const;

function isRefusedEmail(email: string): boolean {
  if (!isEmailShaped(email)) return true;
  const host = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
  // Clerk's own dev domains sit under `.test` and are accepted.
  if (host.endsWith(".clerk.test")) return false;
  return NON_ROUTABLE_TLDS.has(host.slice(host.lastIndexOf(".") + 1));
}

/** The user without the emails Clerk would refuse, and those emails. */
function dropRefusedEmails(user: User): { user: User; refused: string[] } {
  const refused: string[] = [];
  let kept: User | undefined;
  for (const field of EMAIL_FIELDS) {
    const value = user[field];
    if (value === undefined) continue;
    const list = Array.isArray(value) ? value : [value];
    const bad = list.filter(isRefusedEmail);
    if (bad.length === 0) continue;
    refused.push(...bad);
    kept ??= { ...user };
    const good = list.filter((email) => !isRefusedEmail(email));
    if (good.length > 0) kept[field] = good;
    else delete kept[field];
  }
  return { user: kept ?? user, refused };
}

/**
 * The user without the phones Clerk would refuse where numeric usernames are
 * on: not in E.164 form. Dropped, as the create's retry would drop them, so
 * the checks see what is sent.
 */
function dropLoosePhones(
  user: User,
  settings: UserSettingsJSON | null,
): { user: User; dropped: boolean } {
  const rules = (settings as { username_settings?: UsernameSettings } | null)?.username_settings;
  // Phones the instance has off are stripped anyway, whatever their form.
  if (!rules?.allow_numeric_usernames || (settings && !acceptsIdentifier(settings, "phone_number")))
    return { user, dropped: false };
  let kept: User | undefined;
  for (const field of PHONE_FIELDS) {
    const value = user[field];
    if (value === undefined) continue;
    const list = Array.isArray(value) ? value : [value];
    if (list.every(isE164)) continue;
    kept ??= { ...user };
    const good = list.filter(isE164);
    if (good.length > 0) kept[field] = good;
    else delete kept[field];
  }
  return { user: kept ?? user, dropped: kept !== undefined };
}

function loosePhoneWarning(count: number): string[] {
  if (count === 0) return [];
  return [
    `${plural(count, "user")} ${count === 1 ? "has" : "have"} a phone not in E.164 form, which is dropped: with numeric usernames on, Clerk requires E.164`,
  ];
}

/** Clerk's cap on a first or last name, in bytes (`firstNameMaxLen` in clerk_go). */
const NAME_MAX_BYTES = 256;

/**
 * A name Clerk refuses: blank (only whitespace or unprintable characters),
 * over {@link NAME_MAX_BYTES}, or what clerk_go's `NameForAbusePreventionLoose`
 * refuses, approximated: a phone number (10–15 digits, or fewer behind a
 * `+`/`00`), a URL with a scheme or path that isn't part of an email, or an
 * HTML tag. Better Auth's phone sign-up stores the number as the name, so this
 * is common, not exotic.
 */
function nameProblem(name: string): string | undefined {
  // Go's `unicode.IsPrint` refuses control and format characters (\p{C}).
  if (/^[\s\p{C}]+$/u.test(name)) return "blank";
  if (Buffer.byteLength(name) > NAME_MAX_BYTES) return "too long";
  for (const candidate of name.match(/(?:\+|00)?\d[\d\s().-]{5,}\d/g) ?? []) {
    const digits = candidate.replace(/\D/g, "").length;
    const international = /^(\+|00)/.test(candidate.trim());
    if (digits <= 15 && (digits >= 10 || (international && digits >= 7))) return "a phone number";
  }
  // Clerk accepts an email as a name (NameForAbusePreventionLoose), and a URL
  // that is part of one.
  const hasEmail = /\S+@\S+\.\S+/.test(name);
  if (!hasEmail && /:\/\/|\b[\w-]+(\.[\w-]+)+[/?#]/.test(name)) return "a URL";
  if (/<\/?[a-z!][^>]*>/i.test(name)) return "HTML";
  return undefined;
}

/** The user without a first or last name Clerk would refuse. */
function dropRefusedNames(user: User): { user: User; dropped: boolean } {
  let kept: User | undefined;
  for (const field of ["firstName", "lastName"] as const) {
    const value = user[field];
    if (typeof value === "string" && nameProblem(value)) {
      kept ??= { ...user };
      delete kept[field];
    }
  }
  return { user: kept ?? user, dropped: kept !== undefined };
}

/**
 * A phone number with its punctuation stripped, so `+1 555-555-0100` and
 * `+15555550100` compare equal.
 *
 * ponytail: punctuation only; a national number without its country code
 * still differs from its E.164 form. Full parsing would need a dependency.
 */
const phoneKey = (phone: string) => phone.replace(/[^\d+]/g, "");

const hasAnyIdentifier = (user: User) =>
  [...EMAIL_FIELDS, "phone", "phoneNumbers", "unverifiedPhoneNumbers", "username"].some((field) =>
    hasValue(user[field as keyof User]),
  );

const DUPLICATE_SOURCE_ID = "duplicate source ID in the file";

/**
 * First user in the file to claim each email, phone, and source ID.
 *
 * Keyed by record, not source ID: two records with one source ID must not
 * share a verdict, or the one kept would be rejected along with its copy.
 *
 * Only what `POST /v1/users` carries is matched, as in
 * {@link findInstanceDuplicates}: an extra email is attached after the
 * create, and a clash there fails only as a note on the user.
 *
 * @returns Each duplicate's reason, and the earlier user kept in its place.
 */
function findFileDuplicates(
  users: User[],
  reserves: (user: User) => boolean = () => false,
): {
  reasons: Map<User, string>;
  keptBy: Map<User, string>;
} {
  const reasons = new Map<User, string>();
  const keptBy = new Map<User, string>();
  const seenIds = new Set<string>();
  const emails = new Map<string, string>();
  const phones = new Map<string, string>();
  const usernames = new Map<string, string>();

  for (const user of users) {
    if (seenIds.has(user.userId)) {
      reasons.set(user, DUPLICATE_SOURCE_ID);
      // The earlier record under the same ID is the one kept.
      keptBy.set(user, user.userId);
      continue;
    }
    seenIds.add(user.userId);

    const { emails: ownEmails, phones: ownPhones } = sentIdentifiers(user, reserves(user));

    const emailOwner = ownEmails.map((email) => emails.get(email.toLowerCase())).find(Boolean);
    const phoneOwner = ownPhones.map((phone) => phones.get(phoneKey(phone))).find(Boolean);
    // Clerk lowercases usernames, so the second create would fail.
    const username = typeof user.username === "string" ? user.username.toLowerCase() : "";
    const usernameOwner = username ? usernames.get(username) : undefined;
    // The first record in the file wins, whatever either holds: the source's
    // order decides, so the kept ID is named alongside the reject.
    if (emailOwner) {
      reasons.set(user, "email is also used by an earlier user in the file, which is kept");
      keptBy.set(user, emailOwner);
      continue;
    }
    if (phoneOwner) {
      reasons.set(user, "phone number is also used by an earlier user in the file, which is kept");
      keptBy.set(user, phoneOwner);
      continue;
    }
    if (usernameOwner) {
      reasons.set(user, "username is also used by an earlier user in the file, which is kept");
      keptBy.set(user, usernameOwner);
      continue;
    }
    for (const email of ownEmails) emails.set(email.toLowerCase(), user.userId);
    for (const phone of ownPhones) phones.set(phoneKey(phone), user.userId);
    if (username) usernames.set(username, user.userId);
  }
  return { reasons, keptBy };
}

/**
 * Whether a user's unverified identifiers are (or will be) created reserved:
 * an adopted user's by what its create recorded, everyone else's by this
 * run's flag.
 */
function reservesFor(input: CheckInput): (user: User) => boolean {
  return (user) =>
    input.adoptedSourceIds?.has(user.userId)
      ? Boolean(input.reservedSourceIds?.has(user.userId))
      : Boolean(input.reserveUnverified);
}

/**
 * The emails and phones `POST /v1/users` sends for a user: the verified
 * primary, plus the unverified ones when they are created reserved.
 */
function sentIdentifiers(user: User, reserveUnverified: boolean) {
  const { primaryEmail, primaryPhone, unverifiedEmails, unverifiedPhones } = splitIdentifiers(user);
  return {
    emails: [
      ...(primaryEmail ? [primaryEmail] : []),
      ...(reserveUnverified ? unverifiedEmails : []),
    ],
    phones: [
      ...(primaryPhone ? [primaryPhone] : []),
      ...(reserveUnverified ? unverifiedPhones : []),
    ],
  };
}

/**
 * Users the instance already holds, found by source ID, the emails and phones
 * the create sends, or username.
 *
 * Only what `POST /v1/users` itself carries is looked up: an extra email that
 * collides is attached after the user exists, fails on its own, and is noted
 * on the user's line rather than failing them.
 */
async function findInstanceDuplicates(
  users: User[],
  input: CheckInput,
): Promise<Map<string, string>> {
  const byExternalId = new Map<string, string>();
  const byEmail = new Map<string, string>();
  const byPhone = new Map<string, string>();
  const byUsername = new Map<string, string>();

  for (const user of users) {
    const sent = sentIdentifiers(user, reservesFor(input)(user));
    byExternalId.set(user.userId, user.userId);
    for (const email of sent.emails) byEmail.set(email.toLowerCase(), user.userId);
    for (const phone of sent.phones) byPhone.set(phoneKey(phone), user.userId);
    if (typeof user.username === "string" && user.username) {
      byUsername.set(user.username.toLowerCase(), user.userId);
    }
  }

  // The four lookups run at once, so they share one count.
  const progress = { done: 0, total: 0 };
  const lookup = async (
    filter: "external_id" | "email_address" | "phone_number" | "username",
    values: Iterable<string>,
  ) =>
    lookupUsers({
      filter,
      values: [...values],
      secretKey: input.secretKey,
      schedule: input.schedule,
      spinner: input.spinner,
      label: "Checking for users already in the instance",
      progress,
    });

  const found: LookedUpUser[] = (
    await Promise.all([
      lookup("external_id", byExternalId.keys()),
      lookup("email_address", byEmail.keys()),
      lookup("phone_number", byPhone.keys()),
      lookup("username", byUsername.keys()),
    ])
  ).flat();

  const reasons = new Map<string, string>();

  for (const existing of found) {
    // An adopted user is its own record's create, so it clashes with nothing
    // in that record; its identifiers still clash with every other user's.
    const own = input.adoptedClerkIds?.has(existing.id) ? existing.external_id : undefined;
    const claim = (sourceId: string | undefined, reason: string) => {
      if (sourceId && sourceId !== own && !reasons.has(sourceId)) reasons.set(sourceId, reason);
    };
    if (existing.external_id) {
      claim(byExternalId.get(existing.external_id), ALREADY_IMPORTED);
    }
    for (const email of existing.email_addresses ?? []) {
      claim(
        byEmail.get((email.email_address ?? "").toLowerCase()),
        "email is already used by a user in the instance",
      );
    }
    for (const phone of existing.phone_numbers ?? []) {
      claim(
        byPhone.get(phoneKey(phone.phone_number ?? "")),
        "phone number is already used by a user in the instance",
      );
    }
    if (existing.username) {
      claim(
        byUsername.get(existing.username.toLowerCase()),
        "username is already taken in the instance",
      );
    }
  }
  return reasons;
}

/** Supabase users whose every provider is off in Clerk: they could never sign in. */
function findDisabledProviderRejects(input: CheckInput): Map<string, string> {
  const reasons = new Map<string, string>();
  if (!input.supabaseRows || !input.settings) return reasons;

  const enabled = enabledSocialProviders(input.settings);
  const disabled = findDisabledProviders(input.supabaseRows, enabled, toClerkStrategy);
  if (disabled.length === 0) return reasons;

  const { excludedIds } = findUsersWithOnlyDisabledProviders(input.supabaseRows, disabled);
  // A disabled provider only strands a user with no other way in: a verified
  // or reserved email or phone the instance signs in with by code or link
  // still works.
  const strategies = firstFactorStrategies(input.settings);
  const usersById = new Map(input.users.map((user) => [user.userId, user]));
  const reserves = reservesFor(input);
  const canSignInOtherwise = (id: string) => {
    const user = usersById.get(id);
    if (!user) return false;
    // An email Clerk refuses, or a phone not in E.164 form with numeric
    // usernames on, is stripped before the create, so it is no way in.
    const sent = dropLoosePhones(dropRefusedEmails(user).user, input.settings).user;
    const { emails, phones } = sentIdentifiers(sent, reserves(user));
    return (
      (emails.length > 0 && (strategies.has("email_code") || strategies.has("email_link"))) ||
      (phones.length > 0 && strategies.has("phone_code"))
    );
  };
  // Each reject names only that user's own providers.
  const rowsById = new Map(input.supabaseRows.map((row) => [String(row.id), row]));
  for (const id of excludedIds) {
    if (canSignInOtherwise(id)) continue;
    const own = getUserProviders(rowsById.get(id) ?? {}).filter((p) => disabled.includes(p));
    // Clerk can't turn on a provider it doesn't offer, so say which is which.
    const why = (provider: string) =>
      clerkOffersProvider(provider) ? "not enabled in Clerk" : "not offered by Clerk";
    const kinds = new Set(own.map(why));
    const names =
      kinds.size === 1
        ? `${own.map(providerLabel).join(", ")}, which ${own.length === 1 ? "is" : "are"} ${[...kinds][0]}`
        : own.map((provider) => `${providerLabel(provider)} (${why(provider)})`).join(", ");
    reasons.set(id, `only signs in with ${names}`);
  }
  return reasons;
}

// --- Warnings and fixes ----------------------------------------------------

/** The Supabase rows for just these users, so provider counts describe them alone. */
function rowsFor(input: CheckInput, users: User[]): Record<string, unknown>[] {
  if (!input.supabaseRows) return [];
  const ids = new Set(users.map((user) => user.userId));
  return input.supabaseRows.filter((row) => ids.has(String(row.id)));
}

/** Users per social provider, from Supabase's rows or the source's own reading. */
function socialCounts(input: CheckInput, users: User[]): Record<string, number> {
  if (input.supabaseRows) return countSocialProviders(rowsFor(input, users));
  const counts: Record<string, number> = {};
  for (const user of users) {
    for (const provider of input.socialProviders?.(user) ?? []) {
      counts[provider] = (counts[provider] ?? 0) + 1;
    }
  }
  return counts;
}

/** Each readiness row's field, with its article: "an email", not "a email". */
const FIELD_NOUNS: Record<string, string> = {
  email_address: "an email",
  phone_number: "a phone number",
  username: "a username",
  first_name: "a first name",
  last_name: "a last name",
};

function buildWarnings(input: CheckInput, importable: User[]): string[] {
  const warnings: string[] = [];

  if (input.settings && importable.length > 0) {
    const report = buildReadinessReport({
      analysis: analyzeFields(importable),
      settings: input.settings,
      providerCounts: socialCounts(input, importable),
    });
    for (const item of report.blocking) {
      if (item.consequence === "stored") {
        warnings.push(storedWarning(item.key, item.userCount));
        continue;
      }
      if (item.consequence !== "drops") continue;
      if (item.clerkRequired === true) {
        const missing = importable.length - item.userCount;
        warnings.push(
          item.key === "password"
            ? `${plural(missing, "user")} without a password, which this instance requires: they sign in another way, such as a code or a social account`
            : `${plural(missing, "user")} without ${FIELD_NOUNS[item.key] ?? item.label.toLowerCase()}, which this instance requires`,
        );
      } else {
        warnings.push(
          item.section === "social"
            ? `${plural(item.userCount, "user")} signed in with ${item.label}, which ${clerkOffersProvider(item.key) ? "is not enabled in Clerk" : "Clerk doesn't offer"}`
            : `${plural(item.userCount, "user")} ${item.userCount === 1 ? "has" : "have"} ${FIELD_NOUNS[item.key] ?? item.label.toLowerCase()}, which this instance is not set up to store`,
        );
      }
    }
  }

  const dropped = importable.filter((user) => user.passwordDropped).length;
  if (dropped > 0) {
    warnings.push(
      `${plural(dropped, "password")} Clerk cannot verify will be dropped: those users sign in another way, such as a code or a social account`,
    );
  }

  const unknown = Object.entries(input.unknownFields ?? {});
  if (unknown.length > 0) {
    warnings.push(
      `Clerk won't store: ${unknown
        .sort((a, b) => b[1] - a[1])
        .map(([field, count]) => `${field} (${plural(count, "user")})`)
        .join(", ")}`,
    );
  }

  return warnings;
}

/** Each field Clerk stores with its setting off, and what it does once turned on. */
const STORED_FIELDS: Record<string, { noun: string; verb: string }> = {
  password: { noun: "password", verb: "works" },
  username: { noun: "username", verb: "works" },
  first_name: { noun: "first name", verb: "shows" },
  last_name: { noun: "last name", verb: "shows" },
};

/**
 * A field Clerk stores with its setting off, so nothing is lost: it starts
 * working, or showing, once the setting is turned on.
 */
function storedWarning(key: string, count: number): string {
  const { noun, verb } = STORED_FIELDS[key] ?? { noun: key, verb: "works" };
  return `${plural(count, "user")} ${count === 1 ? "has" : "have"} a ${noun}, which this instance does not use: it is stored, and ${verb} only once ${noun}s are turned on`;
}

/** Shell-quotes a JSON payload for a single-quoted argument. */
function quoteJson(payload: unknown): string {
  return `'${JSON.stringify(payload).replace(/'/g, "'\\''")}'`;
}

/**
 * One `clerk config patch` per flagged setting, built from the same rows the
 * warnings and rejects come from.
 *
 * These are offers, not corrections: an instance that requires an email is
 * configured as its owner intended, and fixing the export may be the answer.
 *
 * @param users - Everyone a fix could clear a reject for.
 * @param importable - The users the import sends: a name, username or
 *   password only rejected users carry isn't brought across, so a fix that
 *   keeps it helps nobody.
 */
function buildFixes(input: CheckInput, users: User[], importable: User[]): Fix[] {
  if (!input.settings || users.length === 0) return [];

  const report = buildReadinessReport({
    analysis: analyzeFields(users),
    settings: input.settings,
    providerCounts: socialCounts(input, users),
  });

  // An unverified email does not satisfy a required one, so a file of only
  // unverified addresses flags the requirement even when every user has one.
  // Created reserved, it does, and making email optional fixes nothing.
  const unverifiedOnly =
    !input.reserveUnverified &&
    users.some((user) => {
      const identifiers = splitIdentifiers(user);
      return !identifiers.primaryEmail && identifiers.unverifiedEmails.length > 0;
    });
  // A name, username or password row that isn't a reject only keeps data:
  // what a rejected user carries isn't brought across, so only the users the
  // import sends count for it. A row that rejects (a required name) counts
  // everyone.
  // ponytail: turning usernames on can be the first of two fixes for a
  // refused numeric username; counting that case needs the username fixes'
  // own rules here.
  const keepsData = (item: ReadinessItem) =>
    item.consequence !== "rejects" &&
    (item.section === "model" || item.section === "auth" || item.key === "username");
  const kept = new Set(
    buildReadinessReport({ analysis: analyzeFields(importable), settings: input.settings })
      .blocking.filter(keepsData)
      .map((item) => item.key),
  );
  const flagged = report.blocking.filter((item) => !keepsData(item) || kept.has(item.key));
  if (
    unverifiedOnly &&
    isRequired(input.settings, "email_address") &&
    isEnabled(input.settings, "email_address") &&
    !flagged.some((item) => item.key === "email_address")
  ) {
    const email = report.items.find((item) => item.key === "email_address");
    if (email)
      flagged.unshift({ ...email, clerkRequired: true, blocking: true, consequence: "rejects" });
  }

  // Always name the instance: without it, `clerk config patch` acts on the
  // linked profile's development instance, whatever key this import used. A
  // `key_` ID is a stand-in for an instance Clerk didn't name, so there is
  // nothing to pass; point at the Dashboard instead. A key from --secret-key
  // names no app, and without --app the patch goes to the linked one, so the
  // command carries a placeholder the user fills in: `APP_ID`, which a shell
  // passes as is and Clerk answers "app not found", where `<app_id>` would
  // be read as a redirect.
  const { appId, instanceId } = input.target;
  const named = isClerkInstanceId(instanceId);
  const flags = ` --app ${appId ?? APP_ID_PLACEHOLDER} --instance ${instanceId}`;
  const settings = input.settings;
  const mfaOff = MFA_SETTINGS.filter(
    ({ field, attribute }) =>
      !isEnabled(settings, attribute) && users.some((user) => hasValue(user[field])),
  );
  // Clerk refuses backup codes as the only second factor, so with none on, a
  // lone "Enable backup codes" patch fails. A file of SMS-MFA users has backup
  // codes but no TOTP secrets, and would get only that patch. Turn
  // authenticator apps on in the same patch.
  // ponytail: always picks authenticator apps; SMS codes also work, which
  // only the user can choose.
  const otherSecondFactor = Object.entries(settings.attributes).some(
    ([name, attr]) =>
      name !== "backup_code" && attr?.used_for_second_factor && attr.second_factors?.length,
  );
  const mfa =
    !otherSecondFactor && mfaOff.some(({ attribute }) => attribute === "backup_code")
      ? [
          {
            label: "Enable authenticator apps and backup codes",
            writes: MFA_SETTINGS.map(({ path }) => ({ path: [...path], value: true })),
          },
        ]
      : mfaOff.map(({ label, path }) => ({ label, writes: [{ path: [...path], value: true }] }));
  // Usernames off are not checked by these rejects; see `dropRefusedOffUsername`.
  const rules = (settings as { username_settings?: UsernameSettings }).username_settings ?? {};
  const usernames = isEnabled(settings, "username")
    ? users.flatMap((user) => (typeof user.username === "string" ? [user.username] : []))
    : [];
  // Numeric usernames make Clerk refuse any phone not in E.164 form, so the
  // fix is not offered to a file whose phones would then be refused.
  const looseFormat = loosePhoneCount(users, settings) > 0;
  const username = USERNAME_OPTIONS.filter(
    ({ rule, needs }) =>
      !rules[rule] && usernames.some(needs) && !(rule === "allow_numeric_usernames" && looseFormat),
  ).map(({ rule, label }) => ({ label, writes: [{ path: ["auth_username", rule], value: true }] }));

  return [...buildSettingChanges(flagged), ...mfa, ...username].map((change) =>
    named
      ? {
          label: change.label,
          command: `clerk config patch${flags} --json ${quoteJson(buildChangePayload([change]))}`,
        }
      : { label: change.label, url: DASHBOARD_URL },
  );
}

// --- The whole check -------------------------------------------------------

function countReasons(rejects: Reject[]): ReasonCount[] {
  const counts = new Map<string, number>();
  for (const { reason } of rejects) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts].map(([reason, count]) => ({ reason, count }));
}

/**
 * Removes the emails or phones Clerk would refuse: those of an instance that
 * neither has the identifier on nor signs in or does MFA with it.
 *
 * The warnings already say they are dropped, but Clerk does not drop them: it
 * refuses the whole create (`phone_number is not a valid parameter`). A
 * username is not among them: Clerk stores it with usernames off.
 */
function dropDisabledIdentifiers(user: User, settings: UserSettingsJSON | null): User {
  if (!settings) return user;
  const fields = [
    ...(acceptsIdentifier(settings, "email_address")
      ? []
      : (["email", "emailAddresses", "unverifiedEmailAddresses"] as const)),
    ...(acceptsIdentifier(settings, "phone_number")
      ? []
      : (["phone", "phoneNumbers", "unverifiedPhoneNumbers"] as const)),
  ];
  if (!fields.some((field) => field in user)) return user;
  const kept = { ...user };
  for (const field of fields) delete kept[field];
  return kept;
}

/**
 * The user without a username Clerk would refuse, where usernames are off:
 * Clerk still checks it there, and nothing signs in with it, so it is dropped
 * rather than costing the user.
 */
function dropRefusedOffUsername(
  user: User,
  settings: UserSettingsJSON | null,
): { user: User; dropped: boolean } {
  if (!settings || isEnabled(settings, "username") || !usernameProblem(user, settings)) {
    return { user, dropped: false };
  }
  const { username: _dropped, ...kept } = user;
  return { user: kept as User, dropped: true };
}

function refusedUsernameWarning(count: number): string[] {
  if (count === 0) return [];
  return [
    `${plural(count, "user")} ${count === 1 ? "has" : "have"} a username Clerk refuses, which is dropped: this instance has usernames off`,
  ];
}

function refusedNameWarning(count: number): string[] {
  if (count === 0) return [];
  return [
    `${plural(count, "user")} ${count === 1 ? "has" : "have"} a name Clerk refuses (a phone number, a URL, HTML, blank, or over ${NAME_MAX_BYTES} bytes), which is dropped`,
  ];
}

/**
 * Users whose ban was due to end. Clerk's ban has no end, so they stay banned
 * until someone lifts it in Clerk; the latest end date says how long to watch.
 */
function temporaryBanWarning(users: User[]): string[] {
  const ends = users.flatMap((user) => (user.banned && user.banEndsAt ? [user.banEndsAt] : []));
  if (ends.length === 0) return [];
  const latest = ends.sort().at(-1)?.slice(0, 10);
  return [
    `${plural(ends.length, "user")} ${ends.length === 1 ? "has a ban that ends" : "have bans that end"} by ${latest}; Clerk's ban has no end, so ${ends.length === 1 ? "it stays" : "they stay"} banned until unbanned in Clerk`,
  ];
}

function legalWarning(count: number): string[] {
  if (count === 0) return [];
  return [
    `${plural(count, "user")} ${count === 1 ? "has" : "have"} no legal acceptance on record, and ${count === 1 ? "is" : "are"} created without it (--skip-legal-checks)`,
  ];
}

function placeholderWarning(count: number): string[] {
  if (count === 0) return [];
  return [
    `${plural(count, "user")} ${count === 1 ? "has" : "have"} an email Clerk refuses (malformed, or a domain such as .local or .invalid), which is dropped`,
  ];
}

/**
 * The reason for a user an earlier import already created here. Exported so
 * the import can name the run that created them.
 */
export const ALREADY_IMPORTED = "already in the instance, with this source ID";

export async function checkImport(input: CheckInput): Promise<ImportChecks> {
  const skipped: Reject[] = [];
  const rejects: Reject[] = input.failures.map((failure) => ({
    sourceId: failure.userId,
    reason: `invalid: ${failure.error}`,
    inFile: true,
  }));

  const disabledProviders = findDisabledProviderRejects(input);
  // Users an earlier attempt already created, which this one only attaches.
  const adopted = (user: User) => input.adoptedSourceIds?.has(user.userId) ?? false;

  // Users that pass every per-user check. Only these claim identifiers in
  // the file: a rejected record must not cost a later one its email. Each is
  // stripped of what Clerk would refuse, so the duplicate checks see only
  // what is sent; `unstripped` keeps what the warnings describe.
  const passed: User[] = [];
  const unstripped = new Map<User, User>();
  // The file's own record for each, which the fixes are built from.
  const originals = new Map<User, User>();
  const placeholderEmails = new Set<string>();
  const refusedNames = new Set<string>();
  const refusedUsernames = new Set<string>();
  const loosePhoneUsers = new Set<string>();
  const loosePhones = loosePhoneCount(input.users, input.settings);
  // Users no setting would let in, who earn no fix: a duplicate, one whose own
  // record stops it, or one the user limit leaves out. A record is checked
  // apart from the reason shown, since a fix for that one would not import a
  // user the next one still stops.
  const unfixable = new Set<User>();
  for (const original of input.users) {
    const named = dropRefusedNames(original);
    if (named.dropped) refusedNames.add(original.userId);
    const usernamed = dropRefusedOffUsername(named.user, input.settings);
    if (usernamed.dropped) refusedUsernames.add(original.userId);
    const { user: emailed, refused } = dropRefusedEmails(usernamed.user);
    const phoned = dropLoosePhones(emailed, input.settings);
    if (phoned.dropped) loosePhoneUsers.add(original.userId);
    const user = phoned.user;
    const sent = dropDisabledIdentifiers(user, input.settings);
    // The file's own data, which the same file brings back on a continue.
    const refusedOnly =
      refused.length > 0 && !phoned.dropped && !hasAnyIdentifier(user)
        ? "only has emails Clerk refuses (malformed, or a domain that can't receive mail)"
        : undefined;
    const hashProblem =
      user.password && user.passwordHasher
        ? hashShapeProblem(user.password, user.passwordHasher)
        : undefined;
    if (!adopted(original) && (original.skipReason || refusedOnly || hashProblem))
      unfixable.add(original);
    const reserve = reservesFor(input)(user);
    const reason = adopted(original)
      ? undefined
      : (original.skipReason ??
        (refused.length > 0 && phoned.dropped && !hasAnyIdentifier(user)
          ? "only has emails Clerk refuses and phones not in E.164 form (numeric usernames are on)"
          : undefined) ??
        refusedOnly ??
        (phoned.dropped && !hasAnyIdentifier(user)
          ? "only has phones not in E.164 form, which this instance refuses (numeric usernames are on)"
          : undefined) ??
        // A required phone the file has, but only in a form Clerk refuses here.
        (phoned.dropped &&
        missingRequiredIdentifier(user, input.settings, reserve) &&
        !missingRequiredIdentifier(emailed, input.settings, reserve)
          ? "its phones aren't in E.164 form, and this instance requires a phone number (numeric usernames are on)"
          : undefined) ??
        missingRequiredIdentifier(user, input.settings, reserve, !input.reserveLocked) ??
        // Stripping the identifiers the instance has off can leave nothing to
        // sign in with; Clerk would still create the user.
        (!hasAnyIdentifier(sent)
          ? "has no identifier this instance accepts (its email or phone is turned off, or its username is one Clerk refuses)"
          : undefined) ??
        missingRequiredName(user, input.settings) ??
        mfaProblem(user, input.settings) ??
        (!user.password && input.settings && passwordIsOnlySignIn(input.settings)
          ? "no password, and password is this instance's only way to sign in"
          : undefined) ??
        (!input.skipLegalChecks && lacksLegalAcceptance(user, input.settings)
          ? "no legal acceptance on record, which this instance requires (--skip-legal-checks imports them without it)"
          : undefined) ??
        usernameProblem(user, input.settings, loosePhones) ??
        hashProblem ??
        disabledProviders.get(user.userId));
    if (reason && reason === original.skipReason) {
      skipped.push({ sourceId: user.userId, reason, inFile: true });
    } else if (reason) {
      const inFile = reason === refusedOnly || reason === hashProblem;
      rejects.push({ sourceId: user.userId, reason, ...(inFile ? { inFile: true as const } : {}) });
    } else {
      passed.push(sent);
      unstripped.set(sent, user);
      originals.set(sent, original);
      if (refused.length > 0) placeholderEmails.add(user.userId);
    }
  }

  // An adopted user already holds its email, phone, and username in Clerk, so
  // it claims them first, wherever it sits in the file: a fresh record sharing
  // one is the create Clerk would refuse, and is not kept in its place.
  const { reasons: fileDuplicates, keptBy } = findFileDuplicates(
    [...passed.filter(adopted), ...passed.filter((user) => !adopted(user))],
    reservesFor(input),
  );
  let candidates: User[] = [];
  for (const user of passed) {
    const kept = keptBy.get(user);
    const holder = kept && !adopted(user) && input.adoptedSourceIds?.has(kept) ? kept : undefined;
    if (holder) {
      rejects.push({
        sourceId: user.userId,
        reason: "shares an email, phone or username with a user an earlier attempt already created",
        keptSourceId: holder,
        inFile: true,
      });
      unfixable.add(originals.get(user) ?? user);
      continue;
    }
    // An adopted user is in Clerk already, so an earlier record sharing its
    // email costs it nothing. A second record with its source ID would be
    // created as the same user, so that one is still rejected.
    const duplicate = fileDuplicates.get(user);
    const reason = adopted(user) && duplicate !== DUPLICATE_SOURCE_ID ? undefined : duplicate;
    if (reason) {
      rejects.push({
        sourceId: user.userId,
        reason,
        ...(kept ? { keptSourceId: kept } : {}),
        inFile: true,
      });
      unfixable.add(originals.get(user) ?? user);
    } else candidates.push(user);
  }

  const instanceDuplicates =
    candidates.length > 0
      ? await findInstanceDuplicates(candidates, input)
      : new Map<string, string>();
  const unique: User[] = [];
  for (const user of candidates) {
    const reason = adopted(user) ? undefined : instanceDuplicates.get(user.userId);
    if (reason) {
      rejects.push({ sourceId: user.userId, reason });
      unfixable.add(originals.get(user) ?? user);
    } else unique.push(user);
  }
  candidates = unique;

  // Checked against the live count and the importable users alone. The limit
  // is Clerk's own when it reported one; otherwise a development instance
  // falls back to CLERK_MIGRATE_DEV_USER_LIMIT, then the default.
  let quota: Quota | undefined;
  const userLimit = resolveUserLimit(input.maxAllowedUsers, input.instanceType);
  if (userLimit) {
    const { limit, source: limitSource } = userLimit;
    // An adopted user is in the instance's count already, and is never
    // created: only the new users take headroom, in file order.
    const headroom = Math.max(0, limit - (input.existingUsers ?? 0));
    const fresh = candidates.filter((user) => !adopted(user));
    const over = Math.max(0, fresh.length - headroom);
    quota = { existing: input.existingUsers ?? null, limit, limitSource, headroom, over };
    // Once the users that fit fill the room left, no setting lets another
    // new user in.
    if (fresh.length >= headroom) {
      const fits = new Set(fresh.slice(0, headroom).map((user) => originals.get(user) ?? user));
      for (const user of input.users) if (!adopted(user) && !fits.has(user)) unfixable.add(user);
    }
    if (over > 0) {
      // Clerk's own refusal names the same fix: a paid plan in production.
      const reason =
        limitSource !== "instance"
          ? `over the development instance's ${limit}-user limit (raised by Clerk? set CLERK_MIGRATE_DEV_USER_LIMIT)`
          : input.instanceType === "prod"
            ? `over this instance's ${limit}-user limit (upgrade to a paid plan to remove it)`
            : `over this instance's ${limit}-user limit (contact support to raise it)`;
      const past = new Set(fresh.slice(headroom));
      for (const user of past) rejects.push({ sourceId: user.userId, reason });
      candidates = candidates.filter((user) => !past.has(user));
    }
  }

  // The users the import sends, with the fields a disabled setting strips put
  // back, so the warnings and fixes can name what would be lost.
  const unstrippedImportable = candidates.map((user) => unstripped.get(user) ?? user);
  return {
    total: input.users.length + input.failures.length,
    importable: candidates.map((user) =>
      lacksLegalAcceptance(user, input.settings) ? { ...user, skipLegalChecks: true } : user,
    ),
    rejects,
    rejectReasons: countReasons(rejects),
    skipped,
    skippedReasons: countReasons(skipped),
    warnings: [
      ...buildWarnings(input, unstrippedImportable),
      ...placeholderWarning(candidates.filter((user) => placeholderEmails.has(user.userId)).length),
      ...refusedNameWarning(candidates.filter((user) => refusedNames.has(user.userId)).length),
      ...refusedUsernameWarning(
        candidates.filter((user) => refusedUsernames.has(user.userId)).length,
      ),
      ...loosePhoneWarning(candidates.filter((user) => loosePhoneUsers.has(user.userId)).length),
      ...temporaryBanWarning(candidates),
      ...legalWarning(
        candidates.filter((user) => lacksLegalAcceptance(user, input.settings)).length,
      ),
      // An unknown count is checked as zero; say so rather than imply it fit.
      ...(quota && quota.existing === null
        ? [
            `Could not read how many users this instance holds, so the ${quota.limit}-user limit was checked as if it were empty`,
          ]
        : []),
    ],
    fixes: buildFixes(
      input,
      input.users.filter((user) => !unfixable.has(user)),
      unstrippedImportable,
    ),
    ...(quota ? { quota } : {}),
    settingsUnavailable: input.settings === null,
  };
}
