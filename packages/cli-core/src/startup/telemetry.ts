/**
 * Per-invocation usage telemetry.
 *
 * One CLI_COMMAND_EXECUTED event per command run — except `completion`, which
 * never emits (see startCommandTelemetry) — POSTed to the
 * telemetry-service worker (BigQuery behind it). Opt out with
 * `clerk telemetry disable` (persisted) or the CLERK_TELEMETRY_DISABLED /
 * DO_NOT_TRACK env vars. Dev builds send nothing unless CLERK_TELEMETRY_URL
 * overrides the endpoint (test escape hatch).
 *
 * Telemetry must never affect the command: every entry point swallows its
 * own failures to log.debug and the send is capped at TELEMETRY_TIMEOUT_MS.
 */

import { DEFAULT_TELEMETRY_ENDPOINT, TELEMETRY_TIMEOUT_MS } from "./constants.ts";
import {
  ensureMachineUuid,
  getTelemetryDisabled,
  markTelemetryNoticeShown,
  resolveProfile,
} from "./config.ts";
import {
  detectAiAgent,
  detectCi,
  detectInScreen,
  detectInstallMethod,
  detectInTmux,
  detectTerminalProgram,
  optOutEnvVar,
  type EnvelopeEnv,
  type EnvLike,
  type OptOutEnvVar,
} from "./env-signals.ts";
import { getCurrentEnvName } from "./environment.ts";
import { EXIT_CODE } from "./errors.ts";
import { type Failure, failureExitCode, failureOfThrown } from "./failure.ts";
import { loggedFetch } from "./fetch.ts";
import { log } from "./log.ts";
import { getMode, type Mode } from "./mode.ts";
import { CURRENT_VERSION, IS_DEV_BUILD } from "./version.ts";

/**
 * What happened to the command, not to the thing it acted on. `incomplete`
 * means the command answered and the thing it reports on is not finished; only
 * `clerk deploy status` sends it, by declaring it. How far a deploy got is
 * `stage` and `components`, never `outcome`.
 */
export type TelemetryOutcome = "success" | "error" | "abort" | "incomplete";

/**
 * What a command may declare for a nonzero soft exit. Not `success`, which
 * would file a failure as a success, and not `abort`, which the interrupt path
 * reports itself.
 */
export type SoftExitOutcome = "incomplete" | "error";

export type TelemetryResult = {
  outcome: TelemetryOutcome;
  exitCode: number;
  errorCode?: string;
};

/** The step a `clerk deploy` run stopped on when the person has something left to do. */
export type TelemetryPauseStep = "dns" | "oauth";

/**
 * Per-component readiness when the run ended. `null` means never observed,
 * which is not `false`: a failed status read is not a DNS failure.
 */
export type TelemetryComponents = {
  dns: boolean | null;
  ssl: boolean | null;
  mail: boolean | null;
  oauth: boolean | null;
};

/**
 * Closed set of drop-off points a command can report. A union rather than a
 * bare string so a typo or a rename that misses a call site fails to compile
 * instead of silently splitting the funnel into two buckets in the warehouse,
 * and so no interpolated value (a path, a project name) can reach the payload.
 *
 * Declared in execution order, grouped per command: each group is that
 * command's funnel, so a new stage goes where it runs, not at the end.
 * `already_set_up` is a terminal branch off `scaffold`.
 */
