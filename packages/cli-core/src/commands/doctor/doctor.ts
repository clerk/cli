import { Effect, Option } from "effect";
import { bold, green, red } from "../../startup/color.ts";
import { DoctorFailedError, failureMessage, UsageError } from "../../lib/errors.ts";
import { HostCapability } from "../../lib/host-execution.ts";
import { Log } from "../../lib/log.ts";
import { ProjectFiles } from "../../lib/project-files.ts";
import { Prompts } from "../../lib/prompts.ts";
import { MainLayer, type MainServices, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import { checkMcp } from "./check-mcp.ts";
import {
  checkCliVersion,
  checkConfigFile,
  checkEnvVars,
  checkJwtKey,
  checkHostExecution,
  checkInstances,
  checkLinkedAppExists,
  checkLoggedIn,
  checkProjectLinked,
  checkShellCompletion,
  checkTokenValid,
} from "./checks.ts";
import { type DoctorContext, makeDoctorContext } from "./context.ts";
import { formatCheckResult, formatJson } from "./format.ts";
import { runAndroidDoctorChecks } from "./android.ts";
import { runIOSDoctorChecks } from "./ios.ts";
import { CHECK_NAME, type CheckKey, type CheckResult, type DoctorOptions } from "./types.ts";

/**
 * One check. A failure or defect is a crash, reported by `runChecks`.
 */
type Check = (ctx: DoctorContext) => Effect.Effect<CheckResult, unknown, MainServices>;

/**
 * Every check, keyed by its entry in {@link CHECK_NAME} so the compiler rejects
 * a missing one — before this, a check that was exported but never listed
 * simply did not run, and nothing said so. Listed in the order they run; that
 * order is read from here, not from `CHECK_NAME`. `hostExecution` leads
 * because it runs first under an agent and not at all for a human.
 */
const CHECKS: Record<CheckKey, Check> = {
  hostExecution: checkHostExecution,
  cliVersion: checkCliVersion,
  loggedIn: checkLoggedIn,
  tokenValid: checkTokenValid,
  projectLinked: checkProjectLinked,
  linkedAppExists: checkLinkedAppExists,
  instances: checkInstances,
  envVars: checkEnvVars,
  jwtKey: checkJwtKey,
  configFile: checkConfigFile,
  shellCompletion: checkShellCompletion,
  mcp: checkMcp,
};

const XCODE_CHECK_NAME = "Xcode project";
const ANDROID_CHECK_NAME = "Android project";

/**
 * A crash is a bug in the CLI, not a finding about the user's project, so it
 * says which check broke instead of reporting an anonymous failure the person
 * cannot act on. It still counts as a failing result: the check was asked a
 * question and has no answer, and treating that as a pass would hide the one
 * case where doctor itself is broken.
 */
const crashed = (name: string, error: unknown): CheckResult => ({
  name,
  status: "fail",
  message: `${name} check crashed: ${failureMessage(error)}`,
  crashed: true,
});

/**
 * Run `effect` as the check `name`, turning any failure or defect into a
 * crashed result (shaped by `onCrash`) so one broken check never stops the
 * others.
 */
const guarded = <A, E, R>(
  name: string,
  effect: Effect.Effect<A, E, R>,
  onCrash: (result: CheckResult) => A,
) =>
  effect.pipe(
    Effect.catch((error) => Effect.succeed(onCrash(crashed(name, error)))),
    Effect.catchDefect((defect) => Effect.succeed(onCrash(crashed(name, defect)))),
  );

/**
 * One diagnostic pass: every check against a fresh context, all of them
 * answering even when some crash, plus the native checks for an Xcode or
 * Android project.
 */
const runChecks = Effect.fn("doctor.runChecks")(function* (options: DoctorOptions, cwd: string) {
  const { isAgent } = yield* Mode;
  const ctx = yield* makeDoctorContext(cwd);
  const apple = Boolean(
    options.xcodeProject ||
    options.xcodeTarget ||
    options.xcodeConfiguration ||
    options.appIdPrefix,
  );
  const android = Boolean(
    options.androidModule || options.androidPackage || options.androidFingerprint,
  );
  const detected =
    apple || android
      ? undefined
      : Option.getOrUndefined(yield* (yield* ProjectFiles).detectFramework(cwd))?.dep;
  const ios = apple || detected === "ios";
  const kotlin = android || detected === "android";
  // Without Xcode, init pulls the key into an env file as before, so keep checking it.
  const xcode = ios && (yield* (yield* HostCapability).xcode);

  const keys = (Object.keys(CHECKS) as CheckKey[])
    .filter((key) => key !== "hostExecution" || isAgent)
    // Native apps configure Clerk in Swift or Kotlin, not an env file.
    .filter((key) => !(xcode || kotlin) || (key !== "envVars" && key !== "jwtKey"));
  const results: CheckResult[] = yield* Effect.forEach(
    keys,
    (key) => guarded(CHECK_NAME[key], CHECKS[key](ctx), (r) => r),
    { concurrency: "unbounded" },
  );
  if (ios) {
    const native = yield* guarded(
      XCODE_CHECK_NAME,
      Effect.flatMap(ctx.profile, (profile) =>
        runIOSDoctorChecks(Option.getOrUndefined(profile), { ...options, root: cwd }),
      ),
      (result) => [result],
    );
    return [...results, ...native];
  }
  if (kotlin) {
    const native = yield* guarded(
      ANDROID_CHECK_NAME,
      Effect.flatMap(ctx.profile, (profile) =>
        runAndroidDoctorChecks(Option.getOrUndefined(profile), { ...options, root: cwd }),
      ),
      (result) => [result],
    );
    return [...results, ...native];
  }
  return results;
});

/**
 * The failure for a set of results that includes one. A crashed check is a
 * CLI bug, not a problem with the user's project, so both the message and the
 * code say so. After `--fix` this is decided from the verify pass alone.
 */
function failureFor(results: CheckResult[], findingsMessage: string): DoctorFailedError {
  const crashedCheck = results.some((r) => r.crashed);
  return new DoctorFailedError({
    message: crashedCheck
      ? "A doctor check crashed. This is a bug in the Clerk CLI, not your project; see the check marked as crashed above."
      : findingsMessage,
    crashed: crashedCheck,
  });
}

const printResults = Effect.fn("doctor.printResults")(function* (
  results: CheckResult[],
  options: DoctorOptions,
) {
  const log = yield* Log;
  for (const result of results) {
    if (!options.spotlight || result.status !== "pass") {
      yield* log.info(formatCheckResult(result, options.verbose ?? false));
    }
  }
  yield* log.blank;
});

/**
 * Offer each distinct fix for a non-passing result, then check again.
 * Returns the verify pass, or `None` when nothing was fixable.
 */
const autoFix = Effect.fn("doctor.autoFix")(function* (
  results: CheckResult[],
  options: DoctorOptions,
  cwd: string,
) {
  const output = yield* Output;
  const log = yield* Log;
  const prompts = yield* Prompts;

  const seen = new Set<string>();
  const fixable = results.filter((r) => {
    const label = r.fix?.label;
    if (r.status === "pass" || !label || seen.has(label)) return false;
    seen.add(label);
    return true;
  });
  if (fixable.length === 0) return Option.none<CheckResult[]>();

  yield* log.blank;
  yield* log.info(bold("Auto-fix"));
  yield* log.blank;

  for (const result of fixable) {
    const fix = result.fix;
    if (!fix) continue;
    const proceed = yield* prompts.confirm({
      message: `Fix "${result.name}"? (${fix.label})`,
      default: true,
    });
    if (!proceed) continue;

    const fixFailed = (error: unknown) =>
      log.info(`  ${red("✗")} Fix failed: ${failureMessage(error)}`);
    yield* fix.run.pipe(
      Effect.matchEffect({
        onSuccess: () => log.info(`  ${green("✓")} ${result.name} fixed`),
        onFailure: fixFailed,
      }),
      Effect.catchDefect(fixFailed),
    );
  }

  yield* output.bar;

  const verifyResults = yield* output.withSpinner("Verifying fixes...", runChecks(options, cwd));
  yield* printResults(verifyResults, { ...options, fix: false, spotlight: false });
  return Option.some(verifyResults);
});

/**
 * `clerk doctor` as an Effect program: run every check, report the results,
 * and with `--fix` offer the fixes and check again. Fails with
 * {@link DoctorFailedError} when any check failed.
 */
// Rejected before the diagnostics start, like init's own --app-id-prefix check.
const validateOptions = Effect.fnUntraced(function* (options: DoctorOptions | undefined) {
  if (options?.appIdPrefix != null && !/^[A-Z0-9]{10}$/.test(options.appIdPrefix.trim()))
    return yield* new UsageError({
      message: "--app-id-prefix must be the 10-character App ID Prefix from Apple Developer.",
    });
});

export const doctorProgram = Effect.fn("doctor")(
  function* (options: DoctorOptions = {}) {
    const output = yield* Output;
    const log = yield* Log;
    const { isHuman } = yield* Mode;
    const cwd = options.cwd ?? process.cwd();

    const results = yield* output.withSpinner("Running diagnostics...", runChecks(options, cwd));

    if (options.json) {
      const shown = options.spotlight ? results.filter((r) => r.status !== "pass") : results;
      yield* log.data(formatJson(shown));
    } else {
      yield* printResults(results, options);
    }

    if (options.fix && !options.json && isHuman) {
      const verified = yield* autoFix(results, options, cwd);
      if (Option.isSome(verified)) {
        if (verified.value.some((r) => r.status === "fail")) {
          return yield* failureFor(verified.value, "Some checks still failing after auto-fix");
        }
        return;
      }
    }

    if (results.some((r) => r.status === "fail")) {
      return yield* failureFor(results, "Doctor found issues with your Clerk integration");
    }
  },
  (program, options) =>
    Effect.andThen(
      validateOptions(options),
      Output.use((output) =>
        output.withGutter("Running diagnostics", program, {
          json: options?.json,
          outro: () => "All checks passing",
          // Failing checks leave the frame open for the error that lists them.
          leaveOpen: true,
        }),
      ),
    ),
);

/**
 * Commander action for `clerk doctor`.
 */
export async function doctor(options: DoctorOptions = {}): Promise<void> {
  await runCliEffect(doctorProgram(options), MainLayer);
}
