import { Cause, Effect, Option } from "effect";
import { ERROR_CODE } from "../../../startup/errors.ts";
import {
  IOSIdentityRequiredError,
  IOSPublishableKeyMismatchError,
  IOSSelectionRequiredError,
  IOSSetupError,
  UsageError,
  UserAbortError,
} from "../../../lib/errors.ts";
import { Log } from "../../../lib/log.ts";
import { answeredByYes, Prompts } from "../../../lib/prompts.ts";
import { Telemetry } from "../../../lib/telemetry.ts";
import { Output } from "../../../lib/ui.ts";
import { stopNativeProgress, withNativeProgress, withNativeSpinner } from "../native/progress.ts";
import {
  applicationRequired as nativeApplicationRequired,
  setupInterrupted,
  type StarterProjectSummary,
} from "../native/status.ts";
import { isUnchangedStarter } from "./starter.ts";
import { planAppleSetup } from "./plan.ts";
import { sdkLinked } from "./sdk.ts";
import { parse } from "./types.ts";
import { signedByPersonalTeam } from "./teams.ts";
import { inspectSelectedProject, Xcode } from "./xcode.ts";
import type { IdentityPrompt } from "./identity.ts";
import { profileLabel } from "../../../startup/config.ts";
import {
  checkConfiguredKeys,
  describeMismatch,
  type ConfiguredKeyCheck,
  type LinkedApplication,
  type RetryCommand,
} from "./configured-key.ts";
import {
  applySetup,
  describePreview,
  prepareSetup,
  type ApplyResult,
  type SetupOptions,
  type SetupPreview,
} from "./workflow.ts";

// Tested recipe baseline. Xcode resolves the newest compatible release in this major.
export const CLERK_SWIFT_MINIMUM_VERSION = "1.5.8";
export const SWIFT_QUICKSTART = "https://clerk.com/docs/ios/getting-started/quickstart";

export function setupNextSteps(
  result: ApplyResult,
  starter?: StarterProjectSummary & { personalTeam: boolean },
): string[] {
  const initialized = result.handoff.completed.some((item) => item.id === "initialize-clerk");
  if (starter && initialized)
    return [
      `Open ${starter.projectName}/${starter.projectName}.xcodeproj in Xcode.`,
      starter.platform === "ios"
        ? "Choose an iPhone simulator and press Run, then test your sign-in flow."
        : "Press Run, then test your sign-in flow.",
      ...(starter.personalTeam
        ? [
            starter.platform === "ios"
              ? "To run on a real device or enable Sign in with Apple, join the Apple Developer Program and choose that team in Xcode."
              : "To use passkeys, password AutoFill, or Sign in with Apple, join the Apple Developer Program, choose that team in Xcode, and run clerk init again.",
          ]
        : []),
      `Quickstart: ${SWIFT_QUICKSTART}`,
    ];
  return [
    initialized
      ? "Build your app and test your sign-in flow."
      : "Initialize Clerk and connect your sign-in flow using the quickstart, then build and test.",
    `Quickstart: ${SWIFT_QUICKSTART}`,
  ];
}