export type TelemetryStage =
  // `clerk init`
  | "flags"
  | "detect"
  | "bootstrap"
  | "strategy"
  | "link"
  | "install"
  | "scaffold"
  | "already_set_up"
  | "keys"
  | "skills"
  | "ios_inspect"
  | "ios_plan"
  | "ios_apply"
  | "android_inspect"
  | "android_plan"
  | "android_apply"
  // `clerk auth login`
  | "session_check"
  | "awaiting_callback"
  | "token_exchange"
  | "store"
  | "first_application"
  // `clerk deploy` and `clerk deploy status`: the state of the deploy itself,
  // the value `clerk deploy status` reports, not a control-flow position. A
  // finished deploy is `complete`, never `done`; see commands/deploy/README.md.
  | "not_started"
  | "domain_provisioning"
  | "domain_pending"
  | "oauth_pending"
  | "complete"
  // `clerk migrate import`. `already_imported`, `dry_run` and
  // `nothing_to_import` are terminal branches; a partial import still ends at
  // `done`, and its `outcome` says so.
  | "migrate_source"
  | "migrate_target_setup"
  | "migrate_input"
  | "migrate_target"
  | "migrate_resume"
  | "migrate_already_imported"
  | "migrate_load"
  | "migrate_checks"
  | "migrate_dry_run"
  | "migrate_nothing_to_import"
  | "migrate_confirm"
  | "migrate_import"
  // `clerk migrate export [platform]`. `pick_platform` only on the bare picker.
  | "migrate_pick_platform"
  | "migrate_export_read"
  | "migrate_export_write"
  // `clerk migrate undo`, which shares `migrate_target`, `migrate_dry_run` and
  // `migrate_confirm` with import.
  | "migrate_run_lookup"
  | "migrate_inspect"
  | "migrate_delete"
  // shared terminal marker
  | "done";

/** The Clerk app and instance a command acted on. Only real `app_`/`ins_` IDs are kept. */
export type TelemetryTarget = {
  appId?: string;
  instanceId?: string;
  /** A `key_` stand-in: a key Clerk didn't name an instance for, so not the linked app's. */
  standIn?: true;
};

/** Structural slice of Commander's Command — avoids its generic types. */
export type TelemetryCommand = {
  name(): string;
  options: readonly { name(): string; attributeName(): string }[];
  getOptionValueSource(key: string): string | undefined;
  parent: TelemetryCommand | null;
};

type TelemetryContext = {
  command: string;
  flags: string;
  startedAt: number;
  /** Last stage set — see setTelemetryStage. */
  stage: TelemetryStage | null;
  /** Declared by the command for the soft-exit path — see declareSoftExitOutcome. */
  softExit: SoftExitDeclaration | null;
  /** Where the deploy wizard stopped — see TelemetryPauseStep. */
  pauseStep: TelemetryPauseStep | null;
  /** Per-component readiness, each field written only by an observation. */
  components: TelemetryComponents;
  /** What the command acted on — see setTelemetryTarget. Empty when nothing said. */
  target: TelemetryTarget;
  /** Where a migration's users come from — see setTelemetryMigrateSource. */
  migrateSource: string | null;
};

/** What a command wants recorded for its soft exit. `deploy status` declares no code: nothing was thrown. */
type SoftExitDeclaration = {
  outcome: SoftExitOutcome;
  errorCode?: string;
};

function emptyComponents(): TelemetryComponents {
  return { dns: null, ssl: null, mail: null, oauth: null };
}

let context: TelemetryContext | null = null;

/**
 * Whether this run has been accounted for — the send completed, or it was
 * decided that nothing would be sent at all (opt-out, disclosure notice).
 *
 * The context is what a flush needs to build an event, so it is held until one
 * of those settles rather than cleared at entry. A Ctrl-C mid-POST aborts the
 * normal flush, which leaves the context in place for the shutdown flush to
 * re-send as `outcome: "abort"` — before this the context was already gone and
 * an interrupted run reported nothing at all.
 *
 * This flag alone is what keeps a run to one event, and it is enough because a
 * normal flush still running when the shutdown flush starts can no longer
 * land: it passes `ignoreInterrupt: false`, so its POST is composed with
 * `interruptSignal()` and the interrupt that triggered the shutdown flush
 * already aborted it. One that landed *before* the interrupt has already set
 * this flag — its continuations are microtasks and the signal handler is a
 * macrotask, so they run first. The shutdown flush therefore never waits on
 * the normal one, whose remaining config, Git, and user-agent reads observe no
 * signal and could otherwise burn its entire 250ms budget.
 */
let finalized = false;

