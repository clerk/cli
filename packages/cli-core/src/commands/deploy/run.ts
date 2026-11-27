import { Effect, FileSystem } from "effect";
import { CliConfig } from "../../lib/config.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import {
  DeployPausedError,
  DeployRequestError,
  NotLinkedError,
  PlapiRequestError,
  ProjectFileError,
  UsageError,
  withApiContext,
} from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { Plapi } from "../../lib/plapi.ts";
import type { CnameTarget } from "../../lib/plapi.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import {
  INTRO_PREAMBLE,
  OAUTH_SECTION_INTRO,
  type DeployComponentStatus,
  type DeployPlanStep,
  bindZoneFile,
  deployComponentLabels,
  deployComponentStatus,
  deployStatusPendingFooter,
  dnsDashboardHandoff,
  dnsHandoffNothingToAdd,
  dnsIntro,
  dnsRecords,
  domainAssociationSummary,
  domainDnsTargets,
  domainsDashboardUrl,
  instanceDashboardUrl,
  nativeAppleGuidance,
  nativeApplicationsDashboardUrl,
  nextStepsBody,
  pausedOperationNotice,
  pendingCnameTargets,
  printPlan,
  productionSummary,
} from "./copy.ts";
import {
  assertValidDomain,
  chooseDnsVerificationAction,
  chooseDnsVerificationRetryAction,
  chooseOAuthCredentialAction,
  collectCustomDomain,
  collectOAuthCredentials,
  confirmAppleWebCredentials,
  confirmCreateProductionInstance,
  confirmExportBindZone,
  confirmProceed,
} from "./prompts.ts";
import {
  providerLabel,
  providerSetupIntro,
  showOAuthWalkthrough,
  type NativeAppleConfiguration,
  type OAuthProvider,
  type OAuthProviderDescriptor,
} from "./providers.ts";
import { resolveActiveReportState, type OAuthSetupFacts } from "./report-state.ts";
import { deployPaused, type DeployContext, type DeployOperationState } from "./state.ts";
import { notLinkedMessage } from "../../lib/unlinked-advice.ts";
import { buildDeployStatusReport, type LiveDeploySnapshot } from "./status-report.ts";
import {
  domainStatusNotFoundError,
  inAppleProject,
  loadDevelopmentOAuthProviders,
  mapDeployError,
  recordDeployObservation,
  recordDeployPoll,
  recordDeployStage,
  recordOAuthObservation,
  resolveDeployContext,
  resolveDeployState,
  resolveLiveApplicationContext,
  resolveLiveDeploySnapshot,
  resolveNativeAppleConfiguration,
  waitForDeployStatus,
  type DomainCheckOptions,
} from "./status.ts";

export interface DeployOptions {
  readonly cwd?: string;
  /** Skips the domain prompt. In agent mode, it is what allows creating the instance. */
  readonly domain?: string;
  readonly yes?: boolean;
  /** Set by the wizard when `domain` came from its prompt, so messages don't call it --domain. */
  readonly domainEntered?: boolean;
  /** Set by the wizard when its create found an instance another run made. */
  readonly resumingAfterCreate?: boolean;
}

type DnsVerificationResult = "verified" | "pending";

/**
 * `clerk deploy` as an Effect program: for a person, the wizard that creates
 * the production instance and walks DNS and OAuth setup, resuming from the
 * live API state on every run; for an agent, a JSON handoff that never
 * prompts and creates the instance only under `--domain`.
 *
 * An unfinished deploy fails with `DeployPausedError`, so `clerk deploy &&
 * cutover` stops; the frame closes on the word that says how the run ended.
 */
export const deployProgram = Effect.fn("deploy.run")(function* (options: DeployOptions = {}) {
  const cwd = options.cwd ?? process.cwd();
  // Before anything is read, so `--domain ""` fails instead of falling back to
  // the prompt or the read-only report.
  const resolved: DeployOptions =
    options.domain === undefined
      ? options
      : { ...options, domain: yield* assertValidDomain(options.domain) };
  if ((yield* Mode).isAgent) return yield* runAgentDeploy(cwd, resolved.domain);

  yield* (yield* Output).withGutter(
    "clerk deploy",
    Effect.gen(function* () {
      const ctx = yield* resolveDeployContext(cwd);
      return yield* runDeploy(ctx, cwd, resolved);
    }),
    {
      outro: (closing) => closing,
      // A half-finished deploy is exactly when the resume hint matters, so a
      // Ctrl-C or a cancelled prompt outside a step closes with it.
      paused: pausedOperationNotice(),
      failed: (error) => (error instanceof DeployPausedError ? "Paused" : undefined),
    },
  );
});

/**
 * Commander action for `clerk deploy`.
 */
