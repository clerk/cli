import { Cause, Effect, Option } from "effect";
import { bold, dim } from "../../startup/color.ts";
import { CliConfig } from "../../lib/config.ts";
import { Environment } from "../../lib/environment.ts";
import { Git } from "../../lib/git.ts";
import {
  InitError,
  InitStepError,
  NotLinkedError,
  failureMessage,
  UsageError,
  UserAbortError,
} from "../../lib/errors.ts";
import { isNpmFramework, lookupFramework, type FrameworkInfo } from "../../startup/framework.ts";
import { Keyless } from "../../lib/keyless.ts";
import { readSdkKeylessApp } from "../../lib/keyless-target.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { type KeylessTemplate, parseClaimToken } from "../../startup/keyless.ts";
import { HostCapability } from "../../lib/host-execution.ts";
import { Log } from "../../lib/log.ts";
import type { PackageManager } from "../../startup/package-manager.ts";
import { ProjectFiles } from "../../lib/project-files.ts";
import { projectNameFrom } from "../../lib/project-name.ts";
import { Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import { authLoginProgram } from "../auth/login.ts";
import { envPullProgram } from "../env/pull.ts";
import { linkProgram, replacedLink } from "../link/link.ts";
import {
  promptAndBootstrap,
  confirmOverwrite,
  rejectAccountlessNative,
  type BootstrapOverrides,
  type BootstrapResult,
} from "./bootstrap.ts";
import { gatherContext, hasPackageJson } from "./context.ts";
import { runFormatters } from "./format.ts";
import type { ProjectContext } from "./frameworks/types.ts";
import {
  checkGitDirty,
  getAuthenticatedEmail,
  installDeps,
  installSdk,
  isAuthenticated,
  printExistingKeylessInfo,
  printKeylessInfo,
  printOutro,
  writePlan,
} from "./heuristics.ts";
import {
  appleInit,
  applicationRequired,
  type AppleInitOptions,
  type StarterProjectSummary,
} from "./ios/coordinator.ts";
import { androidInit, type AndroidInitOptions } from "./android/coordinator.ts";
import type { AndroidStarter } from "./android/starter-bootstrap.ts";
import { androidManualSteps } from "./frameworks/android.ts";
import type { AppleStarter } from "./ios/starter-bootstrap.ts";
import {
  applicationRequired as nativeApplicationRequired,
  setupInterrupted,
} from "./native/status.ts";
import { describeStarterInput } from "./native/starter-input.ts";
import { quoteArg } from "../../lib/json-body.ts";
import { printAgentNextSteps, printNextSteps } from "../../lib/next-steps.ts";
import { previewAndConfirm } from "./preview.ts";
import { scaffold, enrichProjectContext } from "./scaffold.ts";
import { reportAuthLibraries, scanForIssues } from "./scan.ts";
import { installSkills } from "./skills.ts";

export type InitOptions = Omit<AppleInitOptions, "root" | "agent" | "starterProject"> &
  Omit<AndroidInitOptions, "root" | "agent" | "starterProject"> & {
    /** Apple Developer Team ID for a new iOS or macOS starter. */
    teamId?: string;
    /** Framework to set up (skips auto-detection). */
    framework?: string;
    pm?: PackageManager;
    name?: string;
    yes?: boolean;
    /** Install the optional agent skills (set to false via `--no-skills` to skip). */
    skills?: boolean;
    /** Create a new project from a starter template. */
    starter?: boolean;
    /** Link to a specific Clerk application by ID (skips the interactive picker). */
    app?: string;
    /** Force accountless setup (auto-generated dev keys, no login). */
    accountless?: boolean;
    /** Deprecated alias for `accountless`. */
    keyless?: boolean;
    /** Force the authenticated flow (log in and link a real app) instead of defaulting to accountless. */
    login?: boolean;
    /** Pre-configure the accountless application from a Clerk application template. */
    template?: KeylessTemplate;
    /** Replace an existing unclaimed accountless application instead of keeping it. */
    fresh?: boolean;
    /** Let an agent replace the link to a different application that `--app` would overwrite. */
    relink?: boolean;
  };

const usageError = (message: string) => new UsageError({ message });

/**
 * Agent-mode variant of `isAuthenticated`. The human-mode presence check
 * (see `heuristics.isAuthenticated`) deliberately doesn't validate the
 * credential, because a human who turns out to be unauthenticated just gets
 * an interactive login prompt. An agent has no such fallback — if it trusts a
 * stale/broken credential, it ends up blocked on a browser OAuth round-trip
 * that can never complete. So this validates before trusting: a real API key
 * is accepted outright (no OAuth involved), everything else must actually
 * resolve to a user.
 */
const isAuthenticatedForAgent = Effect.gen(function* () {
  if (Option.isSome((yield* Environment).platformApiKey)) return true;
  return Option.isSome(yield* getAuthenticatedEmail);
});

/**
 * Rejects flag combinations that can't both be honoured, before anything is
 * bootstrapped on disk. `--accountless`, `--template`, and `--fresh` describe an
 * application the CLI creates; `--login` and `--app` describe one that
 * already exists.
 */
const assertUsableFlags = Effect.fn("init.assertUsableFlags")(function* (
  options: InitOptions,
  agent: boolean,
  accountless: boolean,
) {
  if (accountless && options.login) {
    return yield* usageError("--accountless and --login cannot be combined.");
  }
  if (options.relink && !options.app) {
    return yield* usageError(
      "--relink applies with --app: it lets it replace a link to a different application.",
    );
  }
  if (accountless && options.app) {
    return yield* usageError(
      "--accountless cannot be combined with --app. Drop --accountless to link the app, or drop --app to use temporary development keys.",
    );
  }
  if (options.template && options.login) {
    return yield* usageError(
      "--template applies to accountless applications and cannot be combined with --login.",
    );
  }
  if (options.template && options.app) {
    return yield* usageError(
      "--template applies to accountless applications and cannot be combined with --app.",
    );
  }
  if (options.fresh && options.login) {
    return yield* usageError(
      "--fresh applies to accountless applications and cannot be combined with --login.",
    );
  }
  if (options.starter && options.dryRun) {
    return yield* usageError("--dry-run works on an existing project, not with --starter.");
  }
  // A web starter's generator writes to the terminal, so only a native one can report JSON.
  if (
    options.starter &&
    options.json &&
    options.framework !== "ios" &&
    options.framework !== MACOS &&
    options.framework !== "android"
  ) {
    return yield* usageError(
      "--json works with --starter only for a new iOS, macOS, or Android app: add --framework ios, --framework macos, or --framework android.",
    );
  }
  if (options.dryRun && (options.app || accountless || options.login || options.template)) {
    return yield* usageError(
      "--dry-run never signs in or changes your Clerk application; drop --app, --login, --accountless, and --template.",
    );
  }
  const xcodeSelection = [
    options.xcodeProject != null && "--xcode-project",
    options.xcodeTarget != null && "--xcode-target",
    options.xcodeConfiguration != null && "--xcode-configuration",
  ].filter(Boolean);
  if (options.starter && xcodeSelection.length) {
    return yield* usageError(
      `${xcodeSelection.join(", ")} ${xcodeSelection.length === 1 ? "selects" : "select"} an existing Xcode project and can't be combined with --starter.`,
    );
  }
  if (options.teamId != null && !options.starter) {
    return yield* usageError(
      "--team-id applies to a new app with --starter. For an existing app, set the team in Xcode, or pass --app-id-prefix.",
    );
  }
  if (options.appIdPrefix != null && !/^[A-Z0-9]{10}$/.test(options.appIdPrefix.trim())) {
    return yield* usageError(
      "--app-id-prefix must be the 10-character App ID Prefix from Apple Developer.",
    );
  }
  if (options.appleSdk === "core" && options.prebuiltAuthUi) {
    return yield* usageError(
      "--prebuilt-auth-ui needs ClerkKitUI; use --apple-sdk ui or omit --apple-sdk.",
    );
  }
  if (options.androidSdk === "core" && options.prebuiltAuthUi) {
    return yield* usageError(
      "--prebuilt-auth-ui needs clerk-android-ui; use --android-sdk ui or omit --android-sdk.",
    );
  }
  // A new starter has one module, so only the flag that names an existing one is refused.
  if (options.starter && options.androidModule != null) {
    return yield* usageError(
      "--android-module selects an existing Android project and can't be combined with --starter.",
    );
  }
  if (
    (options.googleClientId != null || options.googleClientSecretFile != null) &&
    !options.signInWithGoogle
  ) {
    return yield* usageError(
      "--google-client-id and --google-client-secret-file apply with --sign-in-with-google.",
    );
  }
  if (options.dryRun && options.googleClientSecretFile != null) {
    return yield* usageError(
      "--dry-run never configures Sign in with Google; drop --google-client-secret-file.",
    );
  }
  for (const value of options.androidFingerprint ?? [])
    if (!/^(?:SHA-?256:\s*)?[A-Fa-f0-9]{2}(?::?[A-Fa-f0-9]{2}){31}$/i.test(value.trim()))
      return yield* usageError(
        `--android-fingerprint must be a SHA-256 signing certificate fingerprint (64 hex digits, optionally colon-separated); got "${value}".`,
      );
  // Presence-only here would repeat the hang below: an agent can't complete an
  // interactive login, so a stored-but-broken credential must read as
  // unauthenticated rather than let this guard wave the request through.
  if (options.login && agent && !(yield* isAuthenticatedForAgent)) {
    return yield* usageError(
      "--login requires an interactive terminal to complete the browser login. Ask the user to run `clerk auth login`, then re-run `clerk init`.",
    );
  }
});

/**
 * In agent mode, `--app` naming a different application than this folder's link would silently
 * replace it, and inside a Git repository that link is shared by every project there. Without
 * `--relink`, stop and say so instead; with `--json`, also as an `input-required` status.
 */
const assertLinkKept = Effect.fn("init.assertLinkKept")(function* (
  cwd: string,
  options: InitOptions,
  { newProject = false }: { newProject?: boolean } = {},
) {
  if (!options.app || options.relink) return;
  const replaced = yield* replacedLink(cwd, options.app, { newProject });
  if (!replaced) return;
  const current = replaced.appName ? `${replaced.appName} (${replaced.appId})` : replaced.appId;
  // Sharing the linked application is usually right for an app in the same product's repository.
  const keep = newProject
    ? `pass --app ${replaced.appId} to share its application, or create the new app outside this repository`
    : `or pass --app ${replaced.appId} to keep the current link`;
  const message = `${replaced.scope} is linked to ${current}. Linking ${newProject ? "a new app here" : "it"} to ${options.app} switches every Clerk CLI command in ${replaced.scope} to ${options.app}. Rerun with --relink to switch it, ${keep}.`;
  if (options.json)
    yield* (yield* Log).data(
      JSON.stringify({
        status: "input-required",
        appIntegrationComplete: false,
        link: {
          flag: "--relink",
          question: `Switch the Clerk CLI link for ${replaced.scope} from ${current} to ${options.app}?`,
          issue: message,
          current: {
            appId: replaced.appId,
            ...(replaced.appName && { appName: replaced.appName }),
          },
          requested: options.app,
          scope: replaced.scope,
        },
      }),
    );
  return yield* usageError(message);
});

/**
 * A new app made here would otherwise set itself up against whatever link covers this directory,
 * a parent's or the repository's, which may belong to another project. An agent names the
 * application instead: `--app` with the linked one to share it, or with another.
 */
const assertApplicationChosen = Effect.fn("init.assertApplicationChosen")(function* (
  cwd: string,
  options: InitOptions,
  { exact = false }: { exact?: boolean } = {},
) {
  const config = yield* CliConfig;
  // `exact` reads the link saved for `cwd` itself, which may not exist yet. Git isn't asked about
  // a missing folder: it caches the miss, and the new app's link would then skip the repository.
  const exactProfile = exact ? (yield* config.read).profiles[cwd] : undefined;
  const inherited = exact
    ? exactProfile && { path: cwd, profile: exactProfile }
    : Option.getOrUndefined(yield* config.resolveProfile(cwd));
  if (!inherited) return;
  const { appId, appName } = inherited.profile;
  const current = appName ? `${appName} (${appId})` : appId;
  const scope = exact
    ? cwd
    : Option.getOrElse(yield* (yield* Git).repoRoot(cwd), () => inherited.path);
  const message = `${scope} is linked to ${current}, so a new app here would use it too. Choose the new app's application: pass --app ${appId} to share it, or --app with another application (\`clerk apps create\` makes a new one).`;
  if (options.json)
    yield* (yield* Log).data(
      JSON.stringify({
        status: "input-required",
        appIntegrationComplete: false,
        link: {
          flag: "--app",
          question: `Should the new app use ${current}, or another application?`,
          issue: message,
          current: { appId, ...(appName && { appName }) },
          scope,
        },
      }),
    );
  return yield* usageError(message);
});

const APPLE_FLAGS = [
  ["xcodeProject", "--xcode-project"],
  ["xcodeTarget", "--xcode-target"],
  ["xcodeConfiguration", "--xcode-configuration"],
  ["appleSdk", "--apple-sdk"],
  ["bundleId", "--bundle-id"],
  ["appIdPrefix", "--app-id-prefix"],
  ["teamId", "--team-id"],
  ["signInWithApple", "--sign-in-with-apple"],
] as const;

/** Native flags both the Apple and the Android engines take. */
const NATIVE_FLAGS = [["prebuiltAuthUi", "--prebuilt-auth-ui"]] as const;

const ANDROID_FLAGS = [
  ["androidModule", "--android-module"],
  ["androidPackage", "--android-package"],
  ["androidFingerprint", "--android-fingerprint"],
  ["androidSdk", "--android-sdk"],
  ["signInWithGoogle", "--sign-in-with-google"],
  ["googleClientId", "--google-client-id"],
  ["googleClientSecretFile", "--google-client-secret-file"],
] as const;

/** `--framework macos` creates a macOS starter; for an existing app it means the iOS (Swift) setup. */
const MACOS = "macos";

/**
 * A new starter already settled its identity: setup reads the Bundle ID back from the project it
 * wrote, registers it with the starter's team as the App ID Prefix instead of asking again, and
 * skips the confirmation that protects existing projects.
 */
function starterIdentity(options: InitOptions, apple: AppleStarter) {
  return {
    // The project already carries `--bundle-id`; passing it again would mask what Xcode reports.
    bundleId: undefined,
    appIdPrefix: options.appIdPrefix ?? apple.teamId,
  };
}

function starterAppleOptions(
  options: InitOptions,
  starter: { projectDir: string; projectName: string; apple: AppleStarter },
): Partial<AppleInitOptions> & { starterProject: StarterProjectSummary } {
  return {
    ...starterIdentity(options, starter.apple),
    starterProject: {
      projectName: starter.projectName,
      platform: starter.apple.platform,
      projectDir: starter.projectDir,
      continuation: appleContinuation(options, starter, options.app),
    },
  };
}

/**
 * The `clerk init` an agent runs once it has chosen an application, carrying this run's native
 * setup options so the next run doesn't fall back to defaults. After a new starter it runs inside
 * the new app, so it starts with `cd`: the project already holds the Bundle ID and team, so their
 * flags are dropped, and the starter's own decisions are carried.
 */
function appleContinuation(
  options: InitOptions,
  starter?: { projectName: string; apple: AppleStarter },
  appId?: string,
  { json = true }: { json?: boolean } = {},
): string {
  const values: Partial<InitOptions> = {
    ...options,
    ...(starter && starterIdentity(options, starter.apple)),
  };
  const parts = [
    ...(starter ? [`cd ${quoteArg(starter.projectName)}`, "&&"] : []),
    `clerk init --app ${appId ? quoteArg(appId) : "<app_id>"}${json ? " --json" : ""}`,
    // An explicit framework picked the native app over a web project in the same folder. A new
    // starter's continuation runs inside the app's own folder, which holds only the Xcode project.
    ...(!starter && (options.framework === "ios" || options.framework === MACOS)
      ? ["--framework", options.framework]
      : []),
    ...(options.relink ? ["--relink"] : []),
  ];
  for (const [key, flag] of [...APPLE_FLAGS, ...NATIVE_FLAGS]) {
    if (key === "teamId" || (starter && key === "bundleId")) continue;
    const value = values[key];
    if (value === true) parts.push(flag);
    else if (typeof value === "string" && value) parts.push(flag, quoteArg(value));
  }
  return parts.join(" ");
}

/**
 * The `clerk init` an agent runs once it has chosen an application for an Android project,
 * carrying this run's setup options so the next run doesn't fall back to defaults. After a new
 * starter it runs inside the new app, so it starts with `cd`: the project already holds the
 * applicationId, so that flag is dropped.
 */
function androidContinuation(
  options: InitOptions,
  starter?: { projectName: string },
  appId?: string,
): string {
  const parts = [
    ...(starter ? [`cd ${quoteArg(starter.projectName)}`, "&&"] : []),
    `clerk init --app ${appId ? quoteArg(appId) : "<app_id>"} --json`,
    ...(options.relink ? ["--relink"] : []),
  ];
  for (const [key, flag] of [...ANDROID_FLAGS, ...NATIVE_FLAGS]) {
    if (starter && (key === "androidPackage" || key === "androidModule")) continue;
    const value = options[key];
    if (value === true) parts.push(flag);
    else if (typeof value === "string" && value) parts.push(flag, quoteArg(value));
    else if (Array.isArray(value) && value.length)
      parts.push(flag, ...value.map((item) => quoteArg(String(item))));
  }
  return parts.join(" ");
}

/** The options setup uses for a new Android starter: no confirmation, and its continuation. */
function starterAndroidOptions(
  options: InitOptions,
  starter: { projectDir: string; projectName: string; android: AndroidStarter },
): Partial<AndroidInitOptions> & { starterProject: StarterProjectSummary } {
  return {
    // The project already carries `--android-package`; the inspection reads it back.
    androidPackage: undefined,
    starterProject: {
      projectName: starter.projectName,
      platform: "android",
      projectDir: starter.projectDir,
      continuation: androidContinuation(options, starter, options.app),
    },
  };
}

/** The new app a native starter wrote, as its `setup-interrupted` status names it. */
function writtenStarter(
  options: InitOptions,
  bootstrap: BootstrapResult,
): StarterProjectSummary | undefined {
  if (bootstrap.apple)
    return starterAppleOptions(options, { ...bootstrap, apple: bootstrap.apple }).starterProject;
  if (bootstrap.android)
    return starterAndroidOptions(options, { ...bootstrap, android: bootstrap.android })
      .starterProject;
  return undefined;
}

/** Rejects flags the detected (or requested) framework can't honour. */
const assertFrameworkFlags = Effect.fn("init.assertFrameworkFlags")(function* (
  options: InitOptions,
  framework: FrameworkInfo,
) {
  if (options.dryRun && !framework.supportsDryRun)
    return yield* usageError(`--dry-run isn't supported for ${framework.name} yet.`);
  if (options.json && !framework.supportsJson)
    return yield* usageError(`--json isn't supported for ${framework.name} yet.`);
  const apple = APPLE_FLAGS.filter(([key]) => options[key] != null).map(([, flag]) => flag);
  const needsXcode = [options.dryRun && "--dry-run", options.json && "--json", ...apple].filter(
    Boolean,
  );
  // A new starter stops before writing with its own "needs Xcode on macOS" error.
  if (
    framework.dep === "ios" &&
    needsXcode.length &&
    !options.starter &&
    !(yield* (yield* HostCapability).xcode)
  )
    return yield* usageError(
      `${needsXcode.join(", ")} ${needsXcode.length === 1 ? "needs" : "need"} Xcode on macOS. Without them, clerk init links your app and prints the setup steps.`,
    );
  if (apple.length && framework.dep !== "ios")
    return yield* usageError(
      `${apple.join(", ")} ${apple.length === 1 ? "applies" : "apply"} only to iOS (Swift) projects.`,
    );
  if (options.prebuiltAuthUi && framework.dep !== "ios" && framework.dep !== "android")
    return yield* usageError(
      "--prebuilt-auth-ui applies only to iOS, macOS, and Android projects.",
    );
  const android = ANDROID_FLAGS.filter(([key]) => options[key] != null).map(([, flag]) => flag);
  if (android.length && framework.dep !== "android")
    return yield* usageError(
      `${android.join(", ")} ${android.length === 1 ? "applies" : "apply"} only to Android (Kotlin) projects.`,
    );
});

/**
 * `--template` and `--fresh` only take effect when init creates an accountless
 * application. Silently dropping them when the strategy resolves elsewhere
 * (the pre-fix behaviour for `--template`) leaves the user believing they got
 * a shaped or replaced app when they didn't — so fail loudly instead, the
 * same way `--accountless`+`--app` does above. This runs after strategy
 * resolution because that's the earliest point the real strategy — not just
 * the flags that might influence it — is known.
 */
const assertKeylessOnlyFlags = Effect.fn("init.assertKeylessOnlyFlags")(function* (
  options: InitOptions,
  strategy: InitStrategy,
  supportsAccountless: boolean,
) {
  if (strategy === "keyless") return;

  // "Add --accountless" is only valid remediation when accountless setup is
  // actually reachable from here — not when the framework doesn't support it
  // or when --app/--login are what forced the authenticated flow (both
  // conflict with --accountless in assertUsableFlags above). Framework
  // support is checked directly, not via strategy: an unsupported framework
  // resolves to "manual" only in agent mode — in human mode it resolves to
  // "authenticate", which would otherwise suggest an --accountless flag the
  // framework rejects.
  let reason: string;
  // Null when dropping the offending flag is the only remediation.
  let remedy: string | null;
  if (!supportsAccountless) {
    reason = "this framework does not support accountless setup";
    remedy = null;
  } else if (options.app) {
    reason = "--app was set, which cannot be combined with --accountless";
    remedy = "drop --app to allow accountless setup";
  } else if (options.login) {
    reason = "--login was set, which cannot be combined with --accountless";
    remedy = "drop --login to allow accountless setup";
  } else {
    reason =
      "this run resolved to the authenticated flow instead (already signed in, or a project is already linked)";
    remedy = "add --accountless to force an accountless app";
  }

  const tail = (flag: string): string => (remedy ? `${remedy}, or drop ${flag}.` : `drop ${flag}.`);
  if (options.template) {
    return yield* usageError(
      `--template only applies to accountless applications, but ${reason}; ${tail("--template")}`,
    );
  }
  if (options.fresh) {
    return yield* usageError(
      `--fresh only applies to accountless applications, but ${reason}; ${tail("--fresh")}`,
    );
  }
});

type ResolvedContext = {
  ctx: ProjectContext;
  bootstrap: BootstrapResult | null;
};

const frameworkUndetected = (message: string) =>
  new InitError({ message, code: "framework_undetected" });

// --- Bootstrap paths ---

const bootstrapAndDetect = Effect.fn("init.bootstrapAndDetect")(function* (
  cwd: string,
  frameworkOverride: FrameworkInfo | undefined,
  overrides: BootstrapOverrides,
  options: InitOptions = {},
) {
  yield* (yield* Telemetry).setStage("bootstrap");
  const bootstrap = yield* promptAndBootstrap(cwd, frameworkOverride, overrides);

  return yield* Effect.gen(function* () {
    const ctx = yield* gatherContext(bootstrap.projectDir);
    if (Option.isNone(ctx)) {
      return yield* frameworkUndetected(
        "Project generation did not produce a detectable framework.",
      );
    }
    return { ctx: ctx.value, bootstrap } satisfies ResolvedContext;
  }).pipe(
    // The new app is on disk, so rerunning --starter would refuse its folder; say how to finish it.
    // A defect counts too: main's catch saw every throw.
    Effect.tapCause((cause) => {
      const starter =
        options.json && !Cause.hasInterruptsOnly(cause)
          ? writtenStarter(options, bootstrap)
          : undefined;
      return starter
        ? Log.use((log) =>
            log.data(JSON.stringify(setupInterrupted(starter, Cause.squash(cause)), null, 2)),
          )
        : Effect.void;
    }),
  );
});

const handleStarter = Effect.fn("init.handleStarter")(function* (
  cwd: string,
  frameworkOverride: FrameworkInfo | undefined,
  overrides: BootstrapOverrides,
  options: InitOptions,
) {
  yield* (yield* Telemetry).setStage("bootstrap");
  yield* confirmOverwrite(cwd, overrides.skipConfirm);

  return yield* bootstrapAndDetect(
    cwd,
    frameworkOverride,
    { ...overrides, implicitBootstrap: true },
    options,
  );
});

const detectFramework = (
  cwd: string,
  frameworkOverride: FrameworkInfo | undefined,
  overrides: BootstrapOverrides,
) =>
  Effect.flatMap(Output, (output) =>
    output.withSpinner(
      "Detecting framework...",
      gatherContext(cwd, frameworkOverride, overrides.pmOverride),
    ),
  );

const resolveProjectContext = Effect.fn("init.resolveProjectContext")(function* (
  cwd: string,
  frameworkOverride: FrameworkInfo | undefined,
  overrides: BootstrapOverrides,
) {
  // When --framework is provided, gatherContext will always return a truthy
  // context because the override skips detectFramework. Guard against this in
  // blank directories so the bootstrap path (e.g. create-next-app) still runs.
  // Native platforms (iOS/Android) never have a package.json — a missing one
  // does not mean a blank directory, so they skip the bootstrap shortcut.
  if (frameworkOverride && isNpmFramework(frameworkOverride) && !(yield* hasPackageJson(cwd))) {
    return yield* bootstrapAndDetect(cwd, frameworkOverride, overrides);
  }

  const ctx = yield* detectFramework(cwd, frameworkOverride, overrides);
  if (Option.isSome(ctx)) return { ctx: ctx.value, bootstrap: null } satisfies ResolvedContext;

  const isBlank = !(yield* hasPackageJson(cwd));

  if (!isBlank) {
    return yield* frameworkUndetected(
      `Could not detect a framework. Install the appropriate Clerk SDK manually: https://clerk.com/docs`,
    );
  }

  return yield* bootstrapAndDetect(cwd, frameworkOverride, overrides);
});

/** A dry run inspects what's here; it never bootstraps a new project. */
const resolveExistingProjectContext = Effect.fn("init.resolveExistingProjectContext")(function* (
  cwd: string,
  frameworkOverride: FrameworkInfo | undefined,
  overrides: BootstrapOverrides,
  flags: readonly string[],
) {
  const ctx = yield* detectFramework(cwd, frameworkOverride, overrides);
  if (Option.isNone(ctx))
    return yield* frameworkUndetected(
      `${flags.join(", ")} ${flags.length === 1 ? "needs" : "need"} an existing project, and none was detected here.`,
    );
  return { ctx: ctx.value, bootstrap: null } satisfies ResolvedContext;
});

// --- Next steps ---

function devCommand(pm: string): string {
  return pm === "npm" ? "npm run dev" : `${pm} dev`;
}

const printBootstrapNextSteps = (
  bootstrap: BootstrapResult,
  accountless: boolean,
  options: InitOptions,
) => {
  // Reached for a native starter only when an agent hasn't chosen a Clerk application yet. The
  // agent must finish setup from inside the new app, so it gets the steps too.
  if (bootstrap.apple || bootstrap.android) {
    const steps = [
      bootstrap.apple
        ? appleContinuation(options, { ...bootstrap, apple: bootstrap.apple })
        : androidContinuation(options, bootstrap),
    ];
    return Effect.sync(() => {
      printNextSteps(steps);
      printAgentNextSteps(steps);
    });
  }
  const { projectName, packageManager } = bootstrap;
  const steps = [`cd ${projectName}`, devCommand(packageManager)];
  if (accountless) {
    steps.push("clerk auth login  (when you're ready to connect your Clerk account)");
  }
  return Effect.flatMap(Output, (output) => output.nextSteps(steps));
};

const printBootstrapManualSetupInfo = Effect.fn("init.printBootstrapManualSetupInfo")(function* (
  ctx: ProjectContext,
) {
  const { framework } = ctx;
  // Only reachable for frameworks without accountless support: capable ones resolve to
  // the "keyless" or "authenticate" strategy in agent mode instead.
  const native =
    ((framework.dep === "ios" && (yield* (yield* HostCapability).xcode)) ||
      framework.dep === "android") &&
    ctx.nativeContinuation;
  const lines = [
    `\n  Set up Clerk for ${framework.name}:`,
    `    ${framework.name} requires API keys — set them up manually:`,
    `    ${native || "clerk init --app <app_id>"}`,
    // Swift and Kotlin apps configure the key in source; there's no env file to pull into.
    ...(native ? [] : ["    clerk env pull"]),
  ];
  return yield* (yield* Log).info(lines.map(dim).join("\n"));
});

// --- Strategy ---

type InitStrategy = "keyless" | "manual" | "authenticate";

// Picks how `clerk init` will reach a working Clerk setup:
// - "keyless"      → temporary development keys, no login. Forced via `--accountless` or `--template`
//                    (unless `--login` or `--app` asks for a real app), or the default
//                    for unauthenticated runs on a keyless-capable framework (human bootstrap and
//                    all agent runs). A legacy `.clerk/keyless.json` breadcrumb lets the next
//                    `clerk auth login` claim the app automatically.
// - "manual"       → agent mode on a non-keyless framework without a real app target — scaffold
//                    locally and print guidance instead of running OAuth.
// - "authenticate" → log in (interactively if needed) and link a real Clerk application. Forced
//                    via `--login`, and the default whenever accountless setup doesn't apply.
const pickStrategy = Effect.fn("init.pickStrategy")(function* ({
  optsAccountless,
  optsTemplate,
  optsLogin,
  agent,
  authed,
  isBootstrap,
  hasRealAppTarget,
  framework,
}: {
  optsAccountless: boolean;
  optsTemplate: boolean;
  optsLogin: boolean;
  agent: boolean;
  authed: boolean;
  isBootstrap: boolean;
  hasRealAppTarget: boolean;
  framework: FrameworkInfo;
}) {
  if (optsAccountless) {
    if (!framework.supportsKeyless) {
      return yield* usageError(
        `--accountless is not supported for ${framework.name}. Run \`clerk auth login\` and use \`clerk init --app <app_id>\` instead.`,
      );
    }
    return "keyless" as InitStrategy;
  }
  if (optsLogin || hasRealAppTarget) return "authenticate" as InitStrategy;
  // `--template` only shapes a new accountless app, so it implies `--accountless`. Unsupported
  // frameworks fall through, and `assertKeylessOnlyFlags` rejects the flag with the reason.
  if (optsTemplate && framework.supportsKeyless) return "keyless" as InitStrategy;
  if (agent && !framework.supportsKeyless) return "manual" as InitStrategy;
  if (!authed && framework.supportsKeyless && (agent || isBootstrap)) {
    return "keyless" as InitStrategy;
  }
  return "authenticate" as InitStrategy;
});

type KeylessRunOptions = {
  template?: KeylessTemplate;
  /** Escape hatch for "give me a fresh one": mint a new app even if an unclaimed one already exists. */
  fresh: boolean;
  /** Agent mode and `-y` both skip y/n prompts, so both must default to *not* replacing. */
  skipConfirm: boolean;
};

const runStrategy = Effect.fn("init.runStrategy")(function* (
  strategy: InitStrategy,
  ctx: ProjectContext,
  keylessOptions: KeylessRunOptions,
) {
  switch (strategy) {
    case "manual":
      return yield* printBootstrapManualSetupInfo(ctx);
    case "authenticate":
      return yield* envPullProgram({ file: ctx.envFile, cwd: ctx.cwd });
    case "keyless":
      return yield* setupKeylessApp(ctx.cwd, ctx.framework.dep, ctx.envFile, keylessOptions);
  }
});

// --- Auth ---

const resolveAuthLabel = Effect.gen(function* () {
  if (Option.isSome((yield* Environment).platformApiKey)) return "Using API key";

  const email = yield* getAuthenticatedEmail;
  // A session the userinfo response gave no email for signs in again.
  if (Option.isSome(email) && email.value) return `Logged in as ${email.value}`;

  yield* authLoginProgram({ showNextSteps: false });
  return "";
});

const authenticateAndLink = Effect.fn("init.authenticateAndLink")(function* (
  cwd: string,
  app: string | undefined,
  createIfMissing: string | undefined,
  linkOptions: { showNextSteps?: false } = {},
) {
  const log = yield* Log;
  const label = yield* resolveAuthLabel;
  const profile = Option.getOrUndefined(yield* (yield* CliConfig).resolveProfile(cwd));

  const alreadyOnRequestedApp = profile && (!app || profile.profile.appId === app);

  if (label && alreadyOnRequestedApp) {
    yield* log.info(dim(`${label} · Linked to ${profile.profile.appId}`));
    return;
  }

  if (label) {
    yield* log.info(dim(label));
  }

  yield* linkProgram({ skipIfLinked: true, app, cwd, createIfMissing, ...linkOptions });
});

// --- Keyless app setup ---

/**
 * A legacy `.clerk/keyless.json` breadcrumb means an earlier run already minted an
 * unclaimed accountless application for this project — its claim token, and the
 * local means of claiming or reaching it, only exist as long as that
 * breadcrumb (and the env keys pointing at it) survive. The same is true of
 * an application a Clerk SDK minted for itself in `.clerk/.tmp/keyless.json`
 * (running `next dev` with no keys configured), so both files count as "an
 * app already exists here". Re-running init must not silently mint a
 * replacement and orphan either one, so this asks before ever touching it:
 * human mode confirms (default: keep); agent mode and `-y` both keep it too,
 * since neither can consent to a destructive default. `--fresh` is the
 * explicit "I know, replace it anyway" escape hatch.
 */
const shouldKeepExistingKeyless = Effect.fn("init.shouldKeepExistingKeyless")(function* (
  cwd: string,
  skipConfirm: boolean,
  fresh: boolean,
) {
  if (fresh) return false;

  const existing = Option.getOrUndefined(yield* (yield* Keyless).read(cwd));
  const sdkApp = existing ? undefined : Option.getOrUndefined(yield* readSdkKeylessApp(cwd));
  if (!existing && !sdkApp?.secretKey) return false;

  const replace = yield* (yield* Prompts).confirm({
    message: existing
      ? `This project already has an unclaimed accountless application (created ${existing.createdAt}). Replace it with a new one?`
      : "This project already has an unclaimed accountless application (minted by its Clerk SDK in `.clerk/.tmp/keyless.json`). Replace it with a new one?",
    default: false,
    // `-y` and agent mode answer with the default, keeping it.
    answeredBy: { flag: "--yes", value: skipConfirm ? Option.some(false) : Option.none() },
  });
  return !replace;
});

const setupKeylessApp = Effect.fn("init.setupKeylessApp")(function* (
  cwd: string,
  frameworkDep: string,
  envFile: string,
  { template, fresh, skipConfirm }: KeylessRunOptions,
) {
  const keyless = yield* Keyless;
  const output = yield* Output;
  const log = yield* Log;

  if (yield* shouldKeepExistingKeyless(cwd, skipConfirm, fresh)) {
    return yield* printExistingKeylessInfo(envFile);
  }

  // Any other failure leaves the rest of init to run; Ctrl-C is an
  // interruption, not a failure, so it still stops the run with its own exit
  // code. An application without its keys stops init.
  yield* Effect.gen(function* () {
    const app = yield* output.withSpinner(
      template
        ? `Creating development application (${template})...`
        : "Creating development application...",
      keyless.createAccountlessApp(frameworkDep, template),
    );

    // Half a key pair is worse than none: stop init rather than write it.
    if (!app.publishable_key || !app.secret_key) {
      const missing = (["publishable_key", "secret_key"] as const).filter((field) => !app[field]);
      return yield* new InitError({
        message: `Clerk returned an incomplete keyless application (missing ${missing.join(" and ")}). No keys were written to ${envFile}. Try again, or run \`clerk init\` with an account.`,
        code: ERROR_CODE.KEYLESS_APP_INCOMPLETE,
      });
    }

    yield* keyless.writeKeys(cwd, {
      publishableKey: app.publishable_key,
      secretKey: app.secret_key,
    });

    const claimToken = yield* Effect.try({
      try: () => {
        if (app.claim_url === undefined) throw new Error("The response had no claim_url");
        return parseClaimToken(app.claim_url);
      },
      catch: (cause) => new InitStepError({ cause }),
    });
    yield* keyless.write(cwd, claimToken);
    yield* printKeylessInfo(envFile);
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        // An incomplete application stops init; every other failure only warns.
        if (error._tag === "InitError") return yield* error;
        yield* log.debug(`Could not create accountless app: ${failureMessage(error)}`);
        const prefix =
          error._tag === "BapiTimeoutError"
            ? "Could not reach api.clerk.com within 15s."
            : "Could not set up development keys.";
        yield* log.warn(
          `${prefix} Run \`clerk auth login\` then \`clerk link\` to connect your app manually.`,
        );
      }),
    ),
  );
});

