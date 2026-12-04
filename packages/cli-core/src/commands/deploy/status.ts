/**
 * The live reads `clerk deploy` and `clerk deploy status` share: the linked
 * application, the production domain and its status, the OAuth providers, and
 * the DNS-check poll loop, with telemetry recorded as each read succeeds.
 *
 * `status-report.ts` keeps the pure report builders both commands use.
 */

import { Effect, Fiber, Option } from "effect";
import { CliConfig } from "../../lib/config.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { DeployRequestError, PlapiRequestError, failureMessage } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { discoverEnabledOAuthProviderSlugs, OAUTH_KEY_PREFIX } from "../../lib/oauth-config.ts";
import { Plapi } from "../../lib/plapi.ts";
import { ProjectFiles } from "../../lib/project-files.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { Output } from "../../lib/ui.ts";
import {
  deployComponentLabels,
  deployStatusRetryMessage,
  domainDnsTargets,
  nativeApplicationsDashboardUrl,
} from "./copy.ts";
import { translatePlapiError, type TranslatePlapiErrorOptions } from "./errors.ts";
import {
  buildOAuthProviderDescriptors,
  hasHostedAppleIdentifier,
  hasProviderRequiredCredentials,
  inspectNativeAppleConfiguration,
  nativeAppleBundleId,
  type NativeAppleConfiguration,
  type OAuthProviderDescriptor,
} from "./providers.ts";
import {
  pendingOAuthProviders,
  resolveActiveReportState,
  type OAuthSetupFacts,
} from "./report-state.ts";
import type { DeployContext } from "./state.ts";
import {
  deployComponentStatusFromDomainStatus,
  pendingDomainStatus,
  resolvePendingStep,
  type DeployState,
  type DeployStatusOutcome,
  type DeployStatusState,
  type DiscoveredOAuthProviders,
  type LiveDeploySnapshot,
} from "./status-report.ts";

const DEPLOY_STATUS_INITIAL_RETRY_DELAY_MS = 3000;
const DEPLOY_STATUS_MAX_RETRIES = 5;
const DEPLOY_STATUS_BACKOFF_FACTOR = 2;

/**
 * Translate a deploy PLAPI failure with `translatePlapiError` in `errors.ts`:
 * the codes the deploy handbook names become a {@link DeployRequestError},
 * everything else passes through unchanged.
 */
export const mapDeployError = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: TranslatePlapiErrorOptions = {},
): Effect.Effect<A, E | DeployRequestError, R> =>
  Effect.mapError(effect, (error) => {
    if (!(error instanceof PlapiRequestError)) return error;
    const translated = translatePlapiError(error, options);
    return translated instanceof DeployRequestError ? translated : error;
  });

/** `justCreated`: this run created the production instance, so it can't be the deleted one. */
export type DomainCheckOptions = { readonly justCreated?: boolean };

/**
 * For requests about the production domain: a 404 there means Clerk can't
 * return the domain's status yet. The application was read moments earlier,
 * so the default reading (the application is gone; re-link) would be wrong.
 */
function domainRequest(options: DomainCheckOptions = {}): TranslatePlapiErrorOptions {
  return {
    onNotFound: () =>
      domainStatusNotFoundError(
        "The production instance exists, but Clerk couldn't read its domain status yet. " +
          "Run `clerk deploy status` again shortly.",
        options,
      ),
  };
}

/**
 * Every `deploy_instance_unresolved` error for a 404 on the production
 * domain's status. That 404 also follows a production instance deleted since.
 * `clerk link` can't help there (an already-linked profile is left as it is,
 * and deploy state comes from Clerk's list), so the message says what will:
 * once Clerk stops listing the instance, status reports `not_started` and
 * `clerk deploy --domain` creates a new one. Left out when this run just
 * created the instance, which can't be the deleted one.
 */