export async function deploy(options: DeployOptions = {}): Promise<void> {
  await runCliEffect(deployProgram(options), MainLayer);
}

/**
 * Agent mode never prompts. With `--domain` it creates the production
 * instance, or resumes the one already there; without it nothing is written.
 * Either way it prints the `clerk deploy status` report and exits 0 once its
 * own work succeeded: `clerk deploy status` is the pass/fail gate.
 */
const runAgentDeploy = Effect.fn("deploy.agentHandoff")(function* (
  cwd: string,
  domain: string | undefined,
) {
  const ctx = yield* resolveDeployContext(cwd);
  if (!ctx.appId || !ctx.developmentInstanceId) {
    return yield* new NotLinkedError({ message: yield* notLinkedMessage(cwd, "clerk deploy") });
  }

  if (!domain) {
    const state = yield* resolveDeployState(ctx);
    yield* recordDeployObservation(state);
    yield* (yield* Log).data(JSON.stringify(buildDeployStatusReport(state, null), null, 2));
    return;
  }

  // From here a production instance exists, created by this run or found by
  // it, so a read that fails or comes back empty must not look like nothing
  // happened: the caller would create again, or give up on a live instance.
  const created = yield* ensureProductionInstance(ctx, domain);
  const state = yield* resolveDeployState(ctx).pipe(
    withApiContext(
      "The production instance exists, but its status could not be read; run `clerk deploy status` to retry",
    ),
    Effect.mapError((error) => instanceReadError(error, created)),
  );
  if (state.kind === "not_started") return yield* unreturnedInstanceError();
  // Before the profile write, as in the wizard: a failed disk write must not
  // lose what this read observed.
  yield* recordDeployObservation(state);
  // A create that lost a race, and whose refresh still lagged, finds the
  // instance only on this read.
  yield* rememberProductionInstance(
    ctx,
    state.kind === "active" ? state.snapshot.productionInstanceId : state.productionInstanceId,
  );
  // An application has one production instance, so this run's own create is
  // on the requested domain however Clerk spells it back. Only a run that
  // found the instance has a domain to check.
  if (!created) {
    if (state.kind !== "active") return yield* uncheckedDomainError(domain);
    yield* assertRequestedDomain(domain, state.snapshot.domain);
  }
  yield* (yield* Log).data(JSON.stringify(buildDeployStatusReport(state, null), null, 2));
});

/** Clerk said a production instance exists but returned none: nothing to resume or report. */
function unreturnedInstanceError(): DeployRequestError {
  return new DeployRequestError({
    message:
      "The production instance exists, but Clerk did not return it yet. Run `clerk deploy status` to check it.",
    code: ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED,
  });
}

/**
 * Only this run knows whether it created the instance, so it restates the
 * domain-status error for a caller about to decide whether to create again.
 */
function instanceReadError<E>(error: E, created: boolean): E | DeployRequestError {
  if (
    !(error instanceof DeployRequestError) ||
    error.code !== ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED
  ) {
    return error;
  }
  return domainStatusNotFoundError(
    `The production instance ${created ? "was created" : "exists"}, but its status couldn't be read yet. ` +
      "Run `clerk deploy status` to check it.",
    { justCreated: created },
  );
}

/**
 * Create the production instance unless the application already has one, and
 * save its id to the profile so `--instance prod` resolves for the commands the
 * report points to next. True when this run created it; false when it found
 * one, including one another run created first.
 */
const ensureProductionInstance = Effect.fn("deploy.ensureProductionInstance")(function* (
  ctx: DeployContext,
  domain: string,
) {
  let created = false;
  if (!ctx.productionInstanceId) {
    yield* recordDeployStage("not_started");
    const production = yield* createProductionInstance(ctx, domain);
    if (production === "exists") {
      // Same as the wizard: `not_started` is now false and nothing has been
      // read yet, so the run sends no stage unless the read that follows does.
      yield* (yield* Telemetry).setStage(null);
      const refreshed = yield* resolveLiveApplicationContext(ctx.profile);
      ctx.productionInstanceId = refreshed.productionInstanceId;
    } else {
      yield* recordDeployStage(production.active_domain ? "domain_pending" : "domain_provisioning");
      ctx.productionInstanceId = production.id;
      created = true;
    }
  }
  yield* rememberProductionInstance(ctx, ctx.productionInstanceId);
  return created;
});

/**
 * Save the production instance id to the profile when it isn't there yet, so
 * `--instance prod` resolves for the commands the report points to next.
 */
const rememberProductionInstance = Effect.fn("deploy.rememberProductionInstance")(function* (
  ctx: DeployContext,
  productionInstanceId: string | undefined,
) {
  if (productionInstanceId && ctx.profile.instances.production !== productionInstanceId) {
    yield* persistProductionInstance(ctx, productionInstanceId);
  }
});

