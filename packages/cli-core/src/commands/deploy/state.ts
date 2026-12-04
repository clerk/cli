import { Effect } from "effect";
import { ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";
import { DeployPausedError } from "../../lib/errors.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { pausedMessage } from "./copy.ts";
import type { CnameTarget } from "../../lib/plapi.ts";
import { providerLabel, type OAuthProvider } from "./providers.ts";
import type { Profile } from "../../startup/config.ts";

export type DeployOperationState = {
  appId: string;
  developmentInstanceId: string;
  productionInstanceId?: string;
  productionDomainId?: string;
  domain: string;
  frontendApiUrl?: string;
  pending: { type: "dns" } | { type: "oauth"; provider: string };
  oauthProviders: string[];
  completedOAuthProviders: string[];
  cnameTargets?: readonly CnameTarget[];
};

export type DeployContext = {
  /** The directory the command runs in. */
  cwd: string;
  profileKey: string;
  profile: Profile;
  appId: string;
  appLabel: string;
  developmentInstanceId: string;
  productionInstanceId?: string;
};

export function pausedStepDescription(state: DeployOperationState): string {
  if (state.pending.type === "dns") {
    return `DNS verification for ${state.domain}`;
  }
  return `${providerLabel(state.pending.provider as OAuthProvider)} OAuth credential setup`;
}

/**
 * Why the deploy stopped. Three situations, not one with modifiers: a skip, an
 * interrupt and a backend wait need three different follow-ups, and each gets
 * its own error code so telling them apart never means reading `exit_code`
 * (which cannot separate `paused` from `finalizing` — both exit 1).
 *
 * One argument rather than two so the reason and the exit code cannot
 * disagree; the shape they share is in {@link PAUSE_REASONS}.
 */
export type DeployPauseReason = "paused" | "cancelled" | "finalizing";

/**
 * Either way the deploy is unfinished, so every exit code here is nonzero: a
 * production instance exists but DNS or OAuth is incomplete, and `clerk deploy
 * && cutover` must not proceed. `cancelled` (the user stopped it) reports 130
 * to match every other Ctrl-C; the rest are ordinary failures and report 1.
 */
const PAUSE_REASONS = {
  paused: { code: ERROR_CODE.DEPLOY_PAUSED, exitCode: EXIT_CODE.GENERAL, recordsPauseStep: true },
  cancelled: {
    code: ERROR_CODE.DEPLOY_CANCELLED,
    exitCode: EXIT_CODE.SIGINT,
    recordsPauseStep: true,
  },
  // Every DNS component passed and the deploy is waiting on Clerk: nobody
  // stopped at a step, and recording `dns` would count a drop-off nobody made.
  finalizing: {
    code: ERROR_CODE.DEPLOY_FINALIZING,
    exitCode: EXIT_CODE.GENERAL,
    recordsPauseStep: false,
  },
} as const satisfies Record<
  DeployPauseReason,
  {
    code: DeployPausedError["code"];
    exitCode: DeployPausedError["exitCode"];
    /** Whether the person stopped at a step, so `pause_step` is recorded. */
    recordsPauseStep: boolean;
  }
>;

/**
 * End an unfinished `clerk deploy` run, and record which step it stopped on —
 * this is the only point that knows both, since `state.pending` names the step
 * and `reason` says whether the person stopped there at all.
 *
 * The step is recorded only on the way to failing with the pause, so no caller
 * can record it and then carry on, and the in-memory write cannot replace the
 * error it describes.
 */
export const deployPaused = Effect.fn("deploy.paused")(function* (
  state: DeployOperationState,
  reason: DeployPauseReason,
) {
  const { code, exitCode, recordsPauseStep } = PAUSE_REASONS[reason];
  if (recordsPauseStep) yield* (yield* Telemetry).setPauseStep(state.pending.type);
  return yield* new DeployPausedError({
    message: pausedMessage(pausedStepDescription(state)),
    code,
    exitCode,
  });
});