// --- Detect & install ---

const scaffoldAndWrite = Effect.fn("init.scaffoldAndWrite")(function* (
  cwd: string,
  ctx: ProjectContext,
  skipConfirm: boolean,
) {
  const log = yield* Log;
  const plan = yield* scaffold(ctx);
  const hasChanges = plan.actions.some((a) => a.type !== "skip");

  // Fully-clean re-run: signal to init() to skip env pull / skills install.
  if (!hasChanges && plan.postInstructions.length === 0) {
    return { alreadySetUp: true };
  }

  if (!hasChanges) {
    yield* log.info(dim("\nNo files to scaffold, but:"));
    for (const instr of plan.postInstructions) {
      yield* log.info(dim(`  • ${instr}`));
    }
    return { alreadySetUp: false };
  }

  if (yield* checkGitDirty(cwd)) {
    yield* log.warn("You have uncommitted changes");
    yield* log.info(dim("Consider committing first so you can review what clerk init creates.\n"));
  }

  const proceed = yield* previewAndConfirm(plan, skipConfirm);
  if (!proceed) return yield* new UserAbortError();

  if (plan.additionalDeps?.length) {
    yield* installDeps(ctx, plan.additionalDeps);
  }

  const writtenFiles = yield* writePlan(cwd, plan);
  yield* runFormatters(ctx, writtenFiles);

  const findings = yield* (yield* Output).withSpinner(
    "Scanning for issues...",
    scanForIssues(cwd, ctx.framework.dep),
  );
  yield* printOutro(plan, findings);

  return { alreadySetUp: false };
});