/**
 * `--domain` only applies when the instance is created. Reporting an existing
 * deploy on another domain as if the request had been honored would send the
 * caller off to add DNS records for a domain they did not ask for.
 */
const assertRequestedDomain = Effect.fn("deploy.assertRequestedDomain")(function* (
  requested: string,
  existing: string,
  entered = false,
) {
  if (comparableDomain(existing) === comparableDomain(requested)) return;
  // A rerun resumes the existing instance; only the flag has to be dropped.
  const rerun = entered ? "Run `clerk deploy` again" : "Run `clerk deploy` without --domain";
  return yield* new DeployRequestError({
    message:
      `This application already has a production instance on ${existing}, so ` +
      `${requestedDomainPhrase(requested, entered)} was not applied. ` +
      `${rerun} to continue with ${existing}, or change the domain in the Clerk Dashboard.`,
    code: ERROR_CODE.PRODUCTION_INSTANCE_EXISTS,
  });
});

/** How a message names the requested domain: as the flag, or as what the person typed. */
function requestedDomainPhrase(requested: string, entered: boolean): string {
  return entered ? `the domain you entered, ${requested},` : `--domain ${requested}`;
}

/** A domain as DNS compares it: case-insensitive, with or without the root's trailing dot. */
function comparableDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * While Clerk lists no production domain, {@link assertRequestedDomain} has
 * nothing to compare against. A run that created the instance knows it is on
 * the requested domain; any other run can't tell, and once Clerk returns the
 * domain the report would send the caller to add records for it.
 */
function uncheckedDomainError(requested: string, entered = false): DeployRequestError {
  // Only called when this run created nothing; its own profile write (the
  // instance id) is local, hence "in Clerk".
  return new DeployRequestError({
    message:
      `This application already has a production instance, but Clerk hasn't returned its domain yet, ` +
      `so ${requestedDomainPhrase(requested, entered)} could not be checked against it. ` +
      "This run did not change the instance's domain. Nothing was changed in Clerk. " +
      "Run `clerk deploy status` to see its domain once Clerk returns it.",
    code: ERROR_CODE.DEPLOY_DOMAIN_UNCHECKED,
  });
}

/**
 * The wizard, returning the word the frame closes with.
 */
const runDeploy = Effect.fn("deploy.wizard")(function* (
  ctx: DeployContext,
  cwd: string,
  options: DeployOptions,
) {
  if (!ctx.appId || !ctx.developmentInstanceId) {
    return yield* new NotLinkedError({ message: yield* notLinkedMessage(cwd, "clerk deploy") });
  }

  if (ctx.productionInstanceId) {
    return yield* reconcileExistingDeploy(ctx, ctx.productionInstanceId, cwd, options);
  }
  return yield* startNewDeploy(ctx, cwd, options);
});

