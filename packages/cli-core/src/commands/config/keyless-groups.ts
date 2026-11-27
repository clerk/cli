/**
 * Keyless config access — reading and updating an unclaimed keyless application
 * through Clerk's Backend API, using only its instance secret key.
 *
 * The account-authenticated path (`lib/plapi.ts`) addresses one config document
 * per instance. BAPI has no such document: it exposes independent resources.
 * Rather than guess a mapping between the two shapes, the keyless payload
 * mirrors BAPI directly — one top-level key per resource — so what you write is
 * exactly what gets sent.
 *
 * Finding and addressing the application itself lives in `lib/keyless-target.ts`,
 * which the feature-toggle, whoami, and env commands share.
 *
 * The requests themselves run on the Effect service graph, in
 * `keyless.ts`. This module keeps the group table, the payload rules,
 * and promise adapters for the callers not yet on that graph.
 */

import { ERROR_CODE, type ErrorCode } from "../../startup/errors.ts";
import { keylessCopy, type KeyAccess } from "../../lib/copy.ts";

/**
 * BAPI resources reachable with an instance secret key, keyed by the name they
 * take in a keyless config payload. `readable: false` marks a resource BAPI
 * exposes for writes only (no GET route), so it never appears in a pull.
 *
 * Names follow the `object` field each endpoint returns, so what you write here
 * matches what the API calls it.
 */
const KEYLESS_GROUPS = {
  instance: { path: "/v1/instance", readable: true },
  communication: { path: "/v1/instance/communication", readable: true },
  restrictions: { path: "/v1/instance/restrictions", readable: false },
  organization_settings: { path: "/v1/instance/organization_settings", readable: true },
  protect: { path: "/v1/instance/protect", readable: true },
  oauth_application_settings: { path: "/v1/instance/oauth_application_settings", readable: true },
  // Backed by a beta route (`/v1/beta_features/instance_settings`) that updates
  // the auth config: restricted_to_allowlist, from_email_address,
  // progressive_sign_up, test_mode.
  instance_settings: { path: "/v1/beta_features/instance_settings", readable: false },
} as const;

export type KeylessGroup = keyof typeof KEYLESS_GROUPS;

export const KEYLESS_GROUP_NAMES = Object.keys(KEYLESS_GROUPS) as KeylessGroup[];

function isGroupName(name: string): name is KeylessGroup {
  return name in KEYLESS_GROUPS;
}

function isReadable(name: KeylessGroup): boolean {
  return KEYLESS_GROUPS[name].readable;
}

/**
 * Top-level keys that aren't a config group but ARE reachable on an unclaimed
 * keyless application — BAPI resource collections with their own routes,
 * verified live (`clerk api /enterprise_connections` lists and creates them
 * with just an instance secret key). Naming these in the "claim the app"
 * advice would send someone on a detour they don't need: `clerk api` already
 * works, and claiming wouldn't add them to the config document either.
 */
const API_REACHABLE_KEYLESS_KEYS = new Set([
  "enterprise_connections",
  "saml_connections",
  "oauth_applications",
  "domains",
  "allowlist_identifiers",
  "blocklist_identifiers",
]);

/**
 * Every field `PATCH /v1/instance` accepts, from the Backend API's own schema
 * (`additionalProperties: false`).
 *
 * This is the one group whose write can't be checked against anything: it
 * answers 204 with no body, so an unrecognised field name is indistinguishable
 * from an applied one — BAPI drops what it doesn't know rather than rejecting
 * it. Naming the fields here moves that failure forward to a usage error, and
 * is worth the maintenance precisely because the alternative is silent. Sending
 * `{"instance": {"password": "on"}}` used to report success and change nothing.
 *
 * Every other group echoes its new state back, so a typo there already surfaces
 * as a dropped field and needs no list.
 */
const INSTANCE_FIELDS = new Set([
  "test_mode",
  "hibp",
  "support_email",
  "clerk_js_version",
  "development_origin",
  "allowed_origins",
  "cookieless_dev",
  "url_based_session_syncing",
  "preferred_sign_in_strategy_when_password_required",
]);

/**
 * Auth settings people reach for on the `instance` group that BAPI has no route
 * for at all, mapped to the reason. Worth naming individually: "unsupported
 * field" reads like a typo, and someone who just tried to turn on GitHub sign-in
 * deserves to know no amount of retyping will do it.
 */
const ACCOUNT_ONLY_INSTANCE_FIELDS: Record<string, string> = {
  password: "which authentication strategies are enabled",
  phone_number: "which authentication strategies are enabled",
  username: "which authentication strategies are enabled",
  email_address: "which authentication strategies are enabled",
  passkey: "which authentication strategies are enabled",
  social: "social sign-in providers",
  oauth: "social sign-in providers",
  second_factors: "multi-factor authentication policy",
  application_name: "the application's name and branding",
};

/**
 * Why `instance` fields BAPI would silently discard are rejected, before the
 * request is sent. Applies only to that group — see `INSTANCE_FIELDS`.
 */