/** Pure env + build check; the persisted opt-out lives in getTelemetryStatus. */
export function telemetryEnabled(
  env: EnvLike = process.env,
  isDevBuild: boolean = IS_DEV_BUILD,
): boolean {
  if (optOutEnvVar(env)) return false;
  if (env.CLERK_TELEMETRY_URL) return true;
  return !isDevBuild;
}

export type TelemetryStatus =
  | { enabled: true }
  | { enabled: false; reason: "env"; envVar: OptOutEnvVar }
  | { enabled: false; reason: "config" }
  | { enabled: false; reason: "dev-build" };

/**
 * Effective enablement with the winning reason, in precedence order:
 * env opt-out > persisted `clerk telemetry disable` > dev-build guard.
 */
export async function getTelemetryStatus(
  env: EnvLike = process.env,
  isDevBuild: boolean = IS_DEV_BUILD,
): Promise<TelemetryStatus> {
  const envVar = optOutEnvVar(env);
  if (envVar) return { enabled: false, reason: "env", envVar };
  if (await getTelemetryDisabled()) return { enabled: false, reason: "config" };
  if (!telemetryEnabled(env, isDevBuild)) return { enabled: false, reason: "dev-build" };
  return { enabled: true };
}

/** "users list" for `clerk users list` — root name excluded, never raw argv. */
function commandPathOf(cmd: TelemetryCommand): string {
  const parts: string[] = [];
  for (let c: TelemetryCommand | null = cmd; c && c.parent; c = c.parent) {
    parts.unshift(c.name());
  }
  return parts.join(" ");
}

/** Names of flags explicitly set on the CLI (own + inherited), never values. */
function collectSetFlagNames(cmd: TelemetryCommand): string[] {
  const names: string[] = [];
  for (let c: TelemetryCommand | null = cmd; c; c = c.parent) {
    for (const option of c.options) {
      if (c.getOptionValueSource(option.attributeName()) === "cli") {
        names.push(option.name());
      }
    }
  }
  return names;
}

/** Pure in-memory; never throws. */
export function startCommandTelemetry(actionCommand: TelemetryCommand): void {
  try {
    const command = commandPathOf(actionCommand);
    // A process runs one command, but tests reuse the module — start each run
    // owing an event.
    finalized = false;
    // `completion` runs without a user asking for it: every new shell with
    // `eval "$(clerk completion zsh)"` in its rc file re-runs it, so a handful
    // of machines drowned out the real command mix. (`__complete`, fired on
    // each Tab press, exits in cli.ts before Commander reaches this hook.)
    if (command === "completion") {
      context = null;
      return;
    }
    context = {
      command,
      flags: collectSetFlagNames(actionCommand).join(","),
      startedAt: Date.now(),
      stage: null,
      softExit: null,
      pauseStep: null,
      components: emptyComponents(),
      target: {},
      migrateSource: null,
    };
  } catch (error) {
    log.debug(`telemetry: failed to start context: ${error}`);
  }
}

/**
 * Mark how far a multi-step command got. The last stage set is the one sent,
 * on every outcome — a success reports where it finished, an error or abort
 * reports where it stopped. That makes `stage` a drop-off funnel rather than
 * an error-only dimension: a user declining the scaffold preview and a
 * failure inside the generator are both legible, and distinguishable.
 */
export function setTelemetryStage(stage: TelemetryStage | null): void {
  if (context) context.stage = stage;
}

/** Read the stage a caller had set, so a nested flow can hand it back. */
export function currentTelemetryStage(): TelemetryStage | null {
  return context?.stage ?? null;
}

/** Record the step a `clerk deploy` run stopped on. Only for a step the person stopped on. */
export function setTelemetryPauseStep(step: TelemetryPauseStep): void {
  if (context) context.pauseStep = step;
}

/** Record DNS, SSL and email DNS from a successful domain-status read. Leaves `oauth` alone. */
export function setTelemetryDomainComponents(status: {
  dns: boolean;
  ssl: boolean;
  mail: boolean;
}): void {
  if (!context) return;
  context.components = {
    ...context.components,
    dns: status.dns,
    ssl: status.ssl,
    mail: status.mail,
  };
}