export const printSetupPreview = Effect.fn("ios.printSetupPreview")(function* (
  preview: SetupPreview,
) {
  const log = yield* Log;
  const { selection } = preview.inspection.input;
  yield* log.info(
    `\nSet up ${selection.targetName} (${preview.inspection.contexts.map((c) => c.selection.configuration).join(", ")})`,
  );
  const xcodeNote = yield* (yield* Xcode).nonDefaultNote;
  if (xcodeNote) yield* log.info(`  ${xcodeNote}`);
  for (const action of preview.local.actions) {
    if (action.type === "skip") {
      if (!sdkLinked(action)) yield* log.warn(action.skipReason);
    } else yield* log.info(`  ${action.type === "create" ? "Create" : "Update"} ${action.path}`);
  }
  if (preview.remote) {
    yield* log.info(`  Clerk app: ${preview.remote.context.applicationId}`);
    yield* log.info(
      `  Native identity: ${preview.remote.context.appIdPrefix}.${preview.remote.context.bundleIdentifier}${preview.discovery?.prefixSource === "signing-team" ? " (App ID Prefix from the signing team; pass --app-id-prefix to change it)" : ""}`,
    );
    if (preview.remote.actions.includes("register-application"))
      yield* log.info("  Register the native app in Clerk");
    if (preview.remote.actions.includes("enable-native-api"))
      yield* log.info("  Enable Native API");
  }
  for (const warning of preview.discovery?.warnings ?? []) yield* log.warn(warning);
  if (preview.appleRequested) yield* log.info("  Configure native Sign in with Apple");
  if (preview.appleWarning) yield* log.warn(preview.appleWarning);
  if (preview.personalTeamNote) yield* log.warn(preview.personalTeamNote);
  for (const note of preview.personalTeamConflicts) yield* log.warn(note);
  if (preview.dirtyFiles.length) yield* log.info("  Existing edits will be preserved in backups.");
  if (preview.capabilities?.status === "manual")
    yield* log.warn(preview.capabilities.reason ?? "Some capabilities need manual setup.");
  if (preview.inspection.uncheckedConfigurations.length)
    yield* log.warn(
      `Other configurations need review: ${preview.inspection.uncheckedConfigurations.join(", ")}`,
    );
  if (!preview.starter?.tasks.length)
    yield* log.info("  Swift integration remains: initialize Clerk and connect your sign-in flow.");
});

export const printSetupResult = Effect.fn("ios.printSetupResult")(function* (
  result: ApplyResult,
  starter?: StarterProjectSummary & { personalTeam: boolean },
) {
  const log = yield* Log;
  if (result.message) yield* log.warn(result.message);
  const completed = result.handoff.completed;
  const summary = [
    completed.some((item) => item.id === "sdk-linkage") && "SDK linked",
    result.packages === "resolved" && "packages downloaded",
    result.capabilities.status === "configured" && "capabilities configured",
    result.remote === "verified" && "native registration verified",
    result.apple === "verified" && "Apple sign-in configured",
    completed.some((item) => item.id === "initialize-clerk") && "starter initialized",
  ].filter(Boolean);
  if (summary.length) yield* log.success(summary.join(" · "));
  for (const item of result.handoff.remaining) yield* log.warn(item.detail);
  if (result.recovery?.needsReview.length)
    yield* log.warn(`Review interrupted edits: ${result.recovery.needsReview.join(", ")}`);
  yield* log.info("\nNext steps:");
  for (const step of setupNextSteps(result, starter)) yield* log.info(`  • ${step}`);
});

/** Says, before setup is confirmed, what the app's publishable key check found when it needs attention. */
const printConfiguredKeyNotes = Effect.fn("ios.printConfiguredKeyNotes")(function* (
  checks: ConfiguredKeyCheck[],
  linked: LinkedApplication,
  /** The configuration setup runs against development first: Debug, or `--xcode-configuration`. */
  primary: string,
) {
  const log = yield* Log;
  const current = profileLabel(linked);
  // One line per reason, so Debug and Release sharing one unreadable call print it once.
  const unverified = new Map<string, string[]>();
  for (const check of checks)
    if (check.status === "unverified")
      unverified.set(check.reason, [...(unverified.get(check.reason) ?? []), check.configuration]);
  for (const [reason, configurations] of unverified)
    yield* log.info(
      `  Publishable key not checked against ${current} (${configurations.join(", ")}): ${reason}.`,
    );
  // Release builds usually use production, so only the primary configuration is called out.
  const first = checks.find((check) => check.configuration === primary);
  if (first?.status === "verified" && first.instance === "production")
    yield* log.warn(
      `${first.configuration} passes Clerk.configure ${current}'s production publishable key (from ${first.source}), so it signs in against production; clerk init sets up the development instance.`,
    );
});

/** The `application-required` status, naming the Xcode project setup configures. */
export function applicationRequired(
  command = "clerk init --app <app_id> --json",
  starter?: StarterProjectSummary,
) {
  return nativeApplicationRequired(command, "Xcode project", starter);
}