export function domainStatusNotFoundError(
  message: string,
  { justCreated = false }: DomainCheckOptions = {},
): DeployRequestError {
  return new DeployRequestError({
    message: justCreated
      ? message
      : `${message} If the production instance was deleted, \`clerk deploy status\` reports ` +
        "`not_started` once Clerk stops listing it; then run `clerk deploy --domain`.",
    code: ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED,
  });
}

/**
 * Record the deploy's state as telemetry's `stage`. Every write goes through
 * this function, {@link recordDeployObservation} or {@link recordDeployPoll},
 * and every value is a report state — what `clerk deploy status` would print
 * for this deploy at this moment — so the wizard, the agent handoff and the
 * status command agree about the same deploy.
 *
 * One rule across every writer of `stage` and of the four `components`: last
 * write wins, and nothing is written without an observation, so a run that
 * ends before any state is known sends null. The endings are walked one by
 * one in `run.test.ts` ("what telemetry records as the stage") and
 * `status-command.test.ts`.
 *
 * This entry takes a state the caller can vouch for without a snapshot — one
 * the CLI's own action established, or a poll's verdict. Anything derived
 * from a snapshot goes through `recordDeployObservation`, which is where the
 * substituted-read check lives. `interrupted` is not a state of the deploy,
 * only of a report, so it cannot be recorded.
 */
export const recordDeployStage = Effect.fn("deploy.recordDeployStage")(function* (
  state: Exclude<DeployStatusState, "interrupted">,
) {
  yield* (yield* Telemetry).setStage(state);
});

/**
 * Record whether every required provider has production credentials.
 */
export const recordOAuthObservation = Effect.fn("deploy.recordOAuthObservation")(function* (
  oauth: OAuthSetupFacts,
) {
  yield* (yield* Telemetry).setOAuthComplete(pendingOAuthProviders(oauth).length === 0);
});

/**
 * Record the stage a state read established. The components are not recorded
 * here: `resolveLiveDeploySnapshot` writes each the moment its own read
 * succeeds. A substituted domain read establishes no stage, so this is where
 * that check lives.
 */
export const recordDeployObservation = Effect.fn("deploy.recordDeployObservation")(function* (
  state: DeployState,
) {
  if (state.kind !== "active") return yield* recordDeployStage(state.kind);
  const { snapshot } = state;
  if (!snapshot.live) return;
  yield* recordDeployStage(resolveActiveReportState(snapshot, snapshot.domainComplete));
});

/**
 * Record what one domain-status poll established: the three domain
 * components and the stage. `oauth` is untouched because the poll did not
 * observe it.
 */
export const recordDeployPoll = Effect.fn("deploy.recordDeployPoll")(function* (
  oauth: OAuthSetupFacts,
  polled: DeployStatusOutcome,
) {
  yield* (yield* Telemetry).setDomainComponents(polled.status);
  yield* recordDeployStage(resolveActiveReportState(oauth, polled.verified));
});

/**
 * The linked application, with its production instance if one exists. An
 * unlinked directory resolves to an empty context, which callers check.
 */
export const resolveDeployContext = Effect.fn("deploy.resolveDeployContext")(function* (
  cwd: string,
) {
  const output = yield* Output;
  const resolved = yield* output.withSpinner(
    "Resolving linked Clerk application...",
    (yield* CliConfig).resolveProfile(cwd),
  );
  if (Option.isNone(resolved)) {
    return {
      cwd,
      profileKey: cwd,
      profile: {
        workspaceId: "",
        appId: "",
        instances: { development: "" },
      },
      appId: "",
      appLabel: "",
      developmentInstanceId: "",
    } satisfies DeployContext;
  }

  const { path, profile } = resolved.value;
  return {
    cwd,
    profileKey: path,
    profile,
    ...(yield* output.withSpinner(
      "Checking for production instance...",
      resolveLiveApplicationContext(profile),
    )),
  } satisfies DeployContext;
});

/**
 * The application's live IDs and label, read from PLAPI rather than the
 * profile, which can be stale.
 */
