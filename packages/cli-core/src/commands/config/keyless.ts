/**
 * Keyless config reads and writes on the Effect service graph, for
 * `config pull`, `config patch`, and the feature toggles. The groups and their
 * routes stay defined in `keyless-groups.ts`; see that module for why the keyless
 * payload mirrors BAPI's resources.
 */

import { Effect } from "effect";
import { Bapi } from "../../lib/bapi.ts";
import { keylessCopy } from "../../lib/copy.ts";
import { UsageError, withBapiContext } from "../../lib/errors.ts";
import { keyAccess, type KeylessTarget } from "../../lib/keyless-target.ts";
import { Log } from "../../lib/log.ts";
import {
  KEYLESS_GROUP_NAMES,
  type KeylessGroup,
  type KeylessPatchResult,
  keylessPayloadProblem,
  planKeylessPatch,
  planKeylessPull,
  readableGroupsOf,
} from "./keyless-groups.ts";

/**
 * Rejects a payload the Backend API can't take — see `keylessPayloadProblem` —
 * before any diff is printed or anything is sent.
 *
 * The check is worded for an unclaimed application. When it refuses, Clerk is
 * asked whether the application belongs to an account and the refusal is
 * worded for what Clerk said, or for either when it couldn't say. Only a
 * refusal costs the extra request.
 */
export const assertKeylessPayloadEffect = Effect.fn("config.assertKeylessPayload")(function* (
  target: KeylessTarget,
  payload: Record<string, unknown>,
) {
  const problem = keylessPayloadProblem(payload);
  if (!problem) return;
  const access = yield* keyAccess(target);
  return yield* new UsageError(keylessPayloadProblem(payload, access) ?? problem);
});

/**
 * Reads every readable group (or the ones named in `keys`) into a single
 * envelope. A named write-only group is omitted with a warning.
 */
export const pullKeylessConfig = Effect.fn("config.pullKeylessConfig")(function* (
  target: KeylessTarget,
  keys?: ReadonlyArray<string>,
) {
  const plan = planKeylessPull(keys);
  if (plan.unknown.length > 0) {
    // Worded for what Clerk says of the application, as a payload refusal is.
    const access = yield* keyAccess(target);
    return yield* new UsageError({
      message: keylessCopy.unsupportedConfigKeys(plan.unknown, KEYLESS_GROUP_NAMES, access),
    });
  }
  if (plan.unreadableWarning) yield* (yield* Log).warn(plan.unreadableWarning);

  const bapi = yield* Bapi;
  const config: Record<string, unknown> = {};
  for (const { name, path } of plan.reads) {
    config[name] = yield* bapi
      .get(path, target.secretKey)
      .pipe(withBapiContext(`Failed to fetch ${name}`));
  }
  return config;
});

/**
 * Current state of the groups `scope` touches, for diffing before a write.
 * Write-only groups have nothing to read and are left out.
 */
export const readKeylessGroups = Effect.fn("config.readKeylessGroups")(function* (
  target: KeylessTarget,
  scope: Record<string, unknown>,
) {
  const readable = readableGroupsOf(scope);
  if (readable.length === 0) return {};
  return yield* pullKeylessConfig(target, readable);
});

/**
 * Walks every leaf the caller sent and records whether the observed value
 * (the API's own read-back) matches it. `sent` is always an object — payload
 * groups are validated by `keylessPayloadProblem` before this runs — so only
 * `observed` needs a runtime check; a group BAPI dropped won't have it.
 */
function collectVerifiedLeaves(
  sent: Record<string, unknown>,
  observed: unknown,
  path: string,
  out: { path: string; matched: boolean }[],
): void {
  const observedObj =
    observed !== null && typeof observed === "object" && !Array.isArray(observed)
      ? (observed as Record<string, unknown>)
      : undefined;

  for (const [key, value] of Object.entries(sent)) {
    const fieldPath = path ? `${path}.${key}` : key;
    const observedValue = observedObj?.[key];

    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      collectVerifiedLeaves(value as Record<string, unknown>, observedValue, fieldPath, out);
      continue;
    }

    out.push({ path: fieldPath, matched: JSON.stringify(value) === JSON.stringify(observedValue) });
  }
}

/**
 * Applies each group in the payload to its own BAPI resource and returns what
 * the API reported back, plus which of the sent fields that report actually
 * confirms landed.
 *
 * Verification uses the PATCH response body and nothing else. A follow-up GET
 * looks like better evidence and isn't: BAPI omits writable-but-not-readable
 * fields from its reads (`instance.support_email` is never echoed), and reads
 * are eventually consistent, so a GET issued straight after a write can still
 * be showing the old value. Either would report a perfectly good write as
 * dropped.
 *
 * `PATCH /v1/instance` answers 204 with no body at all, and that group is
 * reported with no state rather than re-read. An earlier version did re-read it
 * "so the caller sees something", which turned out to be the worst of both: the
 * eventually-consistent GET routinely returned the pre-write value, and printing
 * it directly under `Config pushed successfully` read as though the write had
 * been ignored. Nothing is more honest than a stale something here — the fields
 * that group accepts are validated before the request goes out, so a 204 is
 * already good evidence the write landed.
 */
export const patchKeylessConfigEffect = Effect.fn("config.patchKeylessConfig")(function* (
  target: KeylessTarget,
  payload: Record<string, Record<string, unknown>>,
) {
  const bapi = yield* Bapi;
  const results: Record<string, unknown> = {};
  const verifiedFields: string[] = [];
  const droppedFields: string[] = [];
  const unverifiableGroups: KeylessGroup[] = [];
  // Tracked separately from `results`, which only carries groups that returned
  // state to show. A group can be applied and still contribute nothing to the
  // envelope, and a later failure has to name it regardless.
  const appliedGroups: KeylessGroup[] = [];

  // Each group is its own request and the Backend API has no transaction, so a
  // failure part-way through leaves earlier groups applied. Name them in the
  // error rather than letting the user guess how far it got.
  for (const { name, path } of planKeylessPatch(payload)) {
    const context =
      appliedGroups.length > 0
        ? `Failed to update ${name} (already applied: ${appliedGroups.join(", ")})`
        : `Failed to update ${name}`;

    const written = yield* bapi
      .request("PATCH", path, target.secretKey, payload[name])
      .pipe(withBapiContext(context));
    appliedGroups.push(name);

    if (!written) {
      // Nothing came back to check against, and nothing worth inventing: see
      // the note above on why the re-read that used to live here was removed.
      // The group is left out of the envelope entirely rather than shown as
      // null, and the success line names it as unconfirmed.
      unverifiableGroups.push(name);
      continue;
    }

    results[name] = written;

    const leaves: { path: string; matched: boolean }[] = [];
    collectVerifiedLeaves(payload[name] ?? {}, written, "", leaves);
    for (const leaf of leaves) {
      (leaf.matched ? verifiedFields : droppedFields).push(`${name}.${leaf.path}`);
    }
  }

  const result: KeylessPatchResult = {
    applied: results,
    verification: { verifiedFields, droppedFields, unverifiableGroups },
  };
  return result;
});
