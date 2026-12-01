import { Effect, Option } from "effect";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { AndroidSetupError, UserAbortError } from "../../../lib/errors.ts";
import { Log } from "../../../lib/log.ts";
import { answeredByYes, Prompts } from "../../../lib/prompts.ts";
import { Telemetry } from "../../../lib/telemetry.ts";
import { Output } from "../../../lib/ui.ts";
import { stopNativeProgress, withNativeProgress, withNativeSpinner } from "../native/progress.ts";
import { googleCredentialsFromFlags, promptGoogleCredentials } from "./credentials.ts";
import { describeIdentity, requiredIdentity } from "./identity.ts";
import { googleRedirectUri } from "./native-google.ts";
import { inspectAndroidProject } from "./project.ts";
import { isUnchangedStarter } from "./starter.ts";
import { setupInterrupted, type StarterProjectSummary } from "../native/status.ts";
import { ARTIFACTS, CLERK_ANDROID_MINIMUM_VERSION, sdkInstalled } from "./sdk.ts";
import { ANDROID_QUICKSTART, type AndroidSdk } from "./types.ts";
import {
  applySetup,
  describePreview,
  prepareSetup,
  requiredGoogleCredentials,
  type ApplyResult,
  type SetupOptions,
  type SetupPreview,
} from "./workflow.ts";

export { CLERK_ANDROID_MINIMUM_VERSION, ANDROID_QUICKSTART };

export function setupNextSteps(result: ApplyResult, starter?: StarterProjectSummary): string[] {
  const initialized = result.handoff.completed.some((item) => item.id === "initialize-clerk");
  if (starter && initialized)
    return [
      `Open ${starter.projectName} in Android Studio, or run \`./gradlew :app:assembleDebug\` there.`,
      "Run the app on an emulator or device and test your sign-in flow.",
      `Quickstart: ${ANDROID_QUICKSTART}`,
    ];
  return [
    initialized
      ? "Sync Gradle, build your app, and connect your sign-in flow using the quickstart."
      : "Initialize Clerk and connect your sign-in flow using the quickstart, then build and test.",
    `Quickstart: ${ANDROID_QUICKSTART}`,
  ];
}

export const printSetupPreview = Effect.fn("android.printSetupPreview")(function* (
  preview: SetupPreview,
) {
  const log = yield* Log;
  const { selection } = preview.inspection;
  yield* log.info(
    `\nSet up ${selection.applicationId} (${selection.module === "." ? "root module" : selection.module})`,
  );
  for (const action of preview.local.actions) {
    if (action.type === "skip") {
      if (
        action.path !== preview.sdk.path ||
        !sdkInstalled(preview.inspection.dependencies, preview.inspection.sdk)
      )
        yield* log.info(`  ${action.skipReason}`);
    } else
      yield* log.info(
        `  ${action.type === "create" ? "Create" : "Update"} ${action.path}: ${action.description}`,
      );
  }
  if (preview.remote) {
    yield* log.info(`  Clerk app: ${preview.remote.context.applicationId}`);
    yield* log.info(
      `  Native identity: ${preview.remote.context.packageName}${selection.applicationIdSource === "gradle-debug" ? " (debug applicationIdSuffix applied)" : ""}`,
    );
    yield* log.info(
      `  Signing fingerprints: ${preview.remote.context.fingerprints.join(", ") || "none known"}`,
    );
    if (preview.remote.actions.includes("register-application"))
      yield* log.info("  Register the native app in Clerk");
    else if (preview.remote.blocker) yield* log.warn(preview.remote.blocker);
    else yield* log.info("  Native registration already present");
    if (preview.remote.actions.includes("enable-native-api"))
      yield* log.info("  Enable Native API");
  }
  if (preview.identity?.debug.status !== "found")
    for (const issue of preview.identity?.issues ?? []) yield* log.warn(issue);
  if (preview.google) {
    if (preview.google.status === "satisfied")
      yield* log.info("  Sign in with Google is already configured in Clerk");
    for (const action of preview.google.actions) yield* log.info(`  ${action}`);
  }
  if (preview.googleCloudSteps) {
    yield* log.info(
      "  Google Cloud (only you can do this; the CLI can't verify the Android client):",
    );
    for (const step of preview.googleCloudSteps) yield* log.info(`    • ${step}`);
  }
  if (preview.googleWarning) yield* log.warn(preview.googleWarning);
  if (preview.kotlinCheck.status !== "pass") yield* log.warn(preview.kotlinCheck.message);
  if (preview.sdkCheck.status === "fail") yield* log.warn(preview.sdkCheck.message);
  if (preview.dirtyFiles.length) yield* log.info("  Existing edits will be preserved in backups.");
  if (!preview.local.initializes)
    yield* log.info("  Kotlin integration remains: initialize Clerk in the Application subclass.");
  else if (!preview.starter?.tasks.length && preview.inspection.sdk === "ui")
    yield* log.info(
      "  Kotlin integration remains: connect your sign-in flow using the quickstart.",
    );
});

