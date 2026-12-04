import { Effect, Result } from "effect";
import { doctor } from "../init/android/doctor.ts";
import { CLERK_ANDROID_MINIMUM_VERSION } from "../init/android/sdk.ts";
import { ANDROID_QUICKSTART } from "../init/android/types.ts";
import { failureMessage } from "../../lib/errors.ts";
import type { ResolvedProfile } from "../../lib/config.ts";
import type { CheckResult, DoctorOptions } from "./types.ts";

const NAME = "Android project";

/** Read-only checks for a native Android app: Gradle module, manifest, initialization, registration. */
export const runAndroidDoctorChecks = Effect.fn("doctor.android")(function* (
  profile: ResolvedProfile | undefined,
  options: Pick<DoctorOptions, "androidModule" | "androidPackage" | "androidFingerprint"> & {
    root?: string;
  },
) {
  const setup = {
    root: options.root ?? process.cwd(),
    module: options.androidModule,
    applicationId: options.androidPackage,
    fingerprints: options.androidFingerprint,
    sdk: "core" as const,
    minimumVersion: CLERK_ANDROID_MINIMUM_VERSION,
    inspectOnly: true,
    remote: profile ? { applicationId: profile.profile.appId } : undefined,
  };
  let remoteError: unknown;
  const report = yield* doctor(setup).pipe(
    Effect.catch((error) => {
      // A layout the engine won't read fails the same way without Clerk.
      if (!setup.remote || error._tag === "AndroidUnsupportedLayoutError")
        return Effect.fail(error);
      // Keep the local checks when Clerk can't be reached or the account lacks access.
      remoteError = error;
      return doctor({ ...setup, remote: undefined });
    }),
    Effect.result,
  );
  if (Result.isFailure(report)) {
    const error = report.failure;
    // A layout the engine won't read says what is wrong itself, and another module wouldn't
    // change it; the module remedy is for a project that couldn't be found or selected.
    if (error._tag === "AndroidUnsupportedLayoutError")
      return [
        {
          name: NAME,
          status: "fail",
          message: `The Android project has a layout clerk doesn't inspect: ${error.reason}`,
          remedy: `Fix what the message names and rerun clerk doctor, or run clerk init, which falls back to the manual setup steps for this layout (${ANDROID_QUICKSTART}).`,
        },
      ] satisfies CheckResult[];
    return [
      {
        name: NAME,
        status: "fail",
        message: `The Android project could not be inspected: ${failureMessage(error)}`,
        remedy:
          "Run from the project root, or pass --android-module (and --android-package when the applicationId isn't a plain literal).",
      },
    ] satisfies CheckResult[];
  }
  const results: CheckResult[] = report.success.checks.map((check) => ({
    ...check,
    remedy:
      check.status === "pass"
        ? undefined
        : (check.remedy ?? "Run clerk init to complete the remaining setup."),
  }));
  if (remoteError)
    results.push({
      name: "Clerk native settings",
      status: "warn",
      message: `Clerk settings could not be checked: ${failureMessage(remoteError)}`,
      remedy: "Check your Clerk login and application access, then rerun clerk doctor.",
    });
  return results;
});