export const resolveLiveApplicationContext = Effect.fn("deploy.resolveLiveApplicationContext")(
  function* (profile: DeployContext["profile"]) {
    const app = yield* (yield* Plapi).fetchApplication(profile.appId);
    const development = app.instances.find((entry) => entry.environment_type === "development");
    const production = app.instances.find((entry) => entry.environment_type === "production");
    return {
      appId: app.application_id,
      appLabel: app.name || profile.appName || app.application_id,
      developmentInstanceId: development?.instance_id ?? profile.instances.development,
      productionInstanceId: production?.instance_id,
    };
  },
);

/**
 * The production instance to read: the one Clerk's application list shows,
 * else the one this run already holds from Clerk in `ctx` (an earlier read in
 * the same run, or its own create's response) while the list trails a
 * create. Never the id saved in the profile: an instance deleted since would
 * read as provisioning forever. An empty id names no instance, as with
 * `rememberProductionInstance`.
 */
function productionInstanceToRead(
  listed: string | undefined,
  thisRun: string | undefined,
): string | undefined {
  return listed || thisRun || undefined;
}

/**
 * The deploy's state for `clerk deploy status`. A failed domain-status read
 * fails the run rather than being reported as pending, so a transient API
 * error is never reported as legitimate progress. Which instance it reads:
 * see {@link productionInstanceToRead}.
 */
export const resolveDeployState = Effect.fn("deploy.resolveDeployState")(function* (
  ctx: DeployContext,
) {
  const application = yield* resolveLiveApplicationContext(ctx.profile);
  const live = {
    ...application,
    productionInstanceId: productionInstanceToRead(
      application.productionInstanceId,
      ctx.productionInstanceId,
    ),
  };
  if (!live.productionInstanceId) return { kind: "not_started" } satisfies DeployState;

  const snapshot = yield* resolveLiveDeploySnapshot({
    ...ctx,
    productionInstanceId: live.productionInstanceId,
  });
  if (!snapshot) {
    return {
      kind: "domain_provisioning",
      appId: live.appId,
      productionInstanceId: live.productionInstanceId,
    } satisfies DeployState;
  }
  return { kind: "active", snapshot } satisfies DeployState;
});

/**
 * The OAuth providers enabled in development, split into those the CLI can
 * configure and those it can't.
 */
export const loadDevelopmentOAuthProviders = Effect.fn("deploy.loadDevelopmentOAuthProviders")(
  function* (ctx: DeployContext) {
    const plapi = yield* Plapi;
    return yield* (yield* Output).withSpinner(
      "Reading development configuration...",
      Effect.gen(function* () {
        const config = yield* plapi.fetchInstanceConfig(ctx.appId, ctx.developmentInstanceId);
        const providerSlugs = discoverEnabledOAuthProviderSlugs(config);
        const schemaKeys = providerSlugs.map((provider) => `${OAUTH_KEY_PREFIX}${provider}`);
        const schema =
          schemaKeys.length > 0
            ? yield* plapi.fetchInstanceConfigSchema(
                ctx.appId,
                ctx.developmentInstanceId,
                schemaKeys,
              )
            : { properties: {} };
        const result = buildOAuthProviderDescriptors(providerSlugs, schema);
        for (const descriptor of result.supported) {
          const bundleId = nativeAppleBundleId(config, descriptor);
          if (bundleId) descriptor.developmentNativeBundleId = bundleId;
        }
        return {
          descriptors: result.supported,
          unsupported: result.unsupported,
        } satisfies DiscoveredOAuthProviders;
      }),
    );
  },
);

/**
 * Native-only Apple readiness for a production instance, or undefined when
 * Apple is hosted or not configured. A failed read is reported as
 * unverifiable rather than missing, so no one registers a duplicate from it.
 */