export const printSetupResult = Effect.fn("android.printSetupResult")(function* (
  result: ApplyResult,
  starter?: StarterProjectSummary,
) {
  const log = yield* Log;
  if (result.message) yield* log.warn(result.message);
  const completed = result.handoff.completed;
  const summary = [
    completed.some((item) => item.id === "sdk-dependency") && "SDK dependency declared",
    completed.some((item) => item.id === "initialize-clerk") && "Clerk initialized",
    result.remote === "verified" && "native registration verified",
    completed.some((item) => item.id === "optional-sign-in-ui") && "sign-in screen added",
    result.google === "verified" && "Google sign-in configured",
  ].filter(Boolean);
  if (summary.length) yield* log.success(summary.join(" · "));
  for (const item of result.handoff.remaining) yield* log.warn(item.detail);
  if (result.recovery?.needsReview.length)
    yield* log.warn(`Review interrupted edits: ${result.recovery.needsReview.join(", ")}`);
  yield* log.info("\nNext steps:");
  for (const step of setupNextSteps(result, starter)) yield* log.info(`  • ${step}`);
});

/** The Android-specific `clerk init` options, by the names the command spec gives them. */
export interface AndroidInitOptions {
  root: string;
  agent: boolean;
  yes?: boolean;
  json?: boolean;
  dryRun?: boolean;
  androidModule?: string;
  androidPackage?: string;
  androidFingerprint?: string[];
  androidSdk?: AndroidSdk;
  /** Add Clerk's prebuilt sign-in screen to an unchanged Compose starter. */
  prebuiltAuthUi?: boolean;
  /** The app `clerk init --starter` just created, which needs no confirmation before setup. */
  starterProject?: StarterProjectSummary;
  signInWithGoogle?: boolean;
  googleClientId?: string;
  googleClientSecretFile?: string;
}

/**
 * Sets up an existing Android app. `applicationId` is the app `clerk init` already linked; a dry
 * run passes none and never authenticates, reads remote state, or runs keytool.
 */