const startNewDeploy = Effect.fn("deploy.startNewDeploy")(function* (
  ctx: DeployContext,
  cwd: string,
  options: DeployOptions,
) {
  const output = yield* Output;

  // What `clerk deploy status` reports on exactly this condition. Set before
  // anything is read, so a run that ends at the plan, the domain prompt or the
  // create confirmation says where the deploy stood rather than nothing.
  yield* recordDeployStage("not_started");

  const { descriptors: oauthProviders, unsupported } = yield* loadDevelopmentOAuthProviders(ctx);

  yield* output.blank;
  yield* output.info(INTRO_PREAMBLE);
  yield* output.blank;
  for (const line of printPlan(ctx.appLabel, buildNewDeployPlan(oauthProviders))) {
    yield* output.info(line);
  }
  yield* output.blank;

  yield* warnUnsupportedOAuthProviders(unsupported.length);
  if (!(yield* confirmProceed(options.yes))) {
    yield* output.info("No changes were made.");
    return "Cancelled";
  }

  yield* output.bar;
  const domainEntered = options.domain === undefined;
  const domain = options.domain ?? (yield* collectCustomDomain());
  if (!(yield* confirmProductionInstanceCreation(domain, options.yes))) return "Cancelled";

  const production = yield* createProductionInstance(ctx, domain);
  if (production === "exists") {
    // `not_started` is now false and the resume has not read anything yet, so
    // the run sends no stage unless the resume below observes one.
    yield* (yield* Telemetry).setStage(null);
    const refreshed = yield* output.withSpinner(
      "Refreshing application state...",
      resolveLiveApplicationContext(ctx.profile),
    );
    // Nothing to resume or to check --domain against, so this run can't
    // report success.
    if (!refreshed.productionInstanceId) return yield* unreturnedInstanceError();
    // The domain the person typed counts like --domain: a race lost to an
    // instance on another domain must not carry on into that domain's setup.
    return yield* reconcileExistingDeploy(ctx, refreshed.productionInstanceId, cwd, {
      ...options,
      domain,
      domainEntered,
      resumingAfterCreate: true,
    });
  }

  // From the create response, before anything local happens: the instance
  // exists, and the response says whether it has a domain. `deploy status`
  // reads both from the API, so it agrees from this instant on, and a failure
  // persisting the id below records the deploy's state rather than filing a
  // local disk write under provisioning. Without this, every run that ends
  // before the first DNS poll — which comes after OAuth setup — would report
  // no stage, and that is where the wizard loses people.
  yield* recordDeployStage(production.active_domain ? "domain_pending" : "domain_provisioning");
  // As in agent mode, an empty id names no instance and isn't saved; the
  // guards that need the id then fail as `deploy_instance_unresolved`.
  yield* rememberProductionInstance(ctx, production.id);
  // "Clerk production instance", not just "production instance": the user
  // also has a deployment on their host, and this is the one Clerk manages.
  // URL on its own line: with it, the sentence is wider than the frame.
  yield* output.success("Clerk production instance created. Manage it in the Dashboard:");
  yield* output.info(`  ${instanceDashboardUrl(ctx.appId, production.id)}`);

  // Rerunning at once can't help: until Clerk returns the domain, a rerun
  // with --domain is refused (`deploy_domain_unchecked`) and one without it
  // has nothing to resume.
  if (!production.active_domain) {
    return yield* new DeployRequestError({
      message:
        "The production instance was created, but Clerk did not return its domain yet. " +
        "Run `clerk deploy status` to check it, and run `clerk deploy` again once it shows the domain.",
      code: ERROR_CODE.DEPLOY_DOMAIN_MISSING,
    });
  }

  yield* output.blank;

  const productionDomain = production.active_domain.name;
  const cnameTargets = domainDnsTargets(production.active_domain);
  const operationState: DeployOperationState = {
    appId: ctx.appId,
    developmentInstanceId: ctx.developmentInstanceId,
    productionInstanceId: production.id,
    productionDomainId: production.active_domain.id,
    domain: productionDomain,
    frontendApiUrl: production.active_domain.frontend_api_url,
    pending: { type: "oauth", provider: oauthProviders[0]?.provider ?? "google" },
    oauthProviders: oauthProviders.map((descriptor) => descriptor.provider),
    completedOAuthProviders: [],
    cnameTargets,
  };

  // OAuth setup only runs when there are providers; with none, the DNS check
  // is what comes next.
  yield* runDnsRecordHandoff(
    { ...operationState, pending: { type: "dns" } },
    {
      display: cnameTargets,
      exportTargets: cnameTargets,
      // Nothing has been checked yet on a fresh run.
      status: { dns: false, ssl: false, mail: false },
      oauthNext: oauthProviders.length > 0,
      cwd,
    },
  );

  yield* output.bar;
  const completedOAuthProviders = yield* runOAuthSetup(ctx, operationState, oauthProviders, cwd);

  yield* output.bar;
  const dnsStatus = yield* runDnsVerificationPrompt(
    ctx,
    { ...operationState, pending: { type: "dns" }, completedOAuthProviders },
    { justCreated: true },
  );

  return yield* finishDeploy(
    ctx,
    productionDomain,
    { oauthProviders: operationState.oauthProviders, completedOAuthProviders },
    dnsStatus,
  );
});

