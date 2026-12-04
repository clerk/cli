import { Effect } from "effect";
import { EXIT_CODE } from "../../startup/errors.ts";
import { NotLinkedError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import {
  appleProjectNextStep,
  deployComponentLabels,
  dnsRecords,
  keyPullCommand,
  nativeAppleGuidance,
} from "./copy.ts";
import {
  buildDeployStatusReport,
  buildInterruptedDeployStatusReport,
  deployNextStep,
  type DeployNextStep,
  type DeployState,
  type DeployStatusOutcome,
  type DeployStatusReport,
} from "./status-report.ts";
import {
  loadProductionDomain,
  recordDeployObservation,
  recordDeployPoll,
  resolveDeployContext,
  resolveDeployState,
  triggerDeployStatusCheck,
  waitForDeployStatus,
} from "./status.ts";
import type { DeployContext } from "./state.ts";
import { notLinkedMessage } from "../../lib/unlinked-advice.ts";

interface DeployStatusOptions {
  readonly wait?: boolean;
  readonly cwd?: string;
}

const DEPLOY_STATUS_PREFLIGHT_DELAY_MS = 2000;

/**
 * `clerk deploy status` as an Effect program: reads the deploy's live state,
 * waits for DNS verification (always for a person, under `--wait` for an
 * agent), and prints the report. An unfinished deploy is not a failure: the
 * report is returned and {@link deployStatusExitCode} turns it into exit 1.
 */
export const deployStatusProgram = Effect.fn("deploy.status")(function* (
  options: DeployStatusOptions = {},
) {
  const mode = yield* Mode;
  const output = yield* Output;
  const telemetry = yield* Telemetry;
  const cwd = options.cwd ?? process.cwd();

  // What a report can be built from when Ctrl-C cuts the run short: the
  // state read, and the last poll the wait loop established. The loop's own
  // status is local to it and an interrupt discards it, so without capturing
  // each poll the report would list components as pending after they
  // verified.
  const seen: { state: DeployState | null; lastPolled: DeployStatusOutcome | undefined } = {
    state: null,
    lastPolled: undefined,
  };

  const run = Effect.gen(function* () {
    const ctx = yield* resolveDeployContext(cwd);
    if (!ctx.appId || !ctx.developmentInstanceId) {
      return yield* new NotLinkedError({
        message: yield* notLinkedMessage(cwd, "clerk deploy status"),
      });
    }

    const preflightTriggered = yield* runPreflightDeployStatusCheck(ctx);
    const state = yield* resolveDeployState(ctx);
    seen.state = state;
    // Recorded at each observation rather than from the final report: Ctrl-C
    // is reported by the signal handler, which reads the stage as it stands
    // when the interrupt lands.
    yield* recordDeployObservation(state);
    const shouldWait = options.wait === true || !mode.isAgent;

    let outcome: DeployStatusOutcome | null = null;
    if (state.kind === "active" && shouldWait) {
      const { snapshot } = state;
      outcome = yield* waitForDeployStatus(
        snapshot.appId,
        snapshot.productionDomainId ?? snapshot.domain,
        snapshot.domain,
        {
          onStatus: (polled) =>
            Effect.suspend(() => {
              seen.lastPolled = polled;
              return recordDeployPoll(snapshot, polled);
            }),
          onVerified: mode.isAgent
            ? Effect.void
            : output.success(deployComponentLabels("dns", snapshot.domain).done),
        },
        { triggerCheck: !preflightTriggered },
      );
    }

    const report = buildDeployStatusReport(state, outcome);
    yield* emitReport(report);
    // The check ran and answered; the deploy just isn't finished. The exit
    // code stays 1 so `clerk deploy status && ./cutover.sh` still stops, but
    // telemetry records what happened rather than reading the 1 as a failure.
    //
    // Declared after the report is built, so a run that failed before it had
    // an answer declares nothing and stays an error.
    if (!report.complete) yield* telemetry.declareSoftExitOutcome("incomplete");
    return report;
  });

  // Report what was established, then let the interrupt through. The report
  // carries the last observation — the state read, or the latest poll —
  // rather than a hardcoded "not verified", so it says the same thing
  // telemetry recorded. Before the state read answers there is nothing to
  // build one from, so the report says "interrupted" rather than claiming a
  // state. The exit code stays 130 either way, so `clerk deploy status &&
  // ./cutover.sh` still stops.
  return yield* run.pipe(
    Effect.onInterrupt(() =>
      emitReport(
        seen.state
          ? buildDeployStatusReport(seen.state, seen.lastPolled ?? null)
          : buildInterruptedDeployStatusReport(),
      ),
    ),
  );
});

/**
 * The exit code a report sets: 0 once the deploy is complete, else 1.
 */
export function deployStatusExitCode(report: DeployStatusReport): number {
  return report.complete ? EXIT_CODE.SUCCESS : EXIT_CODE.GENERAL;
}

/**
 * Commander action for `clerk deploy status`.
 */
export async function deployStatus(options: DeployStatusOptions = {}): Promise<void> {
  const report = await runCliEffect(deployStatusProgram(options), MainLayer);
  process.exitCode = deployStatusExitCode(report);
}

/**
 * Trigger a DNS check before the state read and give Clerk a moment to
 * process it. Returns whether one was triggered, so the wait loop doesn't
 * trigger another.
 */
const runPreflightDeployStatusCheck = Effect.fn("deploy.status.preflight")(function* (
  ctx: DeployContext,
) {
  if (!ctx.productionInstanceId) return false;

  const domain = yield* loadProductionDomain(ctx.appId);
  if (!domain) return false;

  yield* triggerDeployStatusCheck(ctx.appId, domain.id ?? domain.name);
  yield* (yield* Output).withSpinner(
    "Waiting for Clerk DNS check to process...",
    Effect.sleep(DEPLOY_STATUS_PREFLIGHT_DELAY_MS),
  );
  return true;
});

const emitReport = Effect.fn("deploy.status.emitReport")(function* (report: DeployStatusReport) {
  if ((yield* Mode).isAgent) {
    return yield* (yield* Log).data(JSON.stringify(report, null, 2));
  }
  yield* renderHuman(report);
});

const renderHuman = Effect.fn("deploy.status.renderHuman")(function* (report: DeployStatusReport) {
  const log = yield* Log;
  yield* log.blank;
  yield* log.info(report.domain ? `Deploy status for \`${report.domain}\`` : "Deploy status");

  // Nothing was read, so the empty OAuth and domain rows below would read as
  // "checked, found nothing" rather than "never checked". Only the next action
  // is true here.
  if (report.state === "interrupted") {
    yield* log.blank;
    yield* log.info(humanNextAction(deployNextStep(report)));
    yield* log.blank;
    return;
  }

  if (report.domainStatus) {
    yield* log.info(
      `  Domain   DNS: ${report.domainStatus.dns}  SSL: ${report.domainStatus.ssl}  Email DNS: ${report.domainStatus.mail}`,
    );
  }

  // No domain status means no production instance was read, so OAuth was
  // never checked either; "pending: none" would claim it was.
  if (report.domainStatus) {
    const oauthStatus = report.oauth.complete
      ? "complete"
      : `pending: ${report.oauth.pending.join(", ") || "none"}`;
    yield* log.info(`  OAuth    ${oauthStatus}`);
  }

  if (report.oauth.unsupported.length > 0) {
    yield* log.warn(
      `  ${report.oauth.unsupported.length} OAuth provider(s) enabled in dev are not supported by automated deploy: ${report.oauth.unsupported.join(", ")}. Configure them from the Clerk Dashboard.`,
    );
  }

  // The agent gets these as `pendingDnsRecords` in the JSON; a person has no
  // JSON, so print the records themselves before the sentence that refers to
  // them.
  if (report.pendingDnsRecords.length > 0) {
    yield* log.blank;
    const targets = report.pendingDnsRecords.map((record) => ({
      host: record.host,
      value: record.value,
      required: record.required,
    }));
    for (const line of dnsRecords(targets, { afterCheck: true })) yield* log.info(line);
  }

  yield* log.blank;
  yield* log.info(humanNextAction(deployNextStep(report)));
  yield* log.blank;
});

/**
 * The line a person sees under `clerk deploy status`. Rendered from the same
 * {@link DeployNextStep} as the agent's `nextAction`, not from that sentence:
 * the reader is the user (so never "ask the user"), has no JSON (so never
 * `pendingDnsRecords`), already waits (so never `--wait`), and resumes setup
 * with the wizard. The unsupported-provider warning row above says its piece,
 * so it isn't repeated here. Exported so the wording can be tested per state.
 */
export function humanNextAction(step: DeployNextStep): string {
  const domains = (url: string | null): string =>
    url ? ` Visit the Clerk Dashboard domains page to monitor its status there: ${url}` : "";
  const nativeApple =
    "nativeAppleReadinessIssue" in step && step.nativeAppleReadinessIssue
      ? ` ${nativeAppleGuidance(step.nativeAppleReadinessIssue)}`
      : "";

  switch (step.kind) {
    case "not_started":
      return (
        "No production instance yet. `clerk deploy` configures production interactively and " +
        "needs a terminal. Run `clerk deploy` to set it up. If `clerk deploy` just created it, " +
        "Clerk may not list it yet: run `clerk deploy` again with the same domain instead of " +
        "choosing a new one."
      );
    case "domain_provisioning":
      return (
        "A production instance exists but its domain is still provisioning. " +
        "Run `clerk deploy status` again shortly, and run `clerk deploy` again once it shows the domain." +
        domains(step.domainsUrl)
      );
    case "interrupted":
      return (
        "Interrupted before the deploy status could be read, so nothing is known about this " +
        "deploy. Run `clerk deploy status` again to check it."
      );
    case "complete":
      // `--print`, not a bare `env pull`: that writes the production keys over
      // the development ones in the local env file, which breaks localhost.
      // The id rather than `prod`, as in the agent's sentence.
      return (
        `Clerk's production setup for https://${step.domain} is verified. If you haven't already, ` +
        `run \`${keyPullCommand("clerk", step.productionInstanceId)}\` and add ` +
        `the lines it prints to your host's production environment variables, with the other Clerk ` +
        `variables from your env file (it writes no local file, so localhost keeps its development ` +
        `keys), then redeploy and sign up at https://${step.domain} to confirm.` +
        (step.appleProject ? ` ${appleProjectNextStep()}` : "") +
        (step.instanceUrl
          ? ` Manage users, settings, and billing for this instance: ${step.instanceUrl}`
          : "")
      );
    case "oauth_pending":
      if (step.nativeAppleReadinessIssue) {
        const hostedPending = step.oauthPending.filter((provider) => provider !== "apple");
        const hostedAction =
          hostedPending.length > 0
            ? ` These OAuth providers are also missing production credentials: ${hostedPending.join(", ")}. Run \`clerk deploy\` to configure them.`
            : "";
        return `Domain verified, but setup is incomplete.${nativeApple}` + hostedAction;
      }
      return (
        `Domain verified, but these OAuth providers are missing production credentials: ` +
        `${step.oauthPending.join(", ")}. Run \`clerk deploy\` to finish setup.`
      );
    case "records_available":
      // The records block printed above already says "add these"; the
      // sentence only needs to say what happens next.
      return (
        `${step.records} records not found yet for ${step.domain}. ` +
        `Once they're added, run \`clerk deploy\` again to resume. Propagation usually takes minutes.` +
        domains(step.domainsUrl) +
        nativeApple
      );
    case "records_unavailable":
      return (
        `${step.records} records not found yet for ${step.domain}, but Clerk didn't return the list of records to add. ` +
        `Find them on the Domains page in the Clerk Dashboard, add them, then run \`clerk deploy\` again to resume.` +
        domains(step.domainsUrl) +
        nativeApple
      );
    case "ssl_pending":
      return (
        `SSL certificate still pending for ${step.domain}. Clerk issues it automatically now that ` +
        `DNS is verified; re-run \`clerk deploy status\` in a few minutes.` +
        domains(step.domainsUrl) +
        nativeApple
      );
    case "finalizing":
      return (
        `Production setup for ${step.domain} is still finalizing on Clerk's side. ` +
        `Re-run \`clerk deploy status\` in a few minutes.` +
        domains(step.domainsUrl) +
        nativeApple
      );
  }
}