/** Record whether every required OAuth provider has production credentials. Leaves the domain components alone. */
export function setTelemetryOAuthComplete(complete: boolean): void {
  if (context) context.components = { ...context.components, oauth: complete };
}

/**
 * The Clerk app and instance the command acted on. Overrides the linked
 * profile's app. Each call replaces the last, so a resolved target replaces an
 * early hint from the flags. Anything that is not an `app_`/`ins_` ID — an
 * `--instance dev` alias, an app label, a `key_` stand-in hashed from a secret
 * key — is dropped here, so no call site can send one.
 */
export function setTelemetryTarget(target: { appId?: string; instanceId?: string }): void {
  if (!context) return;
  context.target = {
    ...(target.appId?.startsWith("app_") ? { appId: target.appId } : {}),
    ...(target.instanceId?.startsWith("ins_") ? { instanceId: target.instanceId } : {}),
    ...(target.instanceId?.startsWith("key_") ? { standIn: true as const } : {}),
  };
}

/**
 * Record where a migration's users come from: a built-in source or export
 * platform, or `custom`. Last call wins. `recordMigrateSource` in
 * `commands/migrate/telemetry.ts` is the only caller, and it checks the key
 * against the registries, so a custom source's path or name never gets here.
 */
export function setTelemetryMigrateSource(source: string): void {
  if (context) context.migrateSource = source;
}

/**
 * The app and workspace an event names. A command's own target wins; a
 * key-only target borrows the linked profile's app when the profile owns its
 * instance; a command that set no target reports the linked profile as
 * before. A `key_` stand-in is a target, so it never borrows the linked
 * profile's app. The workspace is the profile's only when the app is too, so
 * an event never pairs one app's workspace with another app's ID.
 */
function resolveEventApp(
  target: TelemetryTarget,
  profile:
    | { appId: string; workspaceId: string; instances: Record<string, string | undefined> }
    | undefined,
): { appId: string | null; workspaceId: string | null } {
  const targetSet =
    target.appId !== undefined || target.instanceId !== undefined || target.standIn === true;
  const profileOwnsInstance =
    target.instanceId !== undefined &&
    profile !== undefined &&
    Object.values(profile.instances).includes(target.instanceId);
  const appId =
    target.appId ??
    (profileOwnsInstance ? profile.appId : undefined) ??
    (targetSet ? undefined : profile?.appId) ??
    null;
  const workspaceId = appId !== null && appId === profile?.appId ? profile.workspaceId : null;
  return { appId, workspaceId };
}

/**
 * Declare how a run that exits nonzero without throwing should be recorded.
 * Last call wins; ignored if the run throws or exits 0. Declare it under the
 * same condition that sets the exit code.
 */
export function declareSoftExitOutcome(outcome: SoftExitOutcome, errorCode?: string): void {
  if (context) context.softExit = { outcome, errorCode };
}

/** How a run that set `process.exitCode` and returned is recorded. A declaration applies only to a nonzero exit. */
export function telemetryResultForSoftExit(exitCode: number): TelemetryResult {
  if (exitCode === EXIT_CODE.SUCCESS) return { outcome: "success", exitCode };
  const declared = context?.softExit;
  if (!declared) return { outcome: "error", exitCode };
  return {
    outcome: declared.outcome,
    exitCode,
    ...(declared.errorCode ? { errorCode: declared.errorCode } : {}),
  };
}

/**
 * Declare a failure the command caught and reported itself, with the code a
 * throw would have carried. An uncoded API failure is split by status (see
 * {@link uncodedApiErrorCode}); thrown ones keep `api_error`. `userSuppliedPath`
 * says who wrote the request path, which decides whether an uncoded 404 is the
 * person's or the CLI's. Never pass a cancelled run: it would be recorded as
 * `unexpected_error`.
 */
export function declareSoftExitError(
  failure: Failure,
  options: { userSuppliedPath: boolean },
): void {
  const code =
    failure.kind === "api"
      ? (failure.code ?? uncodedApiErrorCode(failure.status, options.userSuppliedPath))
      : (telemetryResultForFailure(failure).errorCode ?? "unexpected_error");
  declareSoftExitOutcome("error", code);
}