const detectAndInstall = Effect.fn("init.detectAndInstall")(function* (
  cwd: string,
  ctx: ProjectContext,
  skipConfirm: boolean,
) {
  const log = yield* Log;
  const telemetry = yield* Telemetry;
  const variantLabel = ctx.variant ? ` (${ctx.variant})` : "";
  yield* log.info(`\nDetected ${bold(ctx.framework.name)}${variantLabel}`);

  yield* reportAuthLibraries(ctx.deps);
  yield* log.blank;

  if (ctx.existingClerk) {
    yield* log.info(dim(`${ctx.framework.sdk} is already installed`));
  } else if (isNpmFramework(ctx.framework)) {
    yield* telemetry.setStage("install");
    yield* installSdk(ctx);
  }
  // Non-npm ecosystems (Swift Package Manager, Gradle) can't be installed by a
  // package manager here — the framework's scaffold plan prints install steps.

  yield* telemetry.setStage("scaffold");
  return yield* scaffoldAndWrite(cwd, ctx, skipConfirm);
});

/**
 * `clerk init` as an Effect program.
 *
 * The frame is opened and closed by hand rather than with `withGutter`:
 * native Apple setup closes it itself, and a failed run leaves it open for
 * the error that follows, as it always has.
 */
export const initProgram = Effect.fn("init")(function* (
  options: InitOptions = {},
  cwd: string = process.cwd(),
) {
  const { isAgent: agent } = yield* Mode;
  const telemetry = yield* Telemetry;
  const output = yield* Output;
  const log = yield* Log;

  yield* telemetry.setStage("flags");
  const optsAccountless = options.accountless === true || options.keyless === true;
  if (options.keyless) {
    yield* log.warn("`--keyless` is deprecated. Use `--accountless` instead.");
  }
  yield* assertUsableFlags(options, agent, optsAccountless);

  const androidFlags = ANDROID_FLAGS.filter(([key]) => options[key] != null).map(
    ([, flag]) => flag,
  );
  // macOS apps use the iOS (Swift) setup; the value only picks which starter to create. A
  // platform's own flags select its setup even when the directory has no root marker.
  const frameworkOverride = options.framework
    ? (lookupFramework(options.framework === MACOS ? "ios" : options.framework) ?? undefined)
    : options.xcodeProject
      ? (lookupFramework("ios") ?? undefined)
      : androidFlags.length
        ? (lookupFramework("android") ?? undefined)
        : undefined;
  // Before any bootstrap, so an unsupported flag never leaves a new project behind.
  if (frameworkOverride) yield* assertFrameworkFlags(options, frameworkOverride);

  const appleFlags = APPLE_FLAGS.filter(([key]) => options[key] != null).map(([, flag]) => flag);
  // iOS and macOS have no accountless setup, so a native starter rejects these before writing.
  const accountlessFlags = [
    optsAccountless && "--accountless",
    options.template != null && "--template",
    options.fresh && "--fresh",
  ].filter((flag): flag is string => Boolean(flag));
  const appleStarter =
    options.starter === true && (options.framework === "ios" || options.framework === MACOS);
  const nativeStarter =
    appleStarter || (options.starter === true && options.framework === "android");
  // Before the link checks below, whose advice (--app) these flags would contradict.
  if (nativeStarter && accountlessFlags.length)
    return yield* rejectAccountlessNative(accountlessFlags);
  // In agent mode, implicitly enable --yes to skip all confirmation prompts.
  const overrides: BootstrapOverrides = {
    skipConfirm: options.yes || agent,
    pmOverride: options.pm,
    nameOverride: options.name,
    json: options.json,
    ...(accountlessFlags.length && { accountlessFlags }),
    ...((appleFlags.length || options.framework === MACOS) && {
      apple: {
        platform: options.framework === MACOS ? "macos" : undefined,
        bundleId: options.bundleId,
        teamId: options.teamId,
        signInWithApple: options.signInWithApple,
        flags: appleFlags,
      },
    }),
    ...(androidFlags.length && {
      android: { applicationId: options.androidPackage, flags: androidFlags },
    }),
    ...(options.prebuiltAuthUi && { nativeFlags: ["--prebuilt-auth-ui"] }),
  };

  yield* output.intro("Setting up Clerk");

  yield* telemetry.setStage("detect");
  // Only an existing native project supports these outside a new starter, so they
  // skip project creation instead of being rejected after it.
  const existingProjectFlags = [
    options.dryRun && "--dry-run",
    options.json && !options.starter && "--json",
    options.prebuiltAuthUi && !options.starter && "--prebuilt-auth-ui",
    ...(options.starter ? [] : appleFlags),
    ...(options.starter ? [] : androidFlags),
  ].filter((flag): flag is string => Boolean(flag));
  // A new app inside a repository linked elsewhere would move the whole repository's link, so an
  // agent hears about it before anything is written. A native starter asks once its own answers
  // are valid, so an agent never settles the link for a name or folder it then rejects.
  const linkChecks = (projectDir?: string) =>
    Effect.gen(function* () {
      if (options.app) return yield* assertLinkKept(cwd, options, { newProject: true });
      yield* assertApplicationChosen(cwd, options);
      // A link left for a folder of the same name (since removed) would be inherited too.
      if (projectDir) yield* assertApplicationChosen(projectDir, options, { exact: true });
    });
  if (nativeStarter && agent) overrides.beforeWrite = linkChecks;
  else if (options.starter && agent && options.app) yield* linkChecks();
  const { ctx, bootstrap } = yield* (
    existingProjectFlags.length
      ? resolveExistingProjectContext(cwd, frameworkOverride, overrides, existingProjectFlags)
      : options.starter
        ? handleStarter(cwd, frameworkOverride, overrides, options)
        : resolveProjectContext(cwd, frameworkOverride, overrides)
  ).pipe(
    Effect.tapError((error) =>
      options.json && error._tag === "NativeStarterInputError"
        ? log.data(
            JSON.stringify({
              status: "input-required",
              appIntegrationComplete: false,
              input: describeStarterInput(error),
            }),
          )
        : Effect.void,
    ),
  );

  if (bootstrap) {
    ctx.isBootstrap = true;
  }
  ctx.xcode = ctx.framework.dep === "ios" && (yield* (yield* HostCapability).xcode);

  yield* assertFrameworkFlags(options, ctx.framework);
  const appleOptions: AppleInitOptions = {
    ...options,
    root: ctx.cwd,
    agent,
    ...(bootstrap?.apple && starterAppleOptions(options, { ...bootstrap, apple: bootstrap.apple })),
  };
  const androidOptions: AndroidInitOptions = {
    ...options,
    root: ctx.cwd,
    agent,
    ...(bootstrap?.android &&
      starterAndroidOptions(options, { ...bootstrap, android: bootstrap.android })),
  };
  const newApp = appleOptions.starterProject ?? androidOptions.starterProject;
  // A new app's guidance and its JSON statuses name the same command.
  if (ctx.framework.dep === "ios")
    ctx.nativeContinuation = newApp?.continuation ?? appleContinuation(options);
  else if (ctx.framework.dep === "android")
    ctx.nativeContinuation = newApp?.continuation ?? androidContinuation(options);
  // Only native setup supports a dry run; it inspects without signing in.
  if (options.dryRun)
    return yield* ctx.framework.dep === "android"
      ? androidInit(androidOptions, undefined)
      : appleInit(appleOptions, undefined);

  yield* enrichProjectContext(ctx);

  // Skip auth-related I/O entirely when the user opted into accountless setup (`--template`
  // implies it) — those values are not consumed once the strategy resolves to "keyless".
  //
  // Agent mode has no way to recover if this lies: a human who turns out to be
  // unauthenticated just gets prompted to log in, but an agent that trusts a
  // stale/broken credential ends up blocked on an interactive browser OAuth
  // round-trip it can never complete. So agent mode validates the credential
  // (it can fall back to keyless) instead of trusting mere presence.
  yield* telemetry.setStage("strategy");
  const skipAuthLookup = optsAccountless || options.template != null;
  const authed = skipAuthLookup
    ? false
    : agent
      ? yield* isAuthenticatedForAgent
      : yield* isAuthenticated;
  const linkedProfile =
    !skipAuthLookup && agent && !options.app
      ? Option.getOrUndefined(yield* (yield* CliConfig).resolveProfile(ctx.cwd))
      : undefined;
  const hasRealAppTarget = Boolean(options.app || linkedProfile);

  const strategy = yield* pickStrategy({
    optsAccountless,
    optsTemplate: options.template != null,
    optsLogin: options.login === true,
    agent,
    authed,
    isBootstrap: bootstrap != null,
    hasRealAppTarget,
    framework: ctx.framework,
  });

  yield* assertKeylessOnlyFlags(options, strategy, Boolean(ctx.framework.supportsKeyless));

  if (strategy === "authenticate") {
    yield* telemetry.setStage("link");
    yield* output.bar;
    const createIfMissing = agent
      ? bootstrap?.projectName.trim()
        ? projectNameFrom(ctx.cwd, bootstrap.projectName)
        : yield* (yield* ProjectFiles).projectName(ctx.cwd)
      : undefined;
    // A project init generated without --starter (a blank directory) had no check before it was
    // written, so it's checked now, as itself. A --starter app was checked before writing.
    if (!options.starter && agent && options.app) yield* assertLinkKept(ctx.cwd, options);
    yield* authenticateAndLink(
      ctx.cwd,
      options.app,
      createIfMissing,
      // Native setup continues right after linking, so link's `clerk env pull` advice doesn't apply.
      ctx.xcode || ctx.framework.dep === "android" ? { showNextSteps: false } : {},
    ).pipe(
      // The new app is already on disk; say where, and how to finish it, instead of only failing.
      // A defect counts too: main's catch saw every throw.
      Effect.tapCause((cause) =>
        options.json && newApp && !Cause.hasInterruptsOnly(cause)
          ? log.data(JSON.stringify(setupInterrupted(newApp, Cause.squash(cause)), null, 2))
          : Effect.void,
      ),
    );
  }

  // Native setup edits the Xcode or Gradle project and registers the app instead of
  // scaffolding files and pulling keys into an env file.
  const native = ctx.framework.dep === "android" ? "android" : ctx.xcode ? "ios" : undefined;
  if (native && strategy === "authenticate") {
    const linked = yield* (yield* CliConfig).resolveProfile(ctx.cwd);
    if (Option.isNone(linked)) {
      return yield* new NotLinkedError({
        message: "Link a Clerk application before native setup.",
      });
    }
    if (native === "ios") {
      const { appId, appName } = linked.value.profile;
      const repoRoot = Option.getOrUndefined(yield* (yield* Git).repoRoot(ctx.cwd));
      // Outside a repository, relinking a folder covered by a parent's link gives it a link of its
      // own (as `clerk link` keys it), and leaves the parent's link alone.
      const relinkEffect = repoRoot
        ? `this switches the link for every project in ${repoRoot}`
        : linked.value.path === ctx.cwd
          ? `this switches the link for ${ctx.cwd}`
          : `this gives ${ctx.cwd} a link of its own, leaving ${linked.value.path}'s`;
      return yield* appleInit(
        {
          ...appleOptions,
          link: { ...(appName && { appName }), scope: repoRoot ?? linked.value.path, relinkEffect },
          // Switching the link is what the user agrees to here, so an agent's command carries
          // --relink; people at a terminal confirm it at `clerk link`'s own prompt instead.
          retryCommand: (app) =>
            options.json || agent
              ? appleContinuation({ ...options, relink: true }, undefined, app)
              : appleContinuation({ ...options, relink: false }, undefined, app, { json: false }),
        },
        appId,
      );
    }
    const fallback = yield* androidInit(androidOptions, linked.value.profile.appId).pipe(
      Effect.as(undefined),
      // A layout the engine won't edit gets what it got before native setup: the key in the env
      // file and the manual steps, with the reason up front. Anything else is a real failure.
      Effect.catchTag("AndroidUnsupportedLayoutError", (error) => Effect.succeed(error)),
    );
    if (!fallback) return;
    ctx.nativeFallback = fallback.reason;
    yield* log.warn(fallback.message);
    yield* log.info(
      "Pulling the publishable key into the env file and printing the manual steps instead.",
    );
  }
  // An agent that asked for JSON gets the usual "choose an app" guidance as data.
  if (ctx.framework.dep === "ios" && strategy === "manual" && options.json) {
    yield* log.data(JSON.stringify(applicationRequired(ctx.nativeContinuation, newApp), null, 2));
    yield* telemetry.setStage("done");
    return;
  }
  if (ctx.framework.dep === "android" && strategy === "manual" && options.json) {
    yield* log.data(
      JSON.stringify(
        nativeApplicationRequired(ctx.nativeContinuation, "Android project", newApp),
        null,
        2,
      ),
    );
    yield* telemetry.setStage("done");
    return;
  }

  // Short-circuit on a fully-clean re-run so env pull / skills prompt don't
  // execute when there's nothing to do.
  // Bootstrap implies consent — the user already opted into project creation, so
  // skip the scaffold "Proceed?" prompt as well.
  const skipScaffoldConfirm = overrides.skipConfirm || bootstrap != null;
  const { alreadySetUp } = yield* detectAndInstall(ctx.cwd, ctx, skipScaffoldConfirm);

  // `--template` asks for an application, not files, so it still runs the strategy
  // when the scaffold has nothing left to do.
  if (alreadySetUp && !options.template) {
    yield* telemetry.setStage("already_set_up");
    yield* log.success("\nClerk is already set up in this project.");
    if (agent && strategy === "manual") {
      yield* printBootstrapManualSetupInfo(ctx);
    }
    yield* output.outro("Done");
    return;
  }

  yield* telemetry.setStage("keys");
  yield* output.bar;
  yield* runStrategy(strategy, ctx, {
    template: options.template,
    fresh: options.fresh === true,
    skipConfirm: overrides.skipConfirm,
  });
  // The fallback is a status of its own for agents, not a bare error: the key is in place.
  if (options.json && ctx.nativeFallback)
    yield* log.data(
      JSON.stringify(
        {
          status: "manual-setup-required",
          appIntegrationComplete: false,
          reason: ctx.nativeFallback,
          envFile: ctx.envFile,
          next: androidManualSteps(ctx.envFile),
        },
        null,
        2,
      ),
    );

  // Native platforms (iOS/Android) have no npx/Node toolchain to run `skills add` with.
  if (options.skills !== false && isNpmFramework(ctx.framework)) {
    yield* telemetry.setStage("skills");
    yield* output.bar;
    yield* installSkills(ctx.cwd, ctx.framework.dep, ctx.packageManager, overrides.skipConfirm);
  }

  // Next steps print last so they stay on screen as the final thing the user sees.
  if (bootstrap) {
    yield* output.bar;
    yield* printBootstrapNextSteps(bootstrap, strategy === "keyless", options);
  }

  yield* telemetry.setStage("done");
  yield* output.outro("Done");
});

/**
 * Commander action for `clerk init`.
 */
export async function init(options: InitOptions = {}): Promise<void> {
  await runCliEffect(initProgram(options), MainLayer);
}