/** The Apple-specific `clerk init` options, by the names the command spec gives them. */
export interface AppleInitOptions {
  root: string;
  agent: boolean;
  yes?: boolean;
  json?: boolean;
  dryRun?: boolean;
  xcodeProject?: string;
  xcodeTarget?: string;
  xcodeConfiguration?: string;
  appleSdk?: "core" | "ui";
  bundleId?: string;
  appIdPrefix?: string;
  signInWithApple?: boolean;
  prebuiltAuthUi?: boolean;
  /** The app `clerk init --starter` just created, which needs no confirmation before setup. */
  starterProject?: StarterProjectSummary;
  /** The link `applicationId` came from, for naming it when the app's key belongs elsewhere. */
  link?: Omit<LinkedApplication, "appId">;
  /** The `clerk init` to suggest after a publishable key mismatch, carrying this run's setup options. */
  retryCommand?: RetryCommand;
}

export type { StarterProjectSummary } from "../native/status.ts";
export { setupInterrupted } from "../native/status.ts";

/** Asks for the Bundle ID or App ID Prefix, offering the signing team's prefix when there is one. */
const identityPrompt =
  (prompts: Prompts["Service"]): IdentityPrompt =>
  (field, message, suggestion) =>
    Effect.gen(function* () {
      if (
        suggestion &&
        (yield* prompts.select({
          message,
          choices: [
            { name: `${suggestion} (signing team)`, value: true },
            { name: "Enter a different App ID Prefix", value: false },
          ],
        }))
      )
        return suggestion;
      return (yield* prompts.text({
        message: suggestion
          ? "Enter the 10-character App ID Prefix from Apple Developer:"
          : message,
        validate: (value) =>
          field === "appIdPrefix"
            ? /^[A-Z0-9]{10}$/.test(value?.trim() ?? "")
              ? undefined
              : "Enter the 10-character App ID Prefix from Apple Developer."
            : /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(value ?? "")
              ? undefined
              : "Enter the final Bundle ID.",
      })).trim();
    });

/**
 * Sets up an existing Xcode app. `applicationId` is the app `clerk init` already
 * linked; a dry run passes none and never authenticates or reads remote state.
 */