function instanceFieldsProblem(
  fields: Record<string, unknown>,
  access?: KeyAccess,
): string | undefined {
  const unknown = Object.keys(fields).filter((field) => !INSTANCE_FIELDS.has(field));
  if (unknown.length === 0) return undefined;

  const lines = [
    keylessCopy.unsupportedInstanceFieldsLine(unknown, access),
    keylessCopy.supportedInstanceFieldsLine([...INSTANCE_FIELDS]),
  ];

  // Say why, once per distinct reason, for the fields people actually try.
  const reasons = [
    ...new Set(
      unknown
        .map((field) => ACCOUNT_ONLY_INSTANCE_FIELDS[field])
        .filter((reason): reason is string => reason !== undefined),
    ),
  ];
  for (const reason of reasons) {
    lines.push(keylessCopy.noRouteForInstanceFieldLine(reason, access));
  }
  if (access && access.claimed !== false) {
    lines.push(keylessCopy.secretKeyCantChangeLine(unknown, access));
  }

  return lines.join("\n");
}

/** Why a keyless payload is rejected: the usage error's message and code. */
export interface KeylessPayloadProblem {
  message: string;
  code?: ErrorCode;
}

/**
 * Why `payload` can't be sent — keys that don't name a BAPI resource, a group
 * that isn't an object, or an `instance` field BAPI would drop — or undefined
 * when it can. Checked before anything is sent.
 *
 * @param access - Whether the key's application is claimed, and where the key
 *   came from, which only change how a refusal reads. See `KeyAccess`.
 */
export function keylessPayloadProblem(
  payload: Record<string, unknown>,
  access?: KeyAccess,
): KeylessPayloadProblem | undefined {
  const unknown = Object.keys(payload).filter((key) => !(key in KEYLESS_GROUPS));
  if (unknown.length > 0) {
    const apiReachable = unknown.filter((key) => API_REACHABLE_KEYLESS_KEYS.has(key));
    const accountOnly = unknown.filter((key) => !API_REACHABLE_KEYLESS_KEYS.has(key));

    const lines = [
      keylessCopy.unsupportedPayloadKeysLine(unknown, access),
      keylessCopy.supportedPayloadKeysLine(KEYLESS_GROUP_NAMES),
    ];

    // Point these at `clerk api` — they're reachable today, and claiming the
    // application wouldn't move them into the config document anyway.
    if (apiReachable.length > 0) {
      lines.push(keylessCopy.apiReachableKeysLine(apiReachable, access));
    }

    // Everything left really is part of the account-mode config document.
    if (accountOnly.length > 0) {
      lines.push(keylessCopy.claimForFullConfigLine(accountOnly, access));
    }

    return { message: lines.join("\n") };
  }

  for (const [key, value] of Object.entries(payload)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { message: keylessCopy.configKeyMustBeObject(key), code: ERROR_CODE.INVALID_JSON };
    }
  }

  const instanceProblem = payload.instance
    ? instanceFieldsProblem(payload.instance as Record<string, unknown>, access)
    : undefined;
  return instanceProblem ? { message: instanceProblem } : undefined;
}

export interface KeylessPullPlan {
  /** Requested names that aren't a keyless group; non-empty means a usage error. */
  unknown: string[];
  /** Said when the caller named a write-only group, which the pull omits. */
  unreadableWarning?: string;
  /** The groups to GET, in the order they land in the envelope. */
  reads: { name: KeylessGroup; path: string }[];
}

/**
 * What a keyless pull of `keys` (every readable group by default) reads, and
 * what it must reject or warn about first. Write-only groups are skipped — a
 * caller that asked for one by name is told rather than left to wonder where
 * it went.
 */
export function planKeylessPull(keys?: ReadonlyArray<string>): KeylessPullPlan {
  const unknown = (keys ?? []).filter((name) => !isGroupName(name));
  const requested = keys?.length ? keys.filter(isGroupName) : KEYLESS_GROUP_NAMES;

  // Only worth saying when the caller named a write-only group. A default pull
  // asks for everything, and reporting the same omission every time is noise.
  const unreadable = keys?.length ? requested.filter((name) => !isReadable(name)) : [];

  return {
    unknown,
    unreadableWarning:
      unreadable.length > 0
        ? `Clerk's Backend API has no read route for ${unreadable.join(", ")} — omitted from the output.`
        : undefined,
    reads: requested.filter(isReadable).map((name) => ({ name, path: KEYLESS_GROUPS[name].path })),
  };
}

/** The readable groups `payload` touches, for diffing before a write. */
export function readableGroupsOf(payload: Record<string, unknown>): KeylessGroup[] {
  return Object.keys(payload).filter(isGroupName).filter(isReadable);
}

/**
 * The PATCH each group in `payload` takes, in table order rather than payload
 * order so a partial failure always leaves the same prefix applied.
 */
export function planKeylessPatch(
  payload: Record<string, unknown>,
): { name: KeylessGroup; path: string }[] {
  return KEYLESS_GROUP_NAMES.filter((name) => name in payload).map((name) => ({
    name,
    path: KEYLESS_GROUPS[name].path,
  }));
}

export interface KeylessWriteVerification {
  /** Dotted `group.field` paths confirmed to hold the value that was sent. */
  verifiedFields: string[];
  /**
   * Dotted `group.field` paths the API's own response to the write doesn't
   * reflect — a 200 there means "request accepted", not "field applied", and
   * BAPI silently drops fields it doesn't recognize instead of rejecting them.
   */
  droppedFields: string[];
  /** Groups whose write answered with no body, so it can't be confirmed either way. */
  unverifiableGroups: KeylessGroup[];
}

export interface KeylessPatchResult {
  /** Per-group state as reported back by the API — same envelope shape a pull returns. */
  applied: Record<string, unknown>;
  verification: KeylessWriteVerification;
}
