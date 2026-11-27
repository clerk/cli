/**
 * Reading and writing instance configuration, whichever way the instance is
 * addressed.
 *
 * This is the only place that knows an account target and a keyless target
 * reach different APIs. Callers take an `InstanceTarget`, ask for a read or a
 * write, and never branch on `kind` themselves.
 */

import { Effect } from "effect";
import { withApiContext } from "../../lib/errors.ts";
import type { InstanceTarget } from "../../lib/keyless-target.ts";
import { Plapi } from "../../lib/plapi.ts";
import type { ConfigMethod, WriteResult } from "./io-types.ts";
import {
  assertKeylessPayloadEffect,
  patchKeylessConfigEffect,
  readKeylessGroups,
} from "./keyless.ts";

/**
 * Rejects a payload the target can't accept, before any diff is printed or any
 * prompt is shown. Only the keyless path constrains the payload — the account
 * API validates the document server-side.
 */
export const assertPayloadWritable = Effect.fn("config.assertPayloadWritable")(function* (
  target: InstanceTarget,
  payload: Record<string, unknown>,
) {
  if (target.kind === "keyless") yield* assertKeylessPayloadEffect(target.keyless, payload);
});

/**
 * Current configuration, limited to what the write will touch. The account
 * API returns one document regardless of `scope`; the keyless API reads only
 * the groups `scope` names.
 */
export const readInstanceConfig = Effect.fn("config.readInstanceConfig")(function* (
  target: InstanceTarget,
  scope: Record<string, unknown>,
) {
  if (target.kind === "keyless") return yield* readKeylessGroups(target.keyless, scope);

  const plapi = yield* Plapi;
  return yield* plapi
    .fetchInstanceConfig(target.ctx.appId, target.ctx.instanceId)
    .pipe(withApiContext("Failed to fetch current config"));
});

export const writeInstanceConfig = Effect.fn("config.writeInstanceConfig")(function* (
  target: InstanceTarget,
  payload: Record<string, unknown>,
  options: {
    readonly method: ConfigMethod;
    readonly destructive?: boolean;
    readonly dryRun?: boolean;
    readonly failureContext: string;
  },
) {
  if (target.kind === "keyless") {
    // PUT is rejected before reaching here: there is no full document to
    // replace when the instance is addressed by its own key. The payload was
    // validated by `assertPayloadWritable` before the diff was shown.
    const { applied, verification } = yield* patchKeylessConfigEffect(
      target.keyless,
      payload as Record<string, Record<string, unknown>>,
    );
    const result: WriteResult = { body: applied, verification };
    return result;
  }

  const plapi = yield* Plapi;
  const write = options.method === "PUT" ? plapi.putInstanceConfig : plapi.patchInstanceConfig;
  const body = yield* write(target.ctx.appId, target.ctx.instanceId, payload, {
    destructive: options.destructive,
    dryRun: options.dryRun,
  }).pipe(withApiContext(options.dryRun ? "Dry-run failed" : options.failureContext));
  const result: WriteResult = { body };
  return result;
});