const setUpApple = Effect.fn("ios.appleInit")(function* (
  options: AppleInitOptions,
  applicationId: string | undefined,
  report: (status: object, indent?: number) => Effect.Effect<void, never, Log>,
  linked: LinkedApplication | undefined,
  retryCommand: RetryCommand,
) {
  const log = yield* Log;
  const output = yield* Output;
  const prompts = yield* Prompts;
  const telemetry = yield* Telemetry;
  yield* stopNativeProgress;
  const json = options.json === true;
  // As elsewhere in init, agent mode implies --yes.
  const interactive = !options.agent && !options.yes;
  const setup: SetupOptions = {
    root: options.root,
    project: options.xcodeProject,
    target: options.xcodeTarget,
    configuration: options.xcodeConfiguration,
    minimumVersion: CLERK_SWIFT_MINIMUM_VERSION,
    products: options.appleSdk ?? "ui",
    capabilities: true,
    signInWithApple: options.signInWithApple,
    signInUI: options.prebuiltAuthUi,
    resolvePackages: !options.dryRun,
    inspectOnly: options.dryRun,
    checkAppleConnection: !options.dryRun,
    chooseApp:
      interactive && !options.dryRun
        ? (choices) =>
            prompts.select({
              message: "Which app would you like to set up?",
              choices: choices.map((choice) => ({
                name: `${choice.targetName} (${choice.project})`,
                value: choice,
              })),
            })
        : undefined,
    progress: (message) => log.info(message),
  };
  yield* telemetry.setStage("ios_inspect");
  if (!applicationId) {
    const preview = yield* prepareSetup({ ...setup, capabilities: false, signInWithApple: false });
    // Capabilities and Apple setup need the chosen application, so a dry run says they're deferred.
    const deferred = `its capabilities${options.signInWithApple ? " and native Sign in with Apple" : ""}`;
    if (json)
      yield* log.data(
        JSON.stringify(
          {
            mode: "read-only",
            ...describePreview(preview),
            ...(options.signInWithApple
              ? { apple: "Requested; planned once a Clerk application is chosen" }
              : {}),
          },
          null,
          2,
        ),
      );
    else {
      yield* printSetupPreview(preview);
      yield* log.info(`Run clerk init to choose a Clerk application and configure ${deferred}.`);
      yield* output.outro("Inspection complete; no setup applied");
    }
    return;
  }
  const inspection = yield* withNativeSpinner(
    "Inspecting Xcode project...",
    inspectSelectedProject(setup),
  );
  yield* stopNativeProgress;
  setup.inspection = inspection;
  const starter = yield* isUnchangedStarter(inspection);
  // Before setup's prompts and changes: an app built against another application would
  // otherwise be registered on the linked one. A new or unchanged starter gets the linked
  // application's key from setup itself, so it has nothing to check.
  const configuredKeys =
    linked && !options.starterProject && !starter
      ? yield* checkConfiguredKeys(inspection, linked, retryCommand)
      : undefined;
  // The signing team decides what the app can use, on every run. A Personal Team can't use Sign
  // in with Apple, and a Mac app has no simulator to fall back to, so it also can't keep
  // Associated Domains. Xcode's account list says which teams are Personal Teams.
  const personalTeam = signedByPersonalTeam(inspection, (yield* (yield* Xcode).defaults).teams);
  if (personalTeam) {
    if (options.signInWithApple)
      return yield* new UsageError({
        message:
          "Sign in with Apple needs a paid Apple Developer Program team, and this app is signed by a Personal Team. Choose a paid team in Xcode, or drop --sign-in-with-apple.",
      });
    setup.signInWithApple = false;
    setup.personalTeam = true;
  }
  let installedProducts: "core" | "ui" | undefined;
  if (!options.appleSdk && !options.prebuiltAuthUi) {
    for (const products of ["ui", "core"] as const) {
      const action = (yield* parse(() => planAppleSetup({ ...inspection.input, products })))
        .actions[0];
      if (action?.type === "skip" && sdkLinked(action)) {
        installedProducts = products;
        setup.products = products;
        break;
      }
    }
  }
  // A new starter has no screens of its own yet, so its sign-in screen defaults to on: --yes
  // takes that default as the prompt below offers it. ClerkKit alone has no sign-in screen, and
  // an agent still needs the user to ask for UI changes (see the handoff).
  if (
    options.starterProject &&
    starter &&
    !interactive &&
    !options.agent &&
    options.prebuiltAuthUi == null &&
    setup.products === "ui"
  )
    setup.signInUI = true;
  if (interactive) {
    yield* log.success(
      `Found ${inspection.input.selection.sdk === "macosx" ? "macOS" : "iOS"} app: ${inspection.input.selection.targetName}`,
    );
    // `--prebuilt-auth-ui` needs ClerkKitUI, so it settles the products as `--apple-sdk ui` would.
    if (!options.prebuiltAuthUi && !installedProducts && !starter)
      setup.products = yield* prompts.select({
        message: "Which Clerk SDK products should this app use?",
        choices: [
          { name: "ClerkKit + ClerkKitUI (prebuilt authentication UI)", value: "ui" as const },
          { name: "ClerkKit (custom authentication UI)", value: "core" as const },
        ],
        answeredBy: { flag: "--apple-sdk", value: Option.fromNullishOr(options.appleSdk) },
      });
    if (starter && setup.products === "ui")
      setup.signInUI = yield* prompts.confirm({
        message: "Add Clerk’s prebuilt sign-in screen?",
        // A new starter has no screens of its own yet.
        default: options.starterProject != null,
        answeredBy: {
          flag: "--prebuilt-auth-ui",
          value: Option.fromNullishOr(options.prebuiltAuthUi),
        },
      });
    // Answered by `--sign-in-with-apple`, or no when a Personal Team signs the app.
    setup.signInWithApple = yield* prompts.confirm({
      message: "Enable native Sign in with Apple?",
      default: false,
      answeredBy: {
        flag: "--sign-in-with-apple",
        value: Option.fromNullishOr(setup.signInWithApple),
      },
    });
  }
  setup.remote = {
    applicationId,
    bundleIdentifier: options.bundleId,
    appIdPrefix: options.appIdPrefix?.trim(),
  };
  if (interactive) setup.promptIdentity = identityPrompt(prompts);
  yield* telemetry.setStage("ios_plan");
  const preview = yield* prepareSetup(setup);
  yield* stopNativeProgress;
  if (!json) {
    yield* printSetupPreview(preview);
    if (configuredKeys && linked)
      yield* printConfiguredKeyNotes(
        configuredKeys,
        linked,
        inspection.contexts[0]!.selection.configuration,
      );
  }
  if (
    !options.starterProject &&
    !(yield* prompts.confirm({
      message: "Apply this setup?",
      default: true,
      // `--yes` and agent mode apply without asking.
      answeredBy: answeredByYes(!interactive),
    }))
  )
    return yield* new UserAbortError();
  yield* telemetry.setStage("ios_apply");
  const result = yield* applySetup(preview);
  yield* stopNativeProgress;
  if (json) yield* report({ ...result, ...(configuredKeys && { configuredKeys }) }, 2);
  else
    yield* printSetupResult(
      result,
      options.starterProject && { ...options.starterProject, personalTeam },
    );
  if (result.status === "incomplete")
    return yield* new IOSSetupError({
      message:
        result.message ??
        "Native setup is incomplete. Review the reported step and rerun clerk init.",
      code: ERROR_CODE.IOS_SETUP_BLOCKED,
    });
  yield* telemetry.setStage("done");
  if (!json)
    yield* output.outro(
      result.status === "manual-steps-required"
        ? "Setup needs attention"
        : result.status === "requires-source-integration"
          ? "Project setup complete; Swift integration remains"
          : "CLI setup complete; app verification remains",
    );
});

