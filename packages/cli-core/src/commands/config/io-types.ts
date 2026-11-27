/**
 * The shapes and dry-run rules shared by the instance configuration reads and
 * writes in `io.ts`, kept free of Effect so they can be imported
 * anywhere.
 */

import type { InstanceTarget } from "../../lib/keyless-target.ts";
import type { KeylessWriteVerification } from "./keyless-groups.ts";

export type ConfigMethod = "PUT" | "PATCH";

export interface WriteResult {
  /** What the API reported back — printed to the user as-is. */
  body: Record<string, unknown>;
  /**
   * Only present for a keyless write. An account write's response body IS the
   * config document, trusted outright; a keyless write only gets a 200/204
   * meaning "request accepted", so what actually landed is checked separately.
   */
  verification?: KeylessWriteVerification;
}

/**
 * Server-side dry run is a Platform API feature. The Backend API has no
 * equivalent, so a keyless preview can only be produced locally.
 */
export function supportsServerDryRun(target: InstanceTarget): boolean {
  return target.kind === "account";
}

export const LOCAL_DRY_RUN_MESSAGE = "[dry-run] Nothing sent — no changes applied";
