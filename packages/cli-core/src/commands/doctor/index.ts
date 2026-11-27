import type { Program } from "../../cli-program.ts";
import { isAgent, isHuman } from "../../startup/mode.ts";
import { bold, green, red } from "../../startup/color.ts";
import { log } from "../../lib/log.ts";
import { CliError, ERROR_CODE, errorMessage, throwUsageError } from "../../lib/errors.ts";
import { intro, outro, bar, withSpinner } from "../../lib/spinner.ts";
import { createDoctorContext } from "./context.ts";
import {
  checkLoggedIn,
  checkHostExecution,
  checkTokenValid,
  checkProjectLinked,
  checkLinkedAppExists,
  checkInstances,
  checkEnvVars,
  checkJwtKey,
  checkConfigFile,
  checkShellCompletion,
  checkCliVersion,
} from "./checks.ts";
import { checkMcp } from "./check-mcp.ts";
import { runIOSDoctorChecks } from "./ios.ts";
import { runAndroidDoctorChecks } from "./android.ts";
import { canSetUpXcode } from "../init/ios/coordinator.ts";
import { detectFramework } from "../../lib/framework.ts";
import { formatCheckResult, formatJson } from "./format.ts";
import {
  CHECK_NAME,
  type CheckFn,
  type CheckKey,
  type CheckResult,
  type DoctorContext,
  type DoctorOptions,
} from "./types.ts";

/**
 * Every check, keyed by its entry in {@link CHECK_NAME} so the compiler rejects
 * a missing one — before this, a check that was exported but never listed
 * simply did not run, and nothing said so. Listed in the order they run; that
 * order is read from here, not from `CHECK_NAME`. `hostExecution` leads
 * because it runs first under an agent and not at all for a human.
 */
const CHECKS = {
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
} satisfies Record<CheckKey, CheckFn>;

/**
 * Each check paired with the name to report it under if it throws. A check
 * names its own results from the same `CHECK_NAME` entry, so the two agree.
 */
function getChecks(native: boolean): { name: string; run: CheckFn }[] {
  return (
    (Object.keys(CHECKS) as CheckKey[])
      .filter((key) => key !== "hostExecution" || isAgent())
      // Native apps configure Clerk in Swift or Kotlin, not an env file.
      .filter((key) => !native || (key !== "envVars" && key !== "jwtKey"))
      .map((key) => ({ name: CHECK_NAME[key], run: CHECKS[key] }))
  );
}

/**
 * A crash is a bug in the CLI, not a finding about the user's project, so it
 * says which check broke instead of reporting an anonymous failure the person
 * cannot act on. It still counts as a failing result: the check was asked a
 * question and has no answer, and treating that as a pass would hide the one
 * case where doctor itself is broken.
 */
async function runChecks(ctx: DoctorContext, options: DoctorOptions): Promise<CheckResult[]> {
  const apple = Boolean(
    options.xcodeProject ||
    options.xcodeTarget ||
    options.xcodeConfiguration ||
    options.appIdPrefix,
  );
  const android = Boolean(
    options.androidModule || options.androidPackage || options.androidFingerprint,
  );
  const detected = apple || android ? undefined : (await detectFramework(process.cwd()))?.dep;
  const ios = apple || detected === "ios";
  const kotlin = android || detected === "android";
  const results = await Promise.all(
    // Without Xcode, init pulls the key into an env file as before, so keep checking it.
    getChecks((ios && canSetUpXcode()) || kotlin).map(async ({ name, run }) => {
      try {
        return await run(ctx);
      } catch (error) {
        return {
          name,
          status: "fail" as const,
          message: `${name} check crashed: ${errorMessage(error)}`,
          crashed: true as const,
        };
      }
    }),
  );
  if (ios) return [...results, ...(await runIOSDoctorChecks(ctx, options))];
  if (kotlin) return [...results, ...(await runAndroidDoctorChecks(ctx, options))];
  return results;
}

/**
 * The error for a set of results that includes a failure. A crashed check is a
 * CLI bug, not a problem with the user's project, so both the message and the
 * code say so. After `--fix` this is decided from the verify pass alone.
 */
function failureFor(results: CheckResult[], findingsMessage: string): CliError {
  const crashed = results.some((r) => r.crashed);
  return new CliError(
    crashed
      ? "A doctor check crashed. This is a bug in the Clerk CLI, not your project; see the check marked as crashed above."
      : findingsMessage,
    { code: crashed ? ERROR_CODE.DOCTOR_CHECK_CRASHED : ERROR_CODE.DOCTOR_FAILED },
  );
}