/**
 * The code for an API response with no Clerk error code, from its status alone:
 * - 429: `api_rate_limited`, kept apart from `too_many_requests`, which Clerk's
 *   own error body names; an uncoded 429's origin is unknown.
 * - 404: `api_not_found` on a path the person typed, `cli_endpoint_not_found`
 *   on one the CLI built (a stale catalog, a dropped route, or a proxy).
 * - other 4xx: `api_client_error`.
 * - anything else: `api_error`.
 */
function uncodedApiErrorCode(status: number, userSuppliedPath: boolean): string {
  if (status === 429) return "api_rate_limited";
  if (status === 404) return userSuppliedPath ? "api_not_found" : "cli_endpoint_not_found";
  if (status >= 400 && status < 500) return "api_client_error";
  return "api_error";
}

export function telemetryResultForError(error: unknown): TelemetryResult {
  return telemetryResultForFailure(failureOfThrown(error));
}

function telemetryResultForFailure(failure: Failure): TelemetryResult {
  const exitCode = failureExitCode(failure);
  switch (failure.kind) {
    case "abort":
      return { outcome: "abort", exitCode };
    case "cli":
      // Exit 130 is Ctrl-C (a cancelled deploy prompt), the same keypress the
      // interrupt path records as an abort; the code still says which.
      return {
        outcome: exitCode === EXIT_CODE.SIGINT ? "abort" : "error",
        exitCode,
        errorCode: failure.code ?? "cli_error",
      };
    case "api":
      return { outcome: "error", exitCode, errorCode: failure.code ?? "api_error" };
    case "unexpected":
      return { outcome: "error", exitCode, errorCode: "unexpected_error" };
  }
}

/**
 * Build + send the event, and surface the one-time disclosure notice.
 * Awaited by runProgram before process.exit; must never throw or exceed
 * `deadlineMs` by more than scheduling noise. The deadline covers the entire
 * job — config I/O, git profile lookup, and the POST — not just the fetch;
 * on timeout the event is dropped (`deadlineMs` is overridden in tests).
 *
 * Callable twice per run — once normally, once from the SIGINT handler — and
 * emits at most one event across both. The one case a run is still reported as
 * a success it did not have is a Ctrl-C in the bookkeeping tail *after* the
 * POST has already landed: that event cannot be retracted, and sending a second
 * would double-count the run.
 */
