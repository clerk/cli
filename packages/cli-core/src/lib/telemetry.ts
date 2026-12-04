/**
 * The telemetry stage, deploy components, soft-exit declaration, and opt-out
 * state for the Effect code path, and the channel an explicit event (a
 * `clerk feedback` report) is sent on.
 *
 * A thin adapter over the process-global stage in `telemetry.ts`, which the
 * global handler in `cli-program.ts` reads when it reports the run, so a
 * stage set here is the one a failure or interruption is attributed to. The
 * envelope, the first-run notice and the POST are built by the same
 * functions there as the end-of-run usage event, from this run's platform,
 * so a report and that event describe the machine the same way.
 */

import { Context, Effect, Layer, Option } from "effect";
import { HttpClientRequest } from "effect/http";
import { CliConfig } from "./config.ts";
import {
  ENVELOPE_ENV_VARS,
  type EnvelopeEnv,
  type EnvLike,
  optOutEnvVar,
} from "../startup/env-signals.ts";
import { Environment, optionalEnv } from "./environment.ts";
import { type CliFailure, type ConfigError, toFailure } from "./errors.ts";
import { ClerkHttpClient } from "./fetch.ts";
import { RunningBinary } from "./installer.ts";
import { Log } from "./log.ts";
import { Mode } from "./mode.ts";
import {
  currentTelemetryStage,
  declareSoftExitError,
  declareSoftExitOutcome,
  setTelemetryDomainComponents,
  setTelemetryMigrateSource,
  setTelemetryOAuthComplete,
  setTelemetryPauseStep,
  setTelemetryStage,
  setTelemetryTarget,
  sendOutcomeOf,
  type SendOutcome,
  type SoftExitOutcome,
  type TelemetryEnvelope,
  telemetryEnvelope,
  type TelemetryEvent,
  telemetryNoticeLines,
  type TelemetryPauseStep,
  telemetryRequest,
  type TelemetryStage,
  type TelemetryStatus,
  telemetryEnabled,
} from "../startup/telemetry.ts";
import { IS_DEV_BUILD } from "../startup/version.ts";

/**
 * The env vars that decide whether telemetry is on, besides the config file.
 */
const TELEMETRY_ENV_VARS = ["CLERK_TELEMETRY_DISABLED", "DO_NOT_TRACK", "CLERK_TELEMETRY_URL"];

const readEnv = Effect.fn("Telemetry.readEnv")(function* <Name extends string>(
  names: ReadonlyArray<Name>,
) {
  const env: { [K in Name]?: string | undefined } = {};
  for (const name of names) env[name] = Option.getOrUndefined(yield* optionalEnv(name));
  return env;
});

/**
 * How far a multi-step command got, whether this machine sends telemetry,
 * and the channel an explicit event is sent on.
 */
