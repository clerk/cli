/**
 * The pure half of a config write: what changes, how the diff reads, and what
 * to say once the write lands. Shared by `config patch`/`config put` and the
 * feature toggles in `apply-patch.ts`, which each print the lines themselves.
 */

import { bold, dim, green, red } from "../../startup/color.ts";
import type { KeylessWriteVerification } from "./keyless-groups.ts";
import { redactSecrets } from "./redact.ts";

type Change = { path: string; oldVal?: unknown; newVal?: unknown };

/**
 * Recursively collects leaf-level differences between two values.
 *
 * When `patchMode` is true, only keys present in the new (payload) side
 * are walked, so extra keys on the old side are ignored.
 * When false (PUT), keys from both sides are walked so deletions are visible.
 */
function collectChanges(
  oldObj: unknown,
  newObj: unknown,
  path: string,
  out: Change[],
  patchMode: boolean,
): void {
  if (JSON.stringify(oldObj) === JSON.stringify(newObj)) return;

  const bothObjects =
    oldObj != null &&
    newObj != null &&
    typeof oldObj === "object" &&
    typeof newObj === "object" &&
    !Array.isArray(oldObj) &&
    !Array.isArray(newObj);

  if (bothObjects) {
    const keys = patchMode
      ? Object.keys(newObj as Record<string, unknown>)
      : [
          ...new Set([
            ...Object.keys(oldObj as Record<string, unknown>),
            ...Object.keys(newObj as Record<string, unknown>),
          ]),
        ];
    for (const key of keys) {
      collectChanges(
        (oldObj as Record<string, unknown>)[key],
        (newObj as Record<string, unknown>)[key],
        path ? `${path}.${key}` : key,
        out,
        patchMode,
      );
    }
    return;
  }

  out.push({ path, oldVal: oldObj, newVal: newObj });
}

function topLevelKeys(
  current: Record<string, unknown>,
  payload: Record<string, unknown>,
  patchMode: boolean,
): string[] {
  return patchMode
    ? Object.keys(payload)
    : [...new Set([...Object.keys(current), ...Object.keys(payload)])];
}

/**
 * Returns true if the payload would change any config values.
 * Uses the same recursive walker as {@link diffLines} so partial nested
 * payloads (e.g. patching only session.lifetime) are compared correctly.
 */
export function hasConfigChanges(
  current: Record<string, unknown>,
  payload: Record<string, unknown>,
  patchMode: boolean,
): boolean {
  for (const key of topLevelKeys(current, payload, patchMode)) {
    const changes: Change[] = [];
    collectChanges(current[key], payload[key], "", changes, patchMode);
    if (changes.length > 0) return true;
  }
  return false;
}

/**
 * The lines of a diff showing only leaf values that actually changed,
 * grouped by top-level config key, for printing raw to stderr.
 *
 * When `patchMode` is true, only keys present in the payload are walked.
 * When false (PUT), all keys from both current and payload are walked
 * so removed keys are visible too.
 */
export function diffLines(
  current: Record<string, unknown>,
  payload: Record<string, unknown>,
  patchMode: boolean,
  useColor: boolean,
): string[] {
  const lines: string[] = [];

  for (const key of topLevelKeys(current, payload, patchMode)) {
    const changes: Change[] = [];
    collectChanges(current[key], payload[key], "", changes, patchMode);
    if (changes.length === 0) continue;

    lines.push(`  ${key}:`);
    for (const { path, oldVal, newVal } of changes) {
      if (path) {
        lines.push(`    ${path}:`);
      }
      const indent = path ? "      " : "    ";
      const leaf = path.split(".").pop() || key;
      if (oldVal !== undefined) {
        const line = `${indent}- ${JSON.stringify(redactSecrets(oldVal, leaf))}`;
        lines.push(useColor ? dim(red(line)) : line);
      }
      if (newVal !== undefined) {
        const line = `${indent}+ ${JSON.stringify(redactSecrets(newVal, leaf))}`;
        lines.push(useColor ? bold(green(line)) : line);
      }
    }
  }

  return lines;
}

/**
 * What to say after a write, instead of an unconditional success line.
 * Account-mode writes have no `verification` — the Platform API's response
 * body is the config document, trusted outright. A keyless write only gets a
 * 200/204 for "the request was accepted": Clerk's Backend API silently drops
 * fields it doesn't recognize inside a group rather than rejecting them, so
 * dropped fields are named in a warning instead of folded into a
 * "successfully" that isn't true for them.
 */
export function writeOutcome(
  verification: KeylessWriteVerification | undefined,
  successMessage: string,
): { warning?: string; success: string } {
  if (!verification) return { success: successMessage };

  const { droppedFields, unverifiableGroups } = verification;

  let warning: string | undefined;
  if (droppedFields.length > 0) {
    const [one, them] =
      droppedFields.length === 1 ? ["This field", "it"] : ["These fields", "them"];
    warning =
      `${one} didn't come back in Clerk's Backend API response: ${droppedFields.join(", ")}. ` +
      `The API ignores field names it doesn't recognise rather than rejecting them, so check ${them} for a typo against the diff above.`;
  }

  // Always close with a success line: the write was accepted, and a run that
  // ends on a warning alone reads as a failure that never happened.
  const success =
    unverifiableGroups.length > 0
      ? `${successMessage} — ${unverifiableGroups.join(", ")} answered with no body, so ${unverifiableGroups.length === 1 ? "that group" : "those groups"} couldn't be confirmed`
      : successMessage;

  return warning === undefined ? { success } : { warning, success };
}
