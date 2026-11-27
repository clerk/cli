import { cyan } from "../startup/color.ts";
import { isHuman } from "../startup/mode.ts";
import { log } from "../startup/log.ts";

export const NEXT_STEPS = {
  LOGIN: [
    "Run `clerk init` to set up Clerk in your project",
    "Run `clerk link` to connect an existing Clerk application",
  ],
  LOGIN_LINKED: ["Run `clerk link` to connect a different Clerk application"],
  LINK: [
    "Run `clerk env pull` to fetch your environment variables",
    "Run `clerk doctor` to verify your setup",
  ],
  CREATE: [
    "Run `clerk link` to connect this app to your project",
    "Run `clerk env pull` to fetch your environment variables",
  ],
  AUTOCLAIMED: ["Run `clerk doctor` to verify your setup"],
  AUTOCLAIMED_NO_ENV: [
    "Run `clerk env pull` to refresh your environment variables",
    "Run `clerk doctor` to verify your setup",
  ],
  AUTOCLAIM_MANUAL_LINK: [
    "Run `clerk link` to connect your Clerk application",
    "Run `clerk env pull` to fetch your environment variables",
  ],
  /** No `clerk env pull`: the folder isn't linked until `clerk link --app` picks the application. */
  AUTOCLAIM_KEYS_MISMATCH: [
    "Run `clerk link --app <app_id>` with the application this folder should use",
  ],
  AUTOCLAIM_RETRY: [
    "Run `clerk auth login` again to retry auto-claim",
    "Run `clerk link --app <app_id>` to link a different application",
  ],
  /** After a 4xx claim failure, which a retry would only repeat. */
  AUTOCLAIM_REJECTED: ["Run `clerk link --app <app_id>` to link a different application"],
  /** After a 401 claim failure: the saved sign-in was rejected, so `--app` would fail too. */
  AUTOCLAIM_SIGN_IN: [
    "Run `clerk auth login` to sign in again",
    "Run `clerk link` to claim the application",
  ],
  /** After a 401 while `CLERK_PLATFORM_API_KEY` is set: the key, not the sign-in, was rejected. */
  AUTOCLAIM_API_KEY: [
    "Fix or unset `CLERK_PLATFORM_API_KEY`, then run `clerk link` to claim the application",
  ],
  AUTOCLAIM_SWITCH_WORKSPACE: [
    "Select a different workspace in the Clerk Dashboard",
    "Run `clerk auth login` again to proceed",
  ],
  ENABLE_ORGS: [
    "Run `clerk config schema --keys organization_settings` to see all available settings",
    "Run `clerk config pull --keys organization_settings` to see current values",
  ],
  ENABLE_BILLING: [
    "Run `clerk config schema --keys billing` to see all available settings",
    "Run `clerk config pull --keys billing` to see current values",
  ],
  SWITCH_ENV: [
    "Run `clerk env pull` to fetch environment variables for this environment",
    "Run `clerk doctor` to verify your setup",
  ],
  SWITCH_ENV_NO_TOKEN: [
    "Run `clerk auth login` to authenticate for this environment",
    "Run `clerk env pull` to fetch environment variables",
  ],
  UNLINK: [
    "Run `clerk link` to connect this directory to a different application",
    "Run `clerk apps list` to browse your applications",
  ],
  CONFIG_PUSH: [
    "Run `clerk config pull` to confirm the live configuration",
    "Run `clerk doctor` to verify your setup",
  ],
  CONFIG_DRY_RUN_PATCH: ["Run `clerk config patch` without `--dry-run` to apply these changes"],
  CONFIG_DRY_RUN_PUT: ["Run `clerk config put` without `--dry-run` to apply these changes"],
  SECURITY_AUDIT: [
    "Run `clerk security audit --instance prod` to audit production",
    "Run `clerk security checks` to read what each recommendation means",
  ],
  SECURITY_FIX_REMAINING: ["Run `clerk security audit` to see what is still open"],
  LOGOUT: ["Run `clerk auth login` to sign in again"],
  WHOAMI: ["Run `clerk link` to connect this directory to an application"],
  // `clerk link` claims only an app a signed-out `clerk init` created; an SDK-created app needs
  // its Dashboard claim page, which `clerk open` finds whichever file minted the app.
  WHOAMI_KEYLESS: [
    "Run `clerk open` to open this application's claim link",
    "Run `clerk auth login` to connect your Clerk account",
  ],
  WHOAMI_LINKED: [
    "Run `clerk apps list` to see your other applications",
    "Run `clerk config pull` to inspect the live configuration of this instance",
  ],
  // Ready-made commands, with the flags that reach the same run and instance.
  MIGRATE_DONE: (runsCommand: string, undoCommand: string) => [
    `Run \`${runsCommand}\` to see what happened to each user`,
    `Run \`${undoCommand}\` to delete the users it created`,
  ],
  MIGRATE_PARTIAL: (runsCommand: string, retryCommand: string, undoCommand: string) => [
    `Run \`${runsCommand}\` to see every user that didn't finish, and why`,
    `Run \`${retryCommand}\` to retry them, in the same run`,
    `Run \`${undoCommand}\` to delete the users it created`,
  ],
} as const;

/**
 * Print contextual next-step suggestions after a successful command.
 * Only shown in human/interactive mode — agents get AGENT_PROMPT instead.
 */
export function printNextSteps(steps: readonly string[]): void {
  if (!isHuman()) return;
  renderNextSteps(steps);
}

/**
 * The same suggestions, on the paths a human never takes: agent mode and a
 * non-TTY, where `printNextSteps` and `Output.withGutter`'s outro both print
 * nothing.
 *
 * A no-op for a human, who gets them from the outro — so a caller pairs this
 * with the gutter's `nextSteps` rather than choosing between the two.
 *
 * Opt-in rather than folded into `printNextSteps`, because most steps are a
 * nudge towards a command someone might like to run next. The migrate ones are
 * not: they name the command that shows each user's outcome, and the one that
 * undoes the run. An agent that imported 10,000 users and lost
 * 300 of them needs both, and has no gutter to read them from.
 */
export function printAgentNextSteps(steps: readonly string[]): void {
  if (isHuman()) return;
  renderNextSteps(steps);
}

function renderNextSteps(steps: readonly string[]): void {
  if (steps.length === 0) return;
  for (const step of steps) {
    log.info(`   ${cyan("\u2192")} ${step}`);
  }
  log.blank();
}
