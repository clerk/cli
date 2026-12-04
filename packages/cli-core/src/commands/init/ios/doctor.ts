import { Effect, Option } from "effect";
import { failureMessage } from "../../../lib/errors.ts";
import { auditIOSNativeAppleHealth } from "./native-apple.ts";
import {
  hasCapabilities,
  personalTeamConflictNote,
  personalTeamConflicts,
  planAllCapabilities,
  readEntitlements,
} from "./capabilities.ts";
import { auditProduction } from "./production.ts";
import { sdkLinked } from "./sdk.ts";
import { discoverRemote, describeIdentity } from "./identity.ts";
import { auditRemote } from "./remote.ts";
import { resolvedSDKHealth, type Check } from "./sdk-health.ts";
import { signedByPersonalTeam } from "./teams.ts";
import { parse } from "./types.ts";
import { Xcode } from "./xcode.ts";
import { describePreview, prepareSetup, type SetupOptions } from "./workflow.ts";

export const doctor = Effect.fn("ios.doctor")(function* (options: SetupOptions) {
  // Diagnosis is GET-only and does not require opting into provider activation.
  const preview = yield* prepareSetup({
    ...options,
    remote: undefined,
    resolvePackages: false,
    capabilities: false,
    signInWithApple: false,
    checkAppleConnection: false,
  });
  const discovery = options.remote
    ? yield* discoverRemote(options.remote, preview.inspection)
    : undefined;
  preview.discovery = discovery;
  if (discovery?.context) preview.remote = yield* auditRemote(discovery.context);
  const sdk = preview.sdk;
  const checks: Check[] = [
    {
      name: "Xcode configuration coverage",
      status: preview.inspection.uncheckedConfigurations.length ? "warn" : "pass",
      message: `Inspected ${preview.inspection.contexts.map((context) => context.selection.configuration).join(", ")}; unchecked configurations: ${preview.inspection.uncheckedConfigurations.join(", ") || "none"}. Other platforms and app builds remain unverified.`,
    },
    {
      name: "SDK project linkage",
      status: sdk.type === "skip" && sdkLinked(sdk) ? "pass" : "warn",
      message: sdk.type === "skip" ? sdk.skipReason : "Requested SDK products need installation.",
    },
    preview.sdkCheck.status === "fail"
      ? preview.sdkCheck
      : ((yield* resolvedSDKHealth(preview.inspection.input)) ?? preview.sdkCheck),
    {
      name: "Native registration",
      status: preview.remote && !preview.remote.actions.length ? "pass" : "warn",
      message: preview.remote
        ? preview.remote.actions.join(", ") ||
          "Confirmed identity is registered and Native API is enabled."
        : "No confirmed native identity was supplied.",
    },
  ];
  if (discovery)
    checks.push(
      {
        name: "Native API",
        status: discovery.nativeEnabled ? "pass" : "warn",
        message: discovery.nativeEnabled ? "Native API is enabled." : "Native API is disabled.",
      },
      {
        name: "Native identity",
        status: discovery.issues.length ? "warn" : "pass",
        message:
          discovery.issues.join(" ") ||
          `Bundle ID from ${discovery.bundleSource}; App ID Prefix from ${discovery.prefixSource}.`,
      },
      ...(discovery.prefixMismatch
        ? [
            {
              name: "App ID Prefix",
              status: "warn" as const,
              message: discovery.prefixMismatch.message,
              remedy: discovery.prefixMismatch.remedy,
            },
          ]
        : []),
    );
  // The same rule as setup: a Personal Team gets no Sign in with Apple, and no Associated Domain on macOS.
  const personalTeam = signedByPersonalTeam(
    preview.inspection,
    (yield* (yield* Xcode).defaults).teams,
  );
  const mac = preview.inspection.input.selection.sdk === "macosx";
  if (personalTeam)
    checks.push({
      name: "Personal Team",
      status: "warn",
      // Doctor changes nothing, so it says what's unavailable rather than what setup left out.
      message: mac
        ? "This app is signed by a Personal Team, which can't use Sign in with Apple, or Associated Domains for passkeys and password AutoFill on a Mac."
        : "This app is signed by a Personal Team, which can't use Sign in with Apple.",
    });
  // Setup never removes entitlements, so one the team can't sign can still be there.
  if (personalTeam)
    for (const context of preview.inspection.contexts) {
      const conflicts = yield* readEntitlements(context).pipe(
        Effect.flatMap((source) =>
          source === undefined
            ? Effect.succeed([])
            : parse(() => personalTeamConflicts(source, mac)),
        ),
        Effect.option,
      );
      if (Option.isSome(conflicts) && conflicts.value.length)
        checks.push({
          name: `Personal Team entitlements: ${context.selection.configuration}`,
          status: "warn",
          message: personalTeamConflictNote(
            context.settings.CODE_SIGN_ENTITLEMENTS!.trim(),
            conflicts.value,
          ),
        });
    }
  const capabilities = yield* planAllCapabilities(
    preview.inspection,
    preview.inspection.document.source,
    discovery?.instance.frontendHost,
    false,
    !(personalTeam && mac),
  );
  for (const context of capabilities.contexts)
    checks.push({
      name: `Capabilities: ${context.scope}`,
      status: context.status === "satisfied" ? "pass" : "warn",
      message:
        context.reason ??
        (context.status === "planned"
          ? `Local capability changes are still needed for ${context.configuration}.`
          : `${context.configuration} capability settings are present; signing remains unverified.`),
    });
  if (discovery?.bundleIdentifier) {
    const health = yield* auditIOSNativeAppleHealth({
      ...discovery.instance,
      bundleIdentifier: discovery.bundleIdentifier,
      platform: preview.inspection.input.selection.sdk === "macosx" ? "macos" : "ios",
    }).pipe(Effect.option);
    if (Option.isNone(health))
      checks.push({
        name: "Native Apple connection",
        status: "warn",
        message:
          "Apple provider settings could not be read. Review them in Clerk; no settings were changed.",
      });
    else {
      const { runtime } = health.value;
      const required = !personalTeam && (options.signInWithApple || runtime.current?.enabled);
      checks.push({
        name: "Native Apple connection",
        status:
          runtime.status === "satisfied" || (runtime.current?.enabled === false && !required)
            ? "pass"
            : "warn",
        message:
          runtime.status === "satisfied"
            ? "Native Apple sign-in is enabled for the confirmed Bundle ID."
            : runtime.current?.enabled === false && !required
              ? "Apple sign-in is disabled; no Apple entitlement is required by this connection."
              : runtime.blockers.map((blocker) => blocker.message).join("; ") ||
                "Native Apple sign-in still needs configuration in Clerk.",
      });
      if (required)
        for (const context of preview.inspection.contexts) {
          let status: Check["status"] = "fail";
          let message = `Apple sign-in is requested or enabled in Clerk, but ${context.selection.configuration} has no Apple entitlement.`;
          const entitled = yield* readEntitlements(context).pipe(
            Effect.flatMap((source) =>
              source === undefined
                ? Effect.succeed(false)
                : parse(() => hasCapabilities(source, undefined, true)),
            ),
            Effect.option,
          );
          if (Option.isNone(entitled)) {
            status = "warn";
            message = `The ${context.selection.configuration} Apple entitlement file could not be verified; inspect it in Xcode.`;
          } else if (entitled.value) {
            status = "pass";
            message = `${context.selection.configuration} has the Apple entitlement. Provisioning and sign-in remain unverified.`;
          }
          checks.push({
            name: `Apple entitlement: ${context.selection.configuration}`,
            status,
            message,
          });
        }
    }
  } else
    checks.push({
      name: "Native Apple connection",
      status: "warn",
      message:
        "Supply the Clerk application and confirmed native identity to check provider settings.",
    });
  if (options.remote) {
    // A prefix Clerk or the user confirmed for development is the app's; a signing-team guess
    // isn't, and neither is a registration that no longer matches the signing team. A Mac App
    // ID always uses the signing team, so for a Mac mismatch production is checked against it.
    const mismatch = discovery?.prefixMismatch;
    const confirmedPrefix = mismatch
      ? mismatch.macOS
        ? mismatch.signingTeam
        : undefined
      : discovery &&
          ["explicit", "confirmed", "clerk-registration"].includes(discovery.prefixSource)
        ? discovery.appIdPrefix
        : undefined;
    checks.push(
      ...(yield* auditProduction(preview.inspection, {
        applicationId: options.remote.applicationId,
        appIdPrefix: confirmedPrefix,
        configurationSelected: options.configuration != null,
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed<Check[]>([
            {
              name: "Production instance",
              status: "warn",
              message: `Production readiness could not be checked: ${failureMessage(error)}`,
              remedy:
                "Rerun clerk doctor. If it keeps failing, check the production instance in the Clerk Dashboard.",
            },
          ]),
        ),
      )),
    );
  }
  return {
    ...describePreview(preview),
    identity: discovery ? describeIdentity(discovery) : undefined,
    status: checks.some((check) => check.status === "fail") ? "failed" : "needs-verification",
    appIntegrationComplete: false,
    checks,
  };
});