const reconcileExistingDeploy = Effect.fn("deploy.reconcileExistingDeploy")(function* (
  ctx: DeployContext,
  productionInstanceId: string,
  cwd: string,
  options: DeployOptions,
) {
  const output = yield* Output;
  // Everything below reads the instance through `ctx`.
  ctx.productionInstanceId = productionInstanceId;
  yield* rememberProductionInstance(ctx, productionInstanceId);

  const snapshot = yield* resolveLiveDeploySnapshot(ctx, { substituteFailedStatus: true });
  if (!snapshot) {
    // The instance exists, but Clerk lists no production domain for it yet.
    yield* recordDeployStage("domain_provisioning");
    // Same as agent mode: nothing to check --domain against, so it is refused
    // rather than reported as if it had been applied.
    if (options.domain) return yield* uncheckedDomainError(options.domain, options.domainEntered);
    yield* output.blank;
    yield* output.info(
      "A production instance exists, but Clerk did not return a production domain yet.",
    );
    yield* output.info("Run `clerk deploy` again after the domain is available from the API.");
    return "No deploy actions available";
  }
  // Records no stage or domain components when the domain read was
  // substituted; a later poll that succeeds will. OAuth is recorded either
  // way, since the configuration read succeeded.
  yield* recordDeployObservation({ kind: "active", snapshot });
  if (options.domain) {
    yield* assertRequestedDomain(options.domain, snapshot.domain, options.domainEntered);
  }
  // Only once the domain check passed, so it never comes right before a refusal.
  if (options.resumingAfterCreate) {
    yield* output.blank;
    yield* output.info(
      "A production instance already exists for this application. Resuming the existing deploy.",
    );
  }

  yield* output.blank;
  for (const line of printPlan(ctx.appLabel, buildLiveDeployPlan(snapshot))) {
    yield* output.info(line);
  }
  yield* output.blank;

  yield* warnUnsupportedOAuthProviders(snapshot.unsupportedOAuthProviderCount);

  if (!snapshot.pending) {
    yield* output.info("No deploy actions remain.");
    return yield* finishDeploy(ctx, snapshot.domain, snapshot, "verified");
  }

  let dnsStatus: DnsVerificationResult = snapshot.domainComplete ? "verified" : "pending";

  if (
    snapshot.pending.type === "oauth" ||
    snapshot.oauthProviders.length > snapshot.completedOAuthProviders.length
  ) {
    yield* output.bar;
    snapshot.completedOAuthProviders = yield* runOAuthSetup(
      ctx,
      {
        ...snapshot,
        pending: {
          type: "oauth",
          provider:
            snapshot.oauthProviders.find(
              (provider) => !snapshot.completedOAuthProviders.includes(provider),
            ) ??
            snapshot.oauthProviders[0] ??
            "google",
        },
      },
      snapshot.oauthProviderDescriptors,
      cwd,
      snapshot.nativeApple ?? null,
    );
  }

  if (!snapshot.domainComplete) {
    dnsStatus = yield* runExistingDomainDnsVerification(
      ctx,
      { ...snapshot, pending: { type: "dns" } },
      snapshot.componentStatus,
      cwd,
    );
  }

  return yield* finishDeploy(ctx, snapshot.domain, snapshot, dnsStatus);
});

const warnUnsupportedOAuthProviders = Effect.fn("deploy.warnUnsupportedOAuthProviders")(function* (
  count: number,
) {
  if (count === 0) return;

  const log = yield* Log;
  const plural = count === 1 ? "" : "s";
  const verb = count === 1 ? "is" : "are";
  yield* log.warn(
    `${count} OAuth provider${plural} ${verb} enabled in development but not yet supported by automated \`clerk deploy\` setup.`,
  );
  yield* log.warn(
    "These providers may not have working production credentials. Configure them from the Clerk Dashboard before going live, or disable them in development first.",
  );
  yield* log.blank;
});

function buildNewDeployPlan(oauthProviders: readonly OAuthProviderDescriptor[]): DeployPlanStep[] {
  return [
    { label: "Create production instance", status: "pending" },
    { label: "Choose a production domain you own", status: "pending" },
    ...oauthProviders.map((descriptor) => ({
      label: `Configure ${descriptor.label} OAuth credentials`,
      status: "pending" as const,
    })),
    { label: "Verify DNS records", status: "pending" },
  ];
}

function buildLiveDeployPlan(snapshot: LiveDeploySnapshot): DeployPlanStep[] {
  return [
    { label: "Create production instance", status: "done" },
    { label: `Use production domain ${snapshot.domain}`, status: "done" },
    ...snapshot.oauthProviderDescriptors.map((descriptor): DeployPlanStep => {
      const status: DeployPlanStep["status"] = snapshot.completedOAuthProviders.includes(
        descriptor.provider,
      )
        ? "done"
        : "pending";
      return {
        label: `Configure ${descriptor.label} OAuth credentials`,
        status,
      };
    }),
    { label: "Verify DNS records", status: snapshot.domainComplete ? "done" : "pending" },
  ];
}

/**
 * Create the production instance, or `"exists"` when another run already
 * created it (409 `production_instance_exists`), so the wizard resumes it.
 */
const createProductionInstance = Effect.fn("deploy.createProductionInstance")(function* (
  ctx: DeployContext,
  domain: string,
) {
  const plapi = yield* Plapi;
  return yield* (yield* Output).withSpinner(
    "Creating production instance...",
    plapi
      .createProductionInstance(ctx.appId, {
        domain,
        environment_type: "production",
        clone_instance_id: ctx.developmentInstanceId,
      })
      .pipe(
        Effect.catchIf(
          (error) =>
            error instanceof PlapiRequestError &&
            error.status === 409 &&
            error.code === "production_instance_exists",
          () => Effect.succeed("exists" as const),
        ),
        mapDeployError,
      ),
  );
});

const confirmProductionInstanceCreation = Effect.fn("deploy.confirmProductionInstanceCreation")(
  function* (domain: string, yes = false) {
    const output = yield* Output;
    // Separate this screen from the domain the user just typed; without it the
    // echoed answer runs straight into the lead sentence.
    yield* output.blank;
    for (const line of domainAssociationSummary(domain)) yield* output.info(line);
    yield* output.blank;
    const confirmed = yield* confirmCreateProductionInstance(yes);
    yield* output.blank;
    if (confirmed) return true;

    yield* output.info("No production instance was created.");
    return false;
  },
);

