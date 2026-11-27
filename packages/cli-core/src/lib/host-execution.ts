/**
 * Effect counterpart to the `with*Access` wrappers in `host-execution.ts`.
 *
 * Each combinator runs an effect that touches a host capability and, when it
 * fails, hands the failure to `observeHostCapabilityFailure` for the agent-mode
 * sandbox hint before letting the same error propagate. Delegating keeps the
 * warn-once state shared with the legacy code path, so a run that mixes both
 * still warns at most once.
 */

import { Context, Effect, Layer } from "effect";
import { canSetUpXcode } from "./xcode-tools.ts";
import {
  type HostCapability as Capability,
  type HostCapabilityDetails,
  type HostStateProbeResult,
  getAgentHostStateProbe,
  observeHostCapabilityFailure,
  withHomeFsAccess,
} from "../startup/host-execution.ts";

type Combinator = <A, E, R>(
  details: HostCapabilityDetails,
  effect: Effect.Effect<A, E, R>,
) => Effect.Effect<A, E, R>;

const observed =
  (capability: Capability): Combinator =>
  (details, effect) =>
    details.bestEffort
      ? effect
      : Effect.tapError(effect, (error) =>
          Effect.sync(() => observeHostCapabilityFailure(capability, error, details)),
        );

/**
 * Host-capability combinators that observe failures for sandbox hints without
 * changing the error that propagates. `bestEffort` calls are not observed.
 */
export class HostCapability extends Context.Service<
  HostCapability,
  {
    readonly network: Combinator;
    readonly homeFs: Combinator;
    readonly keychain: Combinator;
    readonly browserLaunch: Combinator;
    /**
     * Binding a loopback port, such as the OAuth callback server's.
     */
    readonly listen: Combinator;
    /**
     * Whether host-only Clerk state is writable from this process. Probed
     * once per run, and only in agent mode; a human run reads as writable.
     */
    readonly stateProbe: Effect.Effect<HostStateProbeResult>;
    /**
     * Whether this host can drive Xcode for native Apple setup: macOS with
     * Xcode installed, not only the Command Line Tools.
     */
    readonly xcode: Effect.Effect<boolean>;
  }
>()("clerk-cli/lib/HostCapability") {
  static readonly layer: Layer.Layer<HostCapability> = Layer.succeed(
    HostCapability,
    HostCapability.of({
      network: observed("network"),
      // Home-directory access also gets the agent-mode write probe up front.
      // The probe is private to `host-execution.ts`; running its wrapper over
      // a no-op reuses it without copying it.
      homeFs: (details, effect) =>
        Effect.andThen(
          Effect.promise(async () => withHomeFsAccess(details, async () => undefined)),
          observed("home-fs")(details, effect),
        ),
      keychain: observed("keychain"),
      browserLaunch: observed("browser-launch"),
      listen: observed("localhost-bind"),
      stateProbe: Effect.promise(getAgentHostStateProbe),
      xcode: Effect.sync(canSetUpXcode),
    }),
  );
}