export class Telemetry extends Context.Service<Telemetry>()("clerk-cli/lib/Telemetry", {
  make: Effect.gen(function* () {
    const config = yield* CliConfig;
    const log = yield* Log;
    const mode = yield* Mode;
    const environment = yield* Environment;
    const http = yield* ClerkHttpClient;
    const env: EnvLike = yield* readEnv(TELEMETRY_ENV_VARS);

    const status: Effect.Effect<TelemetryStatus, ConfigError> = Effect.gen(function* () {
      const envVar = optOutEnvVar(env);
      if (envVar) return { enabled: false, reason: "env", envVar };
      if (yield* config.telemetryDisabled) return { enabled: false, reason: "config" };
      if (!telemetryEnabled(env, IS_DEV_BUILD)) return { enabled: false, reason: "dev-build" };
      return { enabled: true };
    });

    /**
     * The envelope around `machineUuid`. `app_id` and `workspace_id` are the
     * linked project's, as the usage event of a command that set no target
     * reports them; a profile that cannot be resolved leaves both null.
     */
    const envelopeWith = <Id extends string | null>(machineUuid: Id) =>
      Effect.gen(function* () {
        const envelopeEnv: EnvelopeEnv = yield* readEnv(ENVELOPE_ENV_VARS);
        const { execPath } = yield* RunningBinary;
        const resolved = yield* config
          .resolveProfile(process.cwd())
          .pipe(Effect.catch(() => Effect.succeedNone));
        return telemetryEnvelope(machineUuid, {
          env: envelopeEnv,
          execPath,
          mode: mode.mode,
          envName: environment.envName,
          profile: Option.getOrUndefined(resolved)?.profile,
        });
      });

    const envelope: Effect.Effect<TelemetryEnvelope, ConfigError> = Effect.gen(function* () {
      const current = yield* config.read;
      let machineUuid = current.machineUuid;
      if (!machineUuid) {
        machineUuid = crypto.randomUUID();
        yield* config.write({ ...current, machineUuid });
      }
      return yield* envelopeWith(machineUuid);
    });

    const peekEnvelope = Effect.gen(function* () {
      const machineUuid = yield* config.read.pipe(
        Effect.map((current) => current.machineUuid ?? null),
        Effect.orElseSucceed(() => null),
      );
      return yield* envelopeWith(machineUuid);
    });

    const showNoticeOnce = Effect.fn("Telemetry.showNoticeOnce")(function* (lastLine: string) {
      const { CI } = yield* readEnv(["CI"]);
      if (CI) return false;
      const current = yield* config.read;
      if (current.telemetryNoticeShown) return false;
      yield* config.write({ ...current, telemetryNoticeShown: true });
      yield* log.blank;
      for (const line of telemetryNoticeLines(lastLine)) yield* log.info(line);
      yield* log.blank;
      return true;
    });

    const send = Effect.fn("Telemetry.send")(function* (event: TelemetryEvent, onPost: () => void) {
      if (!(yield* status).enabled) return "disabled" satisfies SendOutcome;
      onPost();
      const { url, body, debugLine } = telemetryRequest(event, env);
      yield* log.debug(debugLine);
      const response = yield* http
        .client("telemetry", { bestEffort: true })
        .execute(
          HttpClientRequest.post(url).pipe(HttpClientRequest.bodyText(body, "application/json")),
        );
      return sendOutcomeOf(response.status);
    });

    return {
      /**
       * The stage last set, by this program or by a command that called it.
       */
      stage: Effect.sync(() => currentTelemetryStage()),
      /**
       * Mark the step the run has reached.
       */
      setStage: (stage: TelemetryStage | null) => Effect.sync(() => setTelemetryStage(stage)),
      /**
       * Record DNS, SSL and email DNS from a successful domain-status read.
       * Leaves `oauth` alone.
       */
      setDomainComponents: (status: { dns: boolean; ssl: boolean; mail: boolean }) =>
        Effect.sync(() => setTelemetryDomainComponents(status)),
      /**
       * Record whether every required OAuth provider has production
       * credentials. Leaves the domain components alone.
       */
      setOAuthComplete: (complete: boolean) =>
        Effect.sync(() => setTelemetryOAuthComplete(complete)),
      /**
       * Record the step a `clerk deploy` run stopped on. Only for a step the
       * person stopped on.
       */
      setPauseStep: (step: TelemetryPauseStep) => Effect.sync(() => setTelemetryPauseStep(step)),
      /**
       * Record the Clerk app and instance the command acted on, replacing the
       * linked profile's app in the event. Anything that is not an
       * `app_`/`ins_` ID is dropped.
       */
      setTarget: (target: { appId?: string; instanceId?: string }) =>
        Effect.sync(() => setTelemetryTarget(target)),
      /**
       * Record where a migration's users come from: a built-in source or
       * export platform, or `custom`. Last call wins.
       */
      setMigrateSource: (source: string) => Effect.sync(() => setTelemetryMigrateSource(source)),
      /**
       * Declare how a run that exits nonzero without failing is recorded.
       * Declare it under the same condition that sets the exit code, with
       * the error code it records, if any.
       */
      declareSoftExitOutcome: (outcome: SoftExitOutcome, errorCode?: string) =>
        Effect.sync(() => declareSoftExitOutcome(outcome, errorCode)),
      /**
       * Effective enablement with the winning reason, in precedence order:
       * env opt-out > persisted `clerk telemetry disable` > dev-build guard.
       */
      status,
      /**
       * The envelope for a real send. Creates the machine id on a machine
       * that has none, so it fails with `ConfigError` when the config file
       * cannot be written.
       */
      envelope,
      /**
       * The envelope with the machine id this machine already has; never
       * creates one. The id is null when the machine has none, or when the
       * config file cannot be read: this is for a preview, which must always
       * be able to show something.
       */
      peekEnvelope,
      /**
       * The one-time telemetry disclosure, with `lastLine` saying what this
       * run sends. Shown only on the run that first marks it shown, and never
       * in CI. Fails with `ConfigError` when the mark cannot be read or
       * written.
       */
      showNoticeOnce,
      /**
       * Wrap one event in `{ sdk, sdkv }`, print it at debug level (what
       * `--verbose` shows), and POST it, unless telemetry is off on this
       * machine. `onPost` runs once the opt-out check passed and the request
       * is being made, which a failure alone cannot tell the caller. Succeeds
       * with a {@link SendOutcome}; fails on a config read or a failed
       * connection, for the caller to place. A failed connection is not
       * observed for agent-mode sandbox hints.
       */
      send,
      /**
       * Fail the run without failing the program, for a command whose output
       * already reports the failure (a `--json` envelope a thrown error would
       * corrupt): record `error` as the run's error code and exit non-zero.
       * `userSuppliedPath` is as for `declareSoftExitError`.
       */
      softFail: (error: CliFailure, options: { userSuppliedPath: boolean }) =>
        Effect.sync(() => {
          declareSoftExitError(toFailure(error), options);
          process.exitCode = 1;
        }),
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<
    Telemetry,
    never,
    CliConfig | Log | Mode | Environment | ClerkHttpClient
  > = Layer.effect(this, this.make);
}