/**
 * `display` is what the screen lists as records to add; `exportTargets` is
 * what the BIND zone file gets. They differ on resume: the screen shows only
 * the records still outstanding, but a zone file with some of the domain's
 * records is not a zone file anyone should import.
 */
const runDnsRecordHandoff = Effect.fn("deploy.runDnsRecordHandoff")(function* (
  state: DeployOperationState,
  options: {
    /** Records printed on screen: only the ones still to add. */
    readonly display: readonly CnameTarget[];
    /** Records offered for the zone-file export: every record for the domain. */
    readonly exportTargets: readonly CnameTarget[];
    readonly status: DeployComponentStatus;
    readonly afterCheck?: boolean;
    readonly oauthNext: boolean;
    readonly cwd: string;
  },
) {
  const output = yield* Output;
  const { display, exportTargets, status } = options;
  const handoffInstanceId = state.productionInstanceId;
  const domainsUrl = handoffInstanceId
    ? domainsDashboardUrl(state.appId, handoffInstanceId)
    : undefined;

  // With no records to add, a "Configure DNS" page is the wrong page: say
  // what is actually outstanding instead (certificate, Clerk finalizing, or
  // a record list Clerk didn't return).
  const lines =
    display.length > 0
      ? [
          ...dnsIntro(state.domain),
          "",
          ...dnsRecords(display, { afterCheck: options.afterCheck }),
          "",
          ...dnsDashboardHandoff(state.domain, domainsUrl, { oauthNext: options.oauthNext }),
        ]
      : dnsHandoffNothingToAdd(state.domain, status, domainsUrl, { oauthNext: options.oauthNext });
  for (const line of lines) {
    yield* line === "" ? output.blank : output.info(line);
  }
  yield* output.blank;
  yield* offerBindZoneExport(state.domain, exportTargets, options.cwd).pipe(
    Effect.andThen(output.blank),
    Effect.catchTag("UserAbortError", () => deployPaused(state, "cancelled")),
  );
});

const runExistingDomainDnsVerification = Effect.fn("deploy.runExistingDomainDnsVerification")(
  function* (
    ctx: DeployContext,
    state: DeployOperationState,
    componentStatus: DeployComponentStatus,
    cwd: string,
  ) {
    // On resume some records may already be verified; only the outstanding ones
    // are records to add, and the user may have added those already.
    const allTargets = state.cnameTargets ?? [];
    // OAuth ran before this on the resume path, so the check is next.
    yield* runDnsRecordHandoff(state, {
      display: pendingCnameTargets(allTargets, componentStatus),
      exportTargets: allTargets,
      status: componentStatus,
      afterCheck: true,
      oauthNext: false,
      cwd,
    });
    return yield* runDnsVerificationPrompt(ctx, state);
  },
);

const runDnsVerificationPrompt = Effect.fn("deploy.runDnsVerificationPrompt")(function* (
  ctx: DeployContext,
  state: DeployOperationState,
  options: DomainCheckOptions = {},
) {
  const output = yield* Output;
  const action = yield* chooseDnsVerificationAction.pipe(
    Effect.catchTag("UserAbortError", () => deployPaused(state, "cancelled")),
  );
  if (action === "skip") {
    yield* output.blank;
    yield* output.info("Skipping DNS verification for now.");
    return "pending" as const;
  }
  return yield* runDnsVerification(ctx, state, options);
});