const setUpAndroid = Effect.fn("android.androidInit")(function* (
  options: AndroidInitOptions,
  applicationId: string | undefined,
  report: (status: object, indent?: number) => Effect.Effect<void>,
) {
  const log = yield* Log;
  const output = yield* Output;
  const prompts = yield* Prompts;
  const telemetry = yield* Telemetry;
  yield* stopNativeProgress;
  const json = options.json === true;
  // As elsewhere in init, agent mode implies --yes.
  const interactive = !options.agent && !options.yes;
  const newApp = options.starterProject;
  const setup: SetupOptions = {
    root: options.root,
    module: options.androidModule,
    applicationId: options.androidPackage,
    // A new starter has no screens of its own yet, so it gets the UI artifact by default.
    sdk: options.androidSdk ?? (newApp ? "ui" : "core"),
    minimumVersion: CLERK_ANDROID_MINIMUM_VERSION,
    fingerprints: options.androidFingerprint,
    signInUI: options.prebuiltAuthUi,
    signInWithGoogle: options.signInWithGoogle,
    checkGoogleConnection: !options.dryRun,
    inspectOnly: options.dryRun,
    chooseModule:
      interactive && !options.dryRun
        ? (choices) =>
            prompts.select({
              message: "Which Android module would you like to set up?",
              choices: choices.map((choice) => ({ name: choice.module, value: choice })),
            })
        : undefined,
    progress: (message) => log.info(message),
  };
  yield* telemetry.setStage("android_inspect");
  if (!applicationId) {
    const preview = yield* prepareSetup({ ...setup, signInWithGoogle: false });
    // The Google connection needs the chosen application, so a dry run says it's deferred.
    if (json)
      yield* report(
        {
          mode: "read-only",
          ...describePreview(preview),
          ...(options.signInWithGoogle
            ? { google: "Requested; planned once a Clerk application is chosen" }
            : {}),
        },
        2,
      );
    else {
      yield* printSetupPreview(preview);
      yield* log.info(
        `Run clerk init to choose a Clerk application, write its development key, and register the app${options.signInWithGoogle ? ", then configure Sign in with Google" : ""}.`,
      );
      yield* output.outro("Inspection complete; no setup applied");
    }
    return;
  }
  // The flags carry the Web client; the secret comes from a file or standard input, never argv.
  setup.googleCredentials = yield* googleCredentialsFromFlags(options);
  const inspection = yield* withNativeSpinner(
    "Inspecting Android project...",
    inspectAndroidProject(setup),
  );
  yield* stopNativeProgress;
  setup.inspection = inspection;
  const starter = yield* isUnchangedStarter(inspection);
  // An SDK the project already declares decides the products, as on iOS.
  if (!options.androidSdk)
    for (const sdk of ["ui", "core"] as const)
      if (inspection.dependencies.some((item) => item.product === sdk)) {
        setup.sdk = sdk;
        break;
      }
  // An unchanged starter with no SDK yet is a new app however this run reached it, including
  // the continuation an agent runs inside it: it keeps the UI artifact it was written for.
  if (!options.androidSdk && starter && !inspection.dependencies.length) setup.sdk = "ui";
  // A new starter has no screens of its own yet, so its sign-in screen defaults to on: --yes
  // takes that default as the prompt below offers it. An agent still needs the user to ask for
  // UI changes (see the handoff).
  if (
    newApp &&
    starter &&
    !interactive &&
    !options.agent &&
    options.prebuiltAuthUi == null &&
    setup.sdk === "ui"
  )
    setup.signInUI = true;
  if (interactive) {
    yield* log.success(`Found Android app: ${inspection.selection.applicationId}`);
    if (!inspection.dependencies.length && !starter)
      setup.sdk = yield* prompts.select({
        message: "Which Clerk SDK artifact should this app use?",
        choices: [
          { name: `${ARTIFACTS.core} (custom authentication UI)`, value: "core" as const },
          { name: `${ARTIFACTS.ui} (prebuilt authentication UI)`, value: "ui" as const },
        ],
        answeredBy: { flag: "--android-sdk", value: Option.fromNullishOr(options.androidSdk) },
      });
    if (starter && setup.sdk === "ui")
      setup.signInUI = yield* prompts.confirm({
        message: "Add Clerk’s prebuilt sign-in screen?",
        // A new starter has no screens of its own yet.
        default: newApp != null,
        answeredBy: {
          flag: "--prebuilt-auth-ui",
          value: Option.fromNullishOr(options.prebuiltAuthUi),
        },
      });
    setup.signInWithGoogle = yield* prompts.confirm({
      message: "Enable native Sign in with Google?",
      default: false,
      answeredBy: {
        flag: "--sign-in-with-google",
        value: Option.fromNullishOr(setup.signInWithGoogle),
      },
    });
  }
  if (setup.sdk !== inspection.sdk) setup.inspection = { ...inspection, sdk: setup.sdk };
  setup.remote = { applicationId };
  yield* telemetry.setStage("android_plan");
  const plan = withNativeSpinner("Planning setup...", prepareSetup(setup));
  const preview = yield* plan.pipe(
    // At a terminal, the Web client is asked for once Clerk says the connection has none.
    Effect.catchTag("AndroidGoogleCredentialsRequiredError", (error) =>
      Effect.gen(function* () {
        if (!interactive) return yield* error;
        yield* stopNativeProgress;
        yield* log.info(
          "\nSign in with Google needs a Google Web client. In Google Cloud Console:",
        );
        for (const step of error.steps) yield* log.info(`  • ${step}`);
        setup.googleCredentials = yield* promptGoogleCredentials;
        return yield* withNativeSpinner("Planning setup...", prepareSetup(setup));
      }),
    ),
  );
  yield* stopNativeProgress;
  if (!json) yield* printSetupPreview(preview);
  if (
    !newApp &&
    !(yield* prompts.confirm({
      message: "Apply this setup?",
      default: true,
      // `--yes` and agent mode apply without asking.
      answeredBy: answeredByYes(!interactive),
    }))
  )
    return yield* new UserAbortError();
  yield* telemetry.setStage("android_apply");
  const result = yield* applySetup(preview);
  yield* stopNativeProgress;
  if (json) yield* report(result, 2);
  else yield* printSetupResult(result, newApp);
  if (result.status === "incomplete")
    return yield* new AndroidSetupError({
      message:
        result.message ??
        "Native setup is incomplete. Review the reported step and rerun clerk init.",
      code: ERROR_CODE.ANDROID_SETUP_BLOCKED,
    });
  yield* telemetry.setStage("done");
  if (!json)
    yield* output.outro(
      result.status === "manual-steps-required"
        ? "Setup needs attention"
        : result.status === "requires-source-integration"
          ? "Project setup complete; Kotlin integration remains"
          : "CLI setup complete; app verification remains",
    );
});