function printResults(results: CheckResult[], options: DoctorOptions): void {
  for (const result of results) {
    if (!options.spotlight || result.status !== "pass") {
      log.info(formatCheckResult(result, options.verbose ?? false));
    }
  }
  log.blank();
}

export async function doctor(options: DoctorOptions = {}): Promise<void> {
  if (options.appIdPrefix != null && !/^[A-Z0-9]{10}$/.test(options.appIdPrefix.trim())) {
    throwUsageError("--app-id-prefix must be the 10-character App ID Prefix from Apple Developer.");
  }
  if (!options.json) {
    intro("Running diagnostics");
  }

  const ctx = createDoctorContext();
  const allResults = await withSpinner("Running diagnostics...", async () =>
    runChecks(ctx, options),
  );

  if (!options.json) {
    printResults(allResults, options);
  }

  if (options.json) {
    const output = options.spotlight ? allResults.filter((r) => r.status !== "pass") : allResults;
    log.data(formatJson(output));
  }

  if (options.fix && !options.json && isHuman()) {
    const fixable = allResults.filter((r) => r.status !== "pass" && r.fix);

    const seen = new Set<string>();
    const uniqueFixable = fixable.filter((r) => {
      const label = r.fix?.label;
      if (!label || seen.has(label)) return false;
      seen.add(label);
      return true;
    });

    if (uniqueFixable.length > 0) {
      log.blank();
      log.info(bold("Auto-fix"));
      log.blank();

      const { confirm } = await import("../../lib/prompts.ts");

      for (const result of uniqueFixable) {
        const fix = result.fix;
        if (!fix) continue;
        const proceed = await confirm({
          message: `Fix "${result.name}"? (${fix.label})`,
          default: true,
        });

        if (proceed) {
          try {
            await fix.run();
            log.info(`  ${green("✓")} ${result.name} fixed`);
          } catch (error) {
            log.info(`  ${red("✗")} Fix failed: ${errorMessage(error)}`);
          }
        }
      }

      bar();

      const verifyCtx = createDoctorContext();
      const verifyResults = await withSpinner("Verifying fixes...", async () =>
        runChecks(verifyCtx, options),
      );
      printResults(verifyResults, { ...options, fix: false, spotlight: false });

      const hasVerifyFailure = verifyResults.some((r) => r.status === "fail");
      if (hasVerifyFailure) {
        throw failureFor(verifyResults, "Some checks still failing after auto-fix");
      }
      await outro("All checks passing");
      return;
    }
  }

  const hasFailure = allResults.some((r) => r.status === "fail");
  if (hasFailure) {
    throw failureFor(allResults, "Doctor found issues with your Clerk integration");
  }
  await outro("All checks passing");
}

export function registerDoctor(program: Program): void {
  program
    .command("doctor")
    .description("Check your project's Clerk integration health")
    .option("--verbose", "Show detailed output for each check")
    .option("--json", "Output results as JSON")
    .option("--spotlight", "Only show warnings and failures")
    .option("--fix", "Attempt to auto-fix issues")
    .option("--xcode-project <path>", "Xcode project or workspace to check")
    .option("--xcode-target <name-or-id>", "Xcode app target to check, by name or ID")
    .option("--xcode-configuration <name>", "Xcode build configuration to check")
    .option(
      "--app-id-prefix <prefix>",
      "Apple App ID Prefix to check the native registration against, such as a legacy prefix",
    )
    .option(
      "--android-module <path>",
      "Android application module to check, relative to the project",
    )
    .option(
      "--android-package <id>",
      "Installed applicationId to check, including any variant suffix",
    )
    .option(
      "--android-fingerprint <sha256...>",
      "SHA-256 signing certificate fingerprints to check against the registration",
    )
    .setExamples([
      { command: "clerk doctor", description: "Run all health checks" },
      { command: "clerk doctor --verbose", description: "Show detailed output for each check" },
      { command: "clerk doctor --json", description: "Output results as machine-readable JSON" },
      { command: "clerk doctor --fix", description: "Auto-fix detected issues" },
      { command: "clerk doctor --spotlight", description: "Only show warnings and failures" },
    ])
    .action(doctor);
}