const runDnsVerification = Effect.fn("deploy.runDnsVerification")(function* (
  ctx: DeployContext,
  state: DeployOperationState,
  options: DomainCheckOptions,
) {
  const output = yield* Output;
  const log = yield* Log;
  const domainIdOrName = state.productionDomainId ?? state.domain;

  for (;;) {
    // Per poll, not once the wait returns: a Ctrl-C mid-wait is reported by
    // the signal handler with the stage as it stands at that moment.
    const outcome = yield* waitForDeployStatus(
      ctx.appId,
      domainIdOrName,
      state.domain,
      {
        onStatus: (polled) => recordDeployPoll(state, polled),
        onVerified: output.success(deployComponentLabels("dns", state.domain).done),
      },
      options,
    );

    if (outcome.verified) {
      yield* output.blank;
      yield* output.info(deployComponentStatus(outcome.status));
      return "verified" as const;
    }

    yield* output.blank;
    yield* output.info(deployComponentStatus(outcome.status));
    yield* output.blank;
    const productionInstanceId = state.productionInstanceId ?? ctx.productionInstanceId;
    // Computed before the footer so the footer can tell the user when there is
    // no record list to print, instead of saying "add them" over nothing.
    const pendingTargets = pendingCnameTargets(state.cnameTargets ?? [], outcome.status);
    for (const line of deployStatusPendingFooter(
      state.domain,
      outcome.status,
      productionInstanceId ? domainsDashboardUrl(ctx.appId, productionInstanceId) : undefined,
      pendingTargets.length > 0,
    )) {
      yield* line === "" ? output.blank : log.warn(line);
    }

    // When all DNS components are verified but the server has not yet marked the
    // deployment complete, the user cannot influence the remaining wait.
    if (outcome.status.dns && outcome.status.ssl && outcome.status.mail) {
      return yield* deployPaused(state, "finalizing");
    }

    if (pendingTargets.length > 0) {
      yield* output.blank;
      for (const line of dnsRecords(pendingTargets, { afterCheck: true })) {
        yield* output.info(line);
      }
    }
    yield* output.blank;
    const action = yield* chooseDnsVerificationRetryAction.pipe(
      Effect.catchTag("UserAbortError", () => deployPaused(state, "cancelled")),
    );
    if (action === "skip") {
      yield* output.blank;
      yield* output.info("Skipping DNS verification for now.");
      return "pending" as const;
    }
  }
});

const offerBindZoneExport = Effect.fn("deploy.offerBindZoneExport")(function* (
  domain: string,
  cnameTargets: readonly CnameTarget[] | undefined,
  cwd: string,
) {
  if (!cnameTargets || cnameTargets.length === 0) return;
  if (!(yield* confirmExportBindZone)) return;
  const filePath = `${cwd}/clerk-${domain}.zone`;
  yield* (yield* FileSystem.FileSystem)
    .writeFileString(filePath, bindZoneFile(domain, cnameTargets, new Date()))
    .pipe(Effect.mapError((cause) => new ProjectFileError({ path: filePath, cause })));
  yield* (yield* Output).success(`Wrote ${filePath}`);
});

/**
 * Configures every provider in `descriptors`, returning the full set of
 * completed providers. If the user skips a provider or cancels a prompt, this
 * pauses by failing with `DeployPausedError` rather than returning a partial
 * list, so a successful return always means OAuth is fully complete.
 */
const runOAuthSetup = Effect.fn("deploy.runOAuthSetup")(function* (
  ctx: DeployContext,
  state: DeployOperationState,
  descriptors: readonly OAuthProviderDescriptor[],
  cwd: string,
  /** Undefined when unknown (a fresh deploy); null when Apple is not native-only. */
  nativeApple?: NativeAppleConfiguration | null,
) {
  const output = yield* Output;
  const completed = new Set(state.completedOAuthProviders as OAuthProvider[]);
  const oauthProviders = descriptors.map((descriptor) => descriptor.provider);

  if (descriptors.length > 0) {
    yield* output.info(OAUTH_SECTION_INTRO);
    yield* output.blank;
  }

  for (const descriptor of descriptors) {
    if (completed.has(descriptor.provider)) continue;
    const pausedHere = {
      ...state,
      pending: { type: "oauth", provider: descriptor.provider },
      completedOAuthProviders: [...completed],
    } satisfies DeployOperationState;

    const productionInstanceId = state.productionInstanceId ?? ctx.productionInstanceId;
    if (!productionInstanceId) {
      return yield* new UsageError({
        message:
          "Cannot save OAuth credentials because the production instance could not be resolved. Run `clerk deploy` after confirming the production instance in the Clerk Dashboard.",
        code: ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED,
      });
    }

    const saved = yield* collectAndSaveOAuthCredentials(
      ctx,
      descriptor,
      state.domain,
      productionInstanceId,
      cwd,
      state.frontendApiUrl,
      nativeApple,
    ).pipe(Effect.catchTag("UserAbortError", () => deployPaused(pausedHere, "cancelled")));
    if (!saved) return yield* deployPaused(pausedHere, "paused");

    completed.add(descriptor.provider);
    if (descriptors.some((nextDescriptor) => !completed.has(nextDescriptor.provider))) {
      yield* output.blank;
    }
  }

  // Every required credential is saved — including when none is required —
  // so OAuth is complete, which is what `deploy status` reports for it too.
  // Not recorded any earlier: a fresh instance is assumed to have no
  // production credentials, which is why this prompts for each provider, but
  // nothing has read that, and a save proves only the provider it saved. A run
  // that pauses in the loop leaves `oauth` as the last read observed — null
  // on a fresh deploy.
  yield* recordOAuthObservation({ oauthProviders, completedOAuthProviders: [...completed] });
  return [...completed];
});