/**
 * Native Android setup for `clerk init`, which closes init's frame itself. With `--json`, a run
 * stopped for an answer only the caller can give reports it as data before failing, and a new
 * app's run that stopped otherwise says how to continue inside it. A layout it won't edit fails
 * with `AndroidUnsupportedLayoutError`, on which init falls back to the manual steps.
 */
export const androidInit = (options: AndroidInitOptions, applicationId: string | undefined) =>
  Effect.gen(function* () {
    const log = yield* Log;
    const newApp = options.starterProject;
    let reported = false;
    const report = (status: object, indent?: number) =>
      Effect.suspend(() => {
        reported = true;
        return log.data(
          JSON.stringify({ ...status, ...(newApp && { starter: newApp }) }, null, indent),
        );
      });
    return yield* setUpAndroid(options, applicationId, report).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          if (options.json !== true || reported) return;
          if (error._tag === "AndroidIdentityRequiredError") {
            const identity = requiredIdentity(error);
            return yield* report({
              status: "input-required",
              appIntegrationComplete: false,
              identity: {
                ...describeIdentity(identity),
                flag: "--android-fingerprint",
                question: `Which SHA-256 signing certificate fingerprint should Clerk register for ${identity.applicationId}?`,
              },
            });
          }
          if (error._tag === "AndroidGoogleCredentialsRequiredError") {
            const { plan, identity, steps, frontendHost } = requiredGoogleCredentials(error);
            return yield* report(
              {
                status: "input-required",
                appIntegrationComplete: false,
                google: {
                  flag: "--google-client-secret-file",
                  question: `Which Google Web client should Clerk use for Sign in with Google on ${identity.applicationId}?`,
                  issue: error.message,
                  packageName: identity.applicationId,
                  ...(identity.debug.sha1 ? { debugSha1: identity.debug.sha1 } : {}),
                  redirectUri: googleRedirectUri(frontendHost),
                  steps,
                  current: plan.current,
                },
              },
              2,
            );
          }
          if (error._tag === "AndroidSelectionRequiredError")
            return yield* report({
              status: "selection-required",
              choices: error.choices,
              appIntegrationComplete: false,
            });
          if (newApp) yield* report(setupInterrupted(newApp, error), 2);
        }),
      ),
      withNativeProgress,
    );
  });
