import { Effect } from "effect";
import { Telemetry } from "../../lib/telemetry.ts";
import { exportPlatformKeys } from "./export/registry.ts";
import type { RunTarget } from "./lib/run-store.ts";
import { sourceKeys } from "./sources/registry.ts";

/**
 * Record the Clerk app and instance a migrate command acted on. A `key_`
 * stand-in or an alias never reaches the event: `Telemetry.setTarget` drops
 * anything that is not an `app_`/`ins_` ID.
 */
export const recordMigrateTarget = (target: Pick<RunTarget, "appId" | "instanceId">) =>
  Effect.gen(function* () {
    yield* (yield* Telemetry).setTarget({ appId: target.appId, instanceId: target.instanceId });
  });

/**
 * Record where the users come from. A source someone wrote is `custom`, as is
 * any key this CLI does not ship: its name is theirs, and may say more than a
 * platform does.
 */
export const recordMigrateSource = (key: string | undefined, options: { custom?: boolean } = {}) =>
  Effect.gen(function* () {
    if (!key) return;
    yield* (yield* Telemetry).setMigrateSource(
      !options.custom && isBuiltInSource(key) ? key : "custom",
    );
  });

// The registries, not a list of their own: a new built-in source or export
// platform reports itself without anyone remembering to add it here.
function isBuiltInSource(key: string): boolean {
  return [...sourceKeys(), ...exportPlatformKeys()].includes(key);
}