/**
 * Native Apple setup for `clerk init`, which closes init's frame itself. With
 * `--json`, a run stopped for a choice only the caller can make reports it as
 * data before failing.
 */
export const appleInit = (options: AppleInitOptions, applicationId: string | undefined) => {
  const newApp = options.starterProject;
  // Whether this run already printed its JSON status, so an error doesn't print a second one.
  let reported = false;
  const report = (status: object, indent?: number) =>
    Effect.flatMap(Log, (log) => {
      reported = true;
      return log.data(
        JSON.stringify({ ...status, ...(newApp && { starter: newApp }) }, null, indent),
      );
    });
  const json = options.json === true;
  const linked: LinkedApplication | undefined = applicationId
    ? {
        appId: applicationId,
        ...(options.link?.appName && { appName: options.link.appName }),
        scope: options.link?.scope ?? options.root,
        relinkEffect:
          options.link?.relinkEffect ??
          `this switches the link for ${options.link?.scope ?? options.root}`,
      }
    : undefined;
  const retryCommand: RetryCommand =
    options.retryCommand ??
    ((appId) => `clerk init --app ${appId ?? "<app_id>"}${json ? " --json" : ""} --relink`);
  return setUpApple(options, applicationId, report, linked, retryCommand).pipe(
    Effect.tapCause((cause) =>
      Effect.gen(function* () {
        if (!json || Cause.hasInterruptsOnly(cause)) return;
        const error = Cause.squash(cause);
        if (error instanceof IOSPublishableKeyMismatchError && linked)
          yield* report(describeMismatch(error, linked, retryCommand));
        else if (error instanceof IOSIdentityRequiredError)
          yield* report({
            status: "input-required",
            appIntegrationComplete: false,
            identity: error.identity,
          });
        else if (error instanceof IOSSelectionRequiredError)
          yield* report({
            status: "selection-required",
            choices: error.choices,
            appIntegrationComplete: false,
          });
        else if (newApp && !reported) yield* report(setupInterrupted(newApp, error), 2);
      }),
    ),
    withNativeProgress,
    Effect.provide(Xcode.layer),
  );
};