const collectAndSaveOAuthCredentials = Effect.fn("deploy.collectAndSaveOAuthCredentials")(
  function* (
    ctx: DeployContext,
    descriptor: OAuthProviderDescriptor,
    domain: string,
    productionInstanceId: string,
    cwd: string,
    frontendApiUrl?: string,
    nativeApple?: NativeAppleConfiguration | null,
  ) {
    const output = yield* Output;
    const log = yield* Log;
    const plapi = yield* Plapi;

    if (descriptor.provider === "apple") {
      const native =
        nativeApple !== undefined
          ? nativeApple
          : yield* output.withSpinner(
              "Checking production Sign in with Apple configuration...",
              Effect.gen(function* () {
                const config = yield* plapi.fetchInstanceConfig(ctx.appId, productionInstanceId);
                return yield* resolveNativeAppleConfiguration(
                  ctx.appId,
                  productionInstanceId,
                  config,
                  [descriptor],
                );
              }),
            );
      if (native?.status === "ready") {
        yield* output.success(
          `Native Sign in with Apple is ready for ${native.bundleId}; Apple web credentials are not required`,
        );
        return true;
      }
      if (native && !(yield* confirmAppleWebCredentials(native.bundleId))) {
        yield* log.warn(
          nativeAppleGuidance({
            bundleId: native.bundleId,
            reason: native.status,
            dashboardUrl: nativeApplicationsDashboardUrl(ctx.appId, productionInstanceId),
          }),
        );
        return false;
      }
    }

    for (const line of providerSetupIntro(descriptor)) yield* output.info(line);
    yield* output.blank;

    let choice = yield* chooseOAuthCredentialAction(descriptor);
    if (choice === "skip") return false;

    if (choice === "walkthrough") {
      yield* showOAuthWalkthrough(descriptor, domain, frontendApiUrl);
      choice = yield* chooseOAuthCredentialAction(descriptor, { includeWalkthrough: false });
      if (choice === "skip") return false;
    }

    const credentials = yield* collectOAuthCredentials(
      descriptor,
      choice === "google-json" ? "google-json" : "manual",
      cwd,
    );

    yield* output.withSpinner(
      `Saving ${descriptor.label} OAuth credentials...`,
      plapi.patchInstanceConfig(ctx.appId, productionInstanceId, {
        [descriptor.configKey]: {
          enabled: true,
          ...credentials,
        },
      }),
    );
    yield* output.success(`Saved ${descriptor.label} OAuth credentials`);
    return true;
  },
);

const persistProductionInstance = Effect.fn("deploy.persistProductionInstance")(function* (
  ctx: DeployContext,
  productionInstanceId: string,
) {
  yield* (yield* CliConfig).setProfile(ctx.profileKey, {
    ...ctx.profile,
    instances: {
      ...ctx.profile.instances,
      production: productionInstanceId,
    },
  });
  ctx.profile.instances.production = productionInstanceId;
  ctx.productionInstanceId = productionInstanceId;
});

const finishDeploy = Effect.fn("deploy.finishDeploy")(function* (
  ctx: DeployContext,
  domain: string,
  oauth: OAuthSetupFacts,
  dnsStatus: DnsVerificationResult,
) {
  const output = yield* Output;
  // A verified domain is an observation — a poll's, or a live resume read's —
  // so the resolver decides between `complete` and `oauth_pending` from the
  // facts rather than this function assuming OAuth finished. (Today it always
  // has: `runOAuthSetup` pauses rather than return a partial set.) A pending
  // domain adds nothing: the last set point already recorded it, or, after a
  // substituted resume read, deliberately left it unrecorded.
  if (dnsStatus === "verified") yield* recordDeployStage(resolveActiveReportState(oauth, true));

  yield* output.blank;
  for (const line of productionSummary(
    domain,
    oauth.completedOAuthProviders.map((provider) => providerLabel(provider)),
    dnsStatus,
  )) {
    yield* output.info(line);
  }
  yield* output.blank;
  // From this run's create or Clerk's list, never the profile: an id left
  // there by a deleted instance would name nothing.
  const productionInstanceId = ctx.productionInstanceId;
  if (!productionInstanceId) {
    return yield* new UsageError({
      message:
        "Cannot print deploy next steps because the production instance could not be resolved. Run `clerk deploy` after confirming the production instance in the Clerk Dashboard.",
      code: ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED,
    });
  }
  yield* output.nextStepsHeader(
    nextStepsBody(
      ctx.appId,
      productionInstanceId,
      domain,
      dnsStatus,
      yield* inAppleProject(ctx.cwd),
    ),
  );
  // The closing word summarizes how the run ended. After a skipped DNS check
  // the status row four lines up says "DNS pending", and "Success" beneath it
  // contradicted that; the same value that drives the headline drives this.
  return dnsStatus === "verified" ? "Success" : "Not verified";
});
