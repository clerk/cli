/**
 * A fake `HostCapability` layer for Effect service tests.
 */

import { Effect, Layer } from "effect";
import type { HostCapabilityDetails, HostStateProbeResult } from "../../startup/host-execution.ts";
import { HostCapability } from "../../lib/host-execution.ts";

type Capability = Exclude<keyof HostCapability["Service"], "stateProbe" | "xcode">;

/**
 * One combinator call: which capability, with which details, and the error
 * it observed (if the wrapped effect failed).
 */
export interface HostCapabilityCall {
  capability: Capability;
  details: HostCapabilityDetails;
  failure: unknown;
}

/**
 * A HostCapability that records each combinator call, passing the wrapped
 * effect's result through unchanged. The host state probe answers `probe`,
 * writable by default, and the host has Xcode only when `xcode` is set.
 */
export function fakeHostCapability(
  probe: HostStateProbeResult = { ok: true, failures: [] },
  xcode = false,
) {
  const calls: HostCapabilityCall[] = [];
  const record =
    (capability: Capability) =>
    <A, E, R>(details: HostCapabilityDetails, effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const call: HostCapabilityCall = { capability, details, failure: undefined };
        calls.push(call);
        return Effect.tapError(effect, (error) =>
          Effect.sync(() => {
            call.failure = error;
          }),
        );
      });
  const layer = Layer.succeed(
    HostCapability,
    HostCapability.of({
      network: record("network"),
      homeFs: record("homeFs"),
      keychain: record("keychain"),
      browserLaunch: record("browserLaunch"),
      listen: record("listen"),
      stateProbe: Effect.succeed(probe),
      xcode: Effect.succeed(xcode),
    }),
  );
  return { calls, layer };
}
