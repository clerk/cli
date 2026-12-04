import { Effect, Result } from "effect";
import { doctor } from "../init/ios/doctor.ts";
import { CLERK_SWIFT_MINIMUM_VERSION } from "../init/ios/coordinator.ts";
import { Xcode } from "../init/ios/xcode.ts";
import { HostCapability } from "../../lib/host-execution.ts";
import { failureMessage } from "../../lib/errors.ts";
import type { ResolvedProfile } from "../../lib/config.ts";
import type { CheckResult, DoctorOptions } from "./types.ts";

const NAME = "Xcode project";

/** Read-only checks for a native Apple app: Xcode project, packages, capabilities, registration. */
export const runIOSDoctorChecks = Effect.fn("doctor.ios")(function* (
  profile: ResolvedProfile | undefined,
  options: Pick<
    DoctorOptions,
    "xcodeProject" | "xcodeTarget" | "xcodeConfiguration" | "appIdPrefix"
  > & {
    root?: string;
  },
) {
  // Same rule as init: without a usable Xcode, init took the manual (env file) path.
  if (!(yield* (yield* HostCapability).xcode))
    return [
      {
        name: NAME,
        status: "warn",
        message: "Checking an Xcode project needs Xcode on macOS.",
        remedy: "Run clerk doctor on a Mac with Xcode installed.",
      },
    ] satisfies CheckResult[];
  const setup = {
    root: options.root ?? process.cwd(),
    project: options.xcodeProject,
    target: options.xcodeTarget,
    configuration: options.xcodeConfiguration,
    products: "core" as const,
    minimumVersion: CLERK_SWIFT_MINIMUM_VERSION,
    inspectOnly: true,
    remote: profile
      ? { applicationId: profile.profile.appId, appIdPrefix: options.appIdPrefix?.trim() }
      : undefined,
  };
  let remoteError: unknown;
  const report = yield* doctor(setup).pipe(
    Effect.catch((error) => {
      if (!setup.remote) return Effect.fail(error);
      // Keep the local checks when Clerk can't be reached or the account lacks access.
      remoteError = error;
      return doctor({ ...setup, remote: undefined });
    }),
    Effect.result,
  );
  if (Result.isFailure(report))
    return [
      {
        name: NAME,
        status: "fail",
        message: `The Xcode project could not be inspected: ${failureMessage(report.failure)}`,
        remedy:
          "Run from the folder with your .xcodeproj, or pass --xcode-project and --xcode-target.",
      },
    ] satisfies CheckResult[];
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
}, Effect.provide(Xcode.layer));