export async function finalizeAndSendTelemetry(
  result: TelemetryResult,
  deadlineMs: number = TELEMETRY_TIMEOUT_MS,
  outlivesInterrupt = false,
): Promise<void> {
  if (finalized || !context) return;

  // A copy, so a read that finishes after the command ended cannot change
  // the event while the send is still building it.
  const current = { ...context, components: { ...context.components } };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  try {
    const work = buildAndSend(current, result, controller.signal, outlivesInterrupt)
      .then(() => {
        // Reached the endpoint, or decided nothing would be sent at all. Either
        // way the run is accounted for and no later flush reports it again.
        finalized = true;
        context = null;
      })
      .catch((error: unknown) => {
        // Aborted or failed. The context stays put so the shutdown flush can
        // report the interrupt that most likely caused this.
        log.debug(`telemetry: send failed: ${error}`);
      });
    await Promise.race([work, abortedToResolved(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}

async function abortedToResolved(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function buildAndSend(
  current: TelemetryContext,
  result: TelemetryResult,
  signal: AbortSignal,
  outlivesInterrupt: boolean,
): Promise<void> {
  // Re-checked here (not just at start) so `clerk telemetry disable` itself
  // sees the freshly persisted opt-out and sends nothing.
  const telemetryStatus = await getTelemetryStatus();
  if (!telemetryStatus.enabled) return;

  // The notice tells the user "Nothing has been sent during this run" — honor it.
  if (await showTelemetryNoticeOnce()) return;

  const envelope = await buildTelemetryEnvelope(current.target);

  // The post step alone: the opt-out was read just above, and this whole
  // job runs under a one-second deadline.
  await postTelemetryEvent(
    {
      event: "CLI_COMMAND_EXECUTED",
      payload: {
        command: current.command,
        flags: current.flags,
        outcome: result.outcome,
        exit_code: result.exitCode,
        error_code: result.errorCode ?? null,
        // `pause_step` and `components` are deploy's; null on other commands.
        stage: current.stage,
        pause_step: current.pauseStep,
        components: current.components,
        duration_ms: Date.now() - current.startedAt,
        // Migrate's; null on other commands.
        instance_id: current.target.instanceId ?? null,
        migrate_source: current.migrateSource,
        ...envelope,
      },
    },
    {
      signal,
      // Only the shutdown flush reports the interrupt, so only it may outlive
      // one. A normal end-of-command flush must stay interruptible: bypassing
      // the signal there would let a Ctrl-C mid-POST record the run's success
      // event. Being aborted is how it hands the run to the shutdown flush,
      // which finds the context still in place and re-sends it as an abort.
      ignoreInterrupt: outlivesInterrupt,
    },
  );
}

/**
 * The fields that describe the machine and the session, carried by every
 * event the CLI sends. Keys are warehouse contracts (see `env-signals.ts`).
 */
export type TelemetryEnvelope = {
  machine_uuid: string;
  install_method: string;
  ai_agent: string;
  terminal_program: string;
  mode: Mode;
  os: string;
  arch: string;
  ci: boolean;
  in_tmux: boolean;
  in_screen: boolean;
  env: string;
  workspace_id: string | null;
  app_id: string | null;
};

/** {@link TelemetryEnvelope} for a preview on a machine that may have no id yet. */
export type TelemetryEnvelopePreview = Omit<TelemetryEnvelope, "machine_uuid"> & {
  machine_uuid: string | null;
};

/**
 * Read the envelope fields. Creates the machine id on a machine that has
 * none. The per-run usage event passes the command's target, which decides
 * `app_id` and `workspace_id`; without one they are the linked project's.
 */
export async function buildTelemetryEnvelope(
  target: TelemetryTarget = {},
): Promise<TelemetryEnvelope> {
  const machineUuid = await ensureMachineUuid();
  const resolved = await resolveProfile(process.cwd()).catch(() => undefined);
  const env: EnvLike = process.env;
  return telemetryEnvelope(machineUuid, {
    env,
    execPath: process.execPath,
    mode: getMode(),
    envName: getCurrentEnvName(),
    profile: resolved?.profile,
    target,
  });
}

/** What the envelope is read from: the run's env and binary, and the linked profile. */
export type EnvelopeSources = {
  env: EnvelopeEnv;
  execPath: string;
  mode: Mode;
  envName: string;
  profile:
    | { appId: string; workspaceId: string; instances: Record<string, string | undefined> }
    | undefined;
  target?: TelemetryTarget;
};

/**
 * The envelope around `machineUuid`, from whatever read its sources: the
 * per-run usage event reads them from the process, the Effect `Telemetry`
 * service from its platform, so both describe the machine the same way.
 */
export function telemetryEnvelope<Id extends string | null>(
  machineUuid: Id,
  sources: EnvelopeSources,
): Omit<TelemetryEnvelope, "machine_uuid"> & { machine_uuid: Id } {
  const { env } = sources;
  const app = resolveEventApp(sources.target ?? {}, sources.profile);
  return {
    machine_uuid: machineUuid,
    install_method: detectInstallMethod(env, sources.execPath),
    ai_agent: detectAiAgent(env),
    terminal_program: detectTerminalProgram(env),
    mode: sources.mode,
    os: process.platform,
    arch: process.arch,
    ci: detectCi(env),
    in_tmux: detectInTmux(env),
    in_screen: detectInScreen(env),
    env: sources.envName,
    workspace_id: app.workspaceId,
    app_id: app.appId,
  };
}

export type TelemetryEvent = {
  event: string;
  payload: Record<string, unknown>;
};

/** An event as it is posted: wrapped with the sender name and the CLI version. */
export type PostedTelemetryEvent<E extends TelemetryEvent = TelemetryEvent> = {
  sdk: "clerk-cli";
  sdkv: string;
} & E;

/** Wrap an event exactly as it is posted, so a preview can show the same object. */
export function asPostedTelemetryEvent<E extends TelemetryEvent>(
  event: E,
): PostedTelemetryEvent<E> {
  return { sdk: "clerk-cli", sdkv: CURRENT_VERSION, ...event };
}

/**
 * `accepted`: the endpoint answered 2xx. `refused`: it answered 4xx, refusing
 * the event itself, so the event was not stored. `rejected`: it answered
 * anything else (a 5xx), which may have come after the event was stored.
 * `disabled`: telemetry is off on this machine, so nothing was sent.
 */
export type SendOutcome = "accepted" | "refused" | "rejected" | "disabled";

/** What a response's status says became of the event. */
export function sendOutcomeOf(status: number): Exclude<SendOutcome, "disabled"> {
  if (status >= 200 && status < 300) return "accepted";
  return status >= 400 && status < 500 ? "refused" : "rejected";
}

/**
 * The POST for one event: the endpoint (`CLERK_TELEMETRY_URL` overrides the
 * default), the body, and the debug line (what `--verbose` shows) naming the
 * event as posted.
 */
export function telemetryRequest(
  event: TelemetryEvent,
  env: { readonly CLERK_TELEMETRY_URL?: string | undefined },
): { url: string; body: string; debugLine: string } {
  const wrapped = asPostedTelemetryEvent(event);
  return {
    url: env.CLERK_TELEMETRY_URL ?? DEFAULT_TELEMETRY_ENDPOINT,
    body: JSON.stringify({ events: [wrapped] }),
    debugLine: `telemetry: event ${JSON.stringify(wrapped)}`,
  };
}

/** The POST itself, with no opt-out check: only for a caller in this module that has just made one. */
async function postTelemetryEvent(
  event: TelemetryEvent,
  options: { signal: AbortSignal; ignoreInterrupt?: boolean },
): Promise<Exclude<SendOutcome, "disabled">> {
  const env: EnvLike = process.env;
  const { url, body, debugLine } = telemetryRequest(event, env);
  log.debug(debugLine);

  const response = await loggedFetch(url, {
    tag: "telemetry",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: options.signal,
    bestEffort: true,
    ignoreInterrupt: options.ignoreInterrupt ?? false,
  });
  return sendOutcomeOf(response.status);
}

const TELEMETRY_NOTICE_LAST_LINE = "Nothing has been sent during this run.";

/**
 * The one-time disclosure, with `lastLine` saying what this run sends; the
 * lines between the blank lines around it.
 */
export function telemetryNoticeLines(lastLine: string): string[] {
  return [
    "The Clerk CLI collects usage telemetry to help improve the CLI: command name, flag names,",
    "duration, outcome, the step a multi-step command reached, a random machine identifier,",
    "the platform a migration's users come from, and the workspace, app and instance IDs of the",
    "Clerk app a command acts on or the project is linked to.",
    lastLine,
    "Opt out: `clerk telemetry disable` — details: https://clerk.com/docs/telemetry",
  ];
}

/**
 * One-time stderr disclosure for humans and agents alike. Returns true when
 * the notice was just shown — on the command-event path that run sends
 * nothing, so disclosure always precedes a machine's first event. CI is exempt
 * from both the notice and the grace run: ephemeral CI machines are always on
 * their "first run", so a grace there would mean CI never sends at all.
 *
 * `clerk feedback` is the one caller that sends on the run that shows the
 * notice, because that send is explicit; it shows the notice through the
 * Effect `Telemetry` service with its own last line, so the notice never
 * claims a silence that is not true.
 */
export async function showTelemetryNoticeOnce(): Promise<boolean> {
  if (process.env.CI) return false;
  if (!(await markTelemetryNoticeShown())) return false;
  log.blank();
  for (const line of telemetryNoticeLines(TELEMETRY_NOTICE_LAST_LINE)) log.info(line);
  log.blank();
  return true;
}