export const resolveNativeAppleConfiguration = Effect.fn("deploy.resolveNativeAppleConfiguration")(
  function* (
    appId: string,
    productionInstanceId: string,
    config: Record<string, unknown>,
    descriptors: readonly OAuthProviderDescriptor[],
  ) {
    const descriptor = descriptors.find((candidate) => candidate.provider === "apple");
    if (!descriptor) return undefined;
    const bundleId = nativeAppleBundleId(config, descriptor);
    if (!bundleId) {
      // Creating production clones Apple without its provider settings, so a native-only
      // development connection arrives with neither a Bundle ID nor web credentials.
      const production = config[descriptor.configKey];
      const hosted =
        typeof production === "object" &&
        production !== null &&
        hasHostedAppleIdentifier(production as Record<string, unknown>);
      return descriptor.developmentNativeBundleId && !hosted
        ? ({
            status: "bundle-id-missing",
            bundleId: descriptor.developmentNativeBundleId,
          } satisfies NativeAppleConfiguration)
        : undefined;
    }
    const plapi = yield* Plapi;
    const log = yield* Log;
    return yield* Effect.all(
      [
        plapi.listIOSApplications(appId, productionInstanceId),
        plapi.getNativeSettings(appId, productionInstanceId),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map(([iosApplications, nativeSettings]) =>
        inspectNativeAppleConfiguration(config, descriptor, iosApplications, nativeSettings),
      ),
      Effect.catch((error) =>
        Effect.as(
          log.debug(
            `Could not read production Native Application settings: ${failureMessage(error)}`,
          ),
          { status: "verification-unavailable", bundleId } satisfies NativeAppleConfiguration,
        ),
      ),
    );
  },
);

/**
 * The production domain: the primary one, else the first listed. Undefined
 * while the domain is still provisioning.
 */
export const loadProductionDomain = Effect.fn("deploy.loadProductionDomain")(function* (
  appId: string,
) {
  const domains = yield* (yield* Plapi).listApplicationDomains(appId);
  return domains.data.find((domain) => !domain.is_satellite) ?? domains.data[0];
});

/**
 * Read the deploy's live state: the production domain, the providers enabled
 * in development, the production configuration and the domain status.
 *
 * Recording telemetry is a side effect of the last two reads, not of a caller
 * deciding to record: each is written the moment it succeeds, whatever the
 * other does. That is what keeps a successful configuration read when the
 * domain-status endpoint 500s a moment later — the ordinary shape of a
 * partial outage — instead of the run ending with four nulls after one read
 * observed something. They run concurrently and fail fast, but a failure does
 * not cancel the other read: it still records if it lands before the run
 * builds its event, and is otherwise dropped, never wrong, just absent.
 *
 * With `substituteFailedStatus`, the `clerk deploy` wizard's resume, a failed
 * domain-status read is treated as everything pending so the user can retry
 * from the screen, and the snapshot is marked not live so nothing about the
 * domain is recorded from it. `clerk deploy status` leaves it off, so a
 * transient API error is never reported as legitimate progress.
 */
export const resolveLiveDeploySnapshot = Effect.fn("deploy.resolveLiveDeploySnapshot")(function* (
  ctx: DeployContext,
  options: { readonly substituteFailedStatus?: boolean } = {},
) {
  const productionInstanceId = ctx.productionInstanceId;
  if (!productionInstanceId) return undefined;
  const plapi = yield* Plapi;
  const telemetry = yield* Telemetry;
  const log = yield* Log;

  const [domain, oauth, appleProject] = yield* Effect.all(
    [loadProductionDomain(ctx.appId), loadDevelopmentOAuthProviders(ctx), inAppleProject(ctx.cwd)],
    { concurrency: "unbounded" },
  );
  if (!domain) return undefined;

  const { descriptors: oauthProviderDescriptors, unsupported } = oauth;
  const oauthProviders = oauthProviderDescriptors.map((descriptor) => descriptor.provider);

  const configRead = Effect.gen(function* () {
    const config = yield* plapi.fetchInstanceConfig(ctx.appId, productionInstanceId);
    const nativeApple = yield* resolveNativeAppleConfiguration(
      ctx.appId,
      productionInstanceId,
      config,
      oauthProviderDescriptors,
    );
    const completedOAuthProviders = oauthProviderDescriptors
      .filter(
        (descriptor) =>
          hasProviderRequiredCredentials(config, descriptor) ||
          (descriptor.provider === "apple" && nativeApple?.status === "ready"),
      )
      .map((descriptor) => descriptor.provider);
    yield* telemetry.setOAuthComplete(
      pendingOAuthProviders({ oauthProviders, completedOAuthProviders }).length === 0,
    );
    return { nativeApple, completedOAuthProviders };
  });
  const liveStatusRead = Effect.gen(function* () {
    const status = yield* mapDeployError(
      plapi.getApplicationDomainStatus(ctx.appId, domain.id),
      domainRequest(),
    );
    yield* telemetry.setDomainComponents(deployComponentStatusFromDomainStatus(status));
    return { status, live: true };
  });
  const statusRead = options.substituteFailedStatus
    ? liveStatusRead.pipe(
        Effect.catch((error) =>
          Effect.as(
            log.debug(
              `deploy: snapshot domain-status read failed, treating DNS as pending: ${failureMessage(error)}`,
            ),
            { status: pendingDomainStatus(), live: false },
          ),
        ),
      )
    : liveStatusRead;

  // Each read runs detached, so the other's failure stops the wait without
  // interrupting it: like a promise's `.then`, it still records when its
  // response lands. A Ctrl-C interrupts both.
  const bothReads = Effect.gen(function* () {
    const configFiber = yield* Effect.forkDetach(configRead);
    const statusFiber = yield* Effect.forkDetach(statusRead);
    return yield* Effect.all([Fiber.join(configFiber), Fiber.join(statusFiber)], {
      concurrency: "unbounded",
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.all([Fiber.interrupt(configFiber), Fiber.interrupt(statusFiber)], {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    );
  });
  const [{ nativeApple, completedOAuthProviders }, { status: deployStatus, live }] =
    yield* (yield* Output).withSpinner("Reading production configuration...", bothReads);
  const pendingOAuthDescriptor = oauthProviderDescriptors.find(
    (descriptor) => !completedOAuthProviders.includes(descriptor.provider),
  );
  const domainComplete = deployStatus.status === "complete";

  return {
    appId: ctx.appId,
    developmentInstanceId: ctx.developmentInstanceId,
    productionInstanceId,
    productionDomainId: domain.id,
    domain: domain.name,
    frontendApiUrl: domain.frontend_api_url,
    oauthProviders,
    oauthProviderDescriptors,
    completedOAuthProviders,
    cnameTargets: domainDnsTargets(domain),
    componentStatus: deployComponentStatusFromDomainStatus(deployStatus),
    live,
    unsupportedOAuthProviderCount: unsupported.length,
    unsupportedOAuthProviders: unsupported,
    nativeApple,
    appleProject,
    nativeAppleReadinessIssue:
      nativeApple && nativeApple.status !== "ready"
        ? {
            bundleId: nativeApple.bundleId,
            reason: nativeApple.status,
            dashboardUrl: nativeApplicationsDashboardUrl(ctx.appId, productionInstanceId),
          }
        : undefined,
    domainComplete,
    pending: resolvePendingStep(pendingOAuthDescriptor, domainComplete),
  } satisfies LiveDeploySnapshot;
});

/**
 * Whether this directory is an iOS or macOS app — the same detection `clerk
 * doctor` uses to run its Xcode checks, so pointing there is only done where
 * it will check something.
 */
export const inAppleProject = Effect.fn("deploy.inAppleProject")(function* (cwd: string) {
  const log = yield* Log;
  return yield* (yield* ProjectFiles).detectFramework(cwd).pipe(
    Effect.map(Option.exists((framework) => framework.dep === "ios")),
    Effect.catch((error) =>
      Effect.as(
        log.debug(`deploy: could not detect the project type: ${failureMessage(error)}`),
        false,
      ),
    ),
  );
});

/**
 * Start a server-side DNS check. One already in flight (409 `conflict`) is
 * not an error: the poll that follows reads its result.
 */
export const triggerDeployStatusCheck = Effect.fn("deploy.triggerDeployStatusCheck")(function* (
  appId: string,
  domainIdOrName: string,
  options: DomainCheckOptions = {},
) {
  const log = yield* Log;
  yield* mapDeployError(
    (yield* Plapi).triggerApplicationDomainDNSCheck(appId, domainIdOrName),
    domainRequest(options),
  ).pipe(
    Effect.asVoid,
    Effect.catchIf(
      (error) =>
        error instanceof PlapiRequestError && error.status === 409 && error.code === "conflict",
      () => log.debug("DNS check is already in flight; continuing to poll domain status."),
    ),
  );
});

/**
 * Hooks into {@link waitForDeployStatus}.
 */
export interface DeployWaitHandlers<E, R> {
  /**
   * Runs for every status read, the first one included. Ctrl-C interrupts the
   * loop and discards its local status, so a caller that reports partial
   * progress on interrupt has to capture it here.
   */
  readonly onStatus?: (outcome: DeployStatusOutcome) => Effect.Effect<void, E, R>;
  /**
   * Runs once the domain verifies.
   */
  readonly onVerified?: Effect.Effect<void, E, R>;
}

/**
 * Trigger a DNS check (unless `triggerCheck` is false), read the domain
 * status, and while it is incomplete poll it up to five more times with
 * exponential backoff (3s, 6s, 12s, 24s, 48s), counting each delay down on the
 * spinner.
 */
export const waitForDeployStatus = Effect.fn("deploy.waitForDeployStatus")(function* <E, R>(
  appId: string,
  domainIdOrName: string,
  domain: string,
  handlers: DeployWaitHandlers<E, R>,
  options: { readonly triggerCheck?: boolean } & DomainCheckOptions = {},
) {
  const plapi = yield* Plapi;
  const output = yield* Output;
  const notFound = domainRequest(options);

  if (options.triggerCheck !== false) {
    yield* triggerDeployStatusCheck(appId, domainIdOrName, options);
  }

  const readStatus = Effect.gen(function* () {
    const response = yield* mapDeployError(
      plapi.getApplicationDomainStatus(appId, domainIdOrName),
      notFound,
    );
    const outcome: DeployStatusOutcome = {
      verified: response.status === "complete",
      status: deployComponentStatusFromDomainStatus(response),
    };
    if (handlers.onStatus) yield* handlers.onStatus(outcome);
    return outcome;
  });

  const first = yield* readStatus;
  const labels = deployComponentLabels("dns", domain);
  const outcome = yield* output.withUpdatingSpinner(labels.progress, (update) => {
    if (first.verified) return Effect.succeed(first);

    // One backoff delay, a second at a time, so the spinner can count it down.
    const countdown = (retry: number) => {
      const delayMs =
        DEPLOY_STATUS_INITIAL_RETRY_DELAY_MS * DEPLOY_STATUS_BACKOFF_FACTOR ** (retry - 1);
      const ticks = Array.from({ length: Math.ceil(delayMs / 1000) }, (_, i) => delayMs - i * 1000);
      return Effect.forEach(
        ticks,
        (remainingMs) =>
          update(
            deployStatusRetryMessage(
              labels.progress,
              retry,
              DEPLOY_STATUS_MAX_RETRIES,
              Math.ceil(remainingMs / 1000),
            ),
          ).pipe(Effect.andThen(Effect.sleep(Math.min(1000, remainingMs)))),
        { discard: true },
      );
    };

    let retry = 0;
    return Effect.suspend(() => {
      retry++;
      return countdown(retry).pipe(Effect.andThen(readStatus));
    }).pipe(
      Effect.repeat({
        until: (polled) => polled.verified,
        times: DEPLOY_STATUS_MAX_RETRIES - 1,
      }),
    );
  });

  if (outcome.verified && handlers.onVerified) yield* handlers.onVerified;
  return outcome;
});
