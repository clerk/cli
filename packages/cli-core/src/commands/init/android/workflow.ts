import type { FileAction } from "../frameworks/types.ts";
import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";
import { AndroidGoogleCredentialsRequiredError, failureMessage } from "../../../lib/errors.ts";
import { Git } from "../../../lib/git.ts";
import {
  assertAbsent,
  assertUnchanged,
  createFile,
  removeBackup,
  removeEmptyBackupFolders,
  replaceProject,
  rollbackFiles,
  snapshotFile,
  type AppliedFile,
  type FileSnapshot,
} from "./files.ts";
import { integrationHandoff } from "./handoff.ts";
import {
  describeIdentity,
  discoverIdentity,
  identityRequired,
  type IdentityDiscovery,
} from "./identity.ts";
import {
  applyGoogleConnection,
  auditGoogleConnection,
  auditGoogleHealth,
  googleCloudSteps,
  type GoogleCredentials,
  type GooglePlan,
} from "./native-google.ts";
import { planAndroidSetup, writes, type AndroidPlan } from "./plan.ts";
import { planStarter, type StarterPlan } from "./starter.ts";
import { inspectAndroidProject, type Inspection, type InspectOptions } from "./project.ts";
import {
  applyRemote,
  auditRemote,
  resolveInstance,
  revalidateRemote,
  type RemotePlan,
} from "./remote.ts";
import {
  CLERK_ANDROID_KOTLIN_MINIMUM,
  kotlinHealth,
  sdkHealth,
  sdkInstalled,
  type Check,
} from "./sdk.ts";
import { parse, setupError } from "./types.ts";

export interface RemoteSelection {
  applicationId: string;
  instanceId?: string;
}

export interface SetupOptions extends InspectOptions {
  remote?: RemoteSelection;
  /** Fingerprints passed with --android-fingerprint, in any accepted spelling. */
  fingerprints?: string[];
  /** Whether to read the debug keystore; a dry run or doctor without keytool leaves it out. */
  readDebugKeystore?: boolean;
  /** Replace the unchanged Compose starter's MainActivity with the prebuilt sign-in screen. */
  signInUI?: boolean;
  /** Whether the starter recipe may be planned at all; doctor turns it off. */
  starter?: boolean;
  /** Configure Clerk's Google connection for native Sign in with Google; false declines. */
  signInWithGoogle?: boolean;
  /** The Google Web client, when the connection has none yet. Never reported back. */
  googleCredentials?: GoogleCredentials;
  /** Read the Google connection when Sign in with Google wasn't asked for, to warn about it. */
  checkGoogleConnection?: boolean;
  inspectOnly?: boolean;
  progress?: (message: string) => Effect.Effect<void>;
  /** An inspection of the same project taken earlier (say, before prompting). */
  inspection?: Inspection;
}
export interface SetupPreview {
  inspection: Inspection;
  local: AndroidPlan;
  remote?: RemotePlan;
  identity?: IdentityDiscovery;
  progress?: (message: string) => Effect.Effect<void>;
  dirtyFiles: string[];
  /** Files git reported clean before setup, so it can restore them and their backups can go. */
  cleanGitFiles: string[];
  sdk: FileAction;
  sdkCheck: Check;
  kotlinCheck: Check;
  /** The development publishable key the plan writes, once an application is chosen. */
  publishableKey?: string;
  starter?: StarterPlan;
  signInUIRequested: boolean;
  google?: GooglePlan;
  googleRequested: boolean;
  googleWarning?: string;
  /** Held for apply only; never described or reported. */
  googleCredentials?: GoogleCredentials;
  /** What only the user can do in Google Cloud, with this project's values. */
  googleCloudSteps?: string[];
}

/** Whether the module uses (or this setup installs) clerk-android-ui, which renders a Google button. */
export function usesUiArtifact(inspection: Inspection): boolean {
  return inspection.sdk === "ui" || inspection.dependencies.some((item) => item.product === "ui");
}

/** Sign in with Google needs the Web client's ID and secret, which only the user has. */
export function googleCredentialsRequired(
  plan: GooglePlan,
  identity: IdentityDiscovery,
  steps: string[],
  frontendHost: string,
): AndroidGoogleCredentialsRequiredError {
  return new AndroidGoogleCredentialsRequiredError({
    message:
      "Native Sign in with Google needs the Google Web client ID and secret: pass --google-client-id and --google-client-secret-file (a path, or - for standard input), or rerun clerk init at a terminal to be asked for them.",
    plan,
    identity,
    steps,
    frontendHost,
  });
}

/** What an {@link AndroidGoogleCredentialsRequiredError} carries, as the workflow built it. */
export const requiredGoogleCredentials = (error: AndroidGoogleCredentialsRequiredError) => ({
  plan: error.plan as GooglePlan,
  identity: error.identity as IdentityDiscovery,
  steps: [...error.steps],
  frontendHost: error.frontendHost,
});

/** The files a plan may rewrite, as inspected. */
export function planSnapshots(inspection: Inspection): FileSnapshot[] {
  return [
    inspection.build,
    inspection.manifest,
    ...(inspection.catalog ? [inspection.catalog] : []),
    ...(inspection.application.source ? [inspection.application.source] : []),
    ...(inspection.keyResource.snapshot ? [inspection.keyResource.snapshot] : []),
  ];
}

export const prepareSetup = Effect.fn("android.prepareSetup")(function* (options: SetupOptions) {
  const git = yield* Git;
  const inspection =
    options.inspection && options.inspection.sdk === options.sdk
      ? options.inspection
      : yield* inspectAndroidProject(options);
  const sdkCheck = sdkHealth(inspection.dependencies, inspection.minimumVersion);
  const kotlinCheck = kotlinHealth(inspection.kotlin, CLERK_ANDROID_KOTLIN_MINIMUM);
  if (kotlinCheck.status === "fail" && !options.inspectOnly)
    return yield* setupError(`${kotlinCheck.message} ${kotlinCheck.remedy ?? ""}`.trim());
  // The instance first: its key is part of the local plan, and a wrong link should stop early.
  const instance = options.remote ? yield* resolveInstance(options.remote) : undefined;
  const identity = options.remote
    ? yield* discoverIdentity(
        inspection.selection,
        options.fingerprints,
        options.readDebugKeystore !== false,
      )
    : undefined;
  const remote =
    instance && identity
      ? yield* auditRemote({
          ...instance,
          packageName: identity.applicationId,
          fingerprints: identity.fingerprints,
        })
      : undefined;
  // Registering needs a fingerprint: assetlinks.json, which passkeys need, is served from them.
  if (remote?.actions.includes("register-application") && !identity!.fingerprints.length)
    return yield* identityRequired(identity!);
  if (options.signInWithGoogle && !remote)
    return yield* setupError(
      "Native Sign in with Google requires an explicitly selected Clerk application.",
    );
  const steps =
    remote && identity
      ? googleCloudSteps({
          packageName: identity.applicationId,
          sha1: identity.debug.sha1,
          frontendHost: remote.context.frontendHost,
        })
      : undefined;
  let google: GooglePlan | undefined;
  let googleWarning: string | undefined;
  if (options.signInWithGoogle && remote && identity) {
    google = yield* auditGoogleConnection({
      applicationId: remote.context.applicationId,
      instanceId: remote.context.instanceId,
    });
    if (google.status === "blocked")
      return yield* setupError(
        `The Google connection needs review in Clerk before setup can proceed: ${google.blockers.map((blocker) => blocker.message).join(" ")}`,
      );
    // An existing Web client is kept, never replaced, so a different one passed here would be
    // dropped while the run still ended as configured, with Clerk serving the old client ID.
    if (
      options.googleCredentials &&
      google.current?.clientId &&
      google.current.clientId !== options.googleCredentials.clientId
    )
      return yield* setupError(
        `Clerk's Google connection already uses the Web client ${google.current.clientId}, not the one passed (${options.googleCredentials.clientId}). clerk init keeps an existing Web client: replace it in the Clerk Dashboard, or rerun without the Google client options to keep it.`,
      );
    if (
      google.status === "ready" &&
      google.credentials === "required" &&
      !options.googleCredentials
    )
      return yield* googleCredentialsRequired(
        google,
        identity,
        steps!,
        remote.context.frontendHost,
      );
  } else if (options.checkGoogleConnection && remote && !options.signInWithGoogle) {
    const healthCheck = yield* auditGoogleHealth({
      applicationId: remote.context.applicationId,
      instanceId: remote.context.instanceId,
    }).pipe(Effect.option);
    if (healthCheck._tag === "None")
      googleWarning =
        "Google provider settings could not be checked. Review them in Clerk or rerun setup when account access is restored.";
    else {
      const health = healthCheck.value;
      // Google on without a Web client is the one state that fails silently on device: the SDK
      // needs the client ID Clerk serves as the One Tap client ID.
      if (health.current?.enabled && health.credentials === "required")
        googleWarning =
          options.signInWithGoogle === false
            ? "Google is enabled for this Clerk instance but has no Web client ID, and Sign in with Google was declined. Native Google sign-in fails on Android until a Web client is configured; rerun with --sign-in-with-google."
            : "Google is enabled for this Clerk instance but has no Web client ID. Native Google sign-in fails on Android until a Web client is configured; rerun with --sign-in-with-google.";
      else if (health.status === "blocked")
        googleWarning =
          "The enabled Google connection needs review in Clerk; rerun with --sign-in-with-google to review its setup.";
    }
  }
  // An SDK below the baseline is reported, not replaced: the dependency lines and their catalog
  // entries stay out, while the rest of the build-script plan (the minSdk raise) still applies.
  const local = yield* parse(() =>
    planAndroidSetup(
      inspection,
      instance?.publishableKey,
      sdkCheck.status === "fail" ? { skipDependencies: sdkCheck.message } : {},
    ),
  );
  if (options.signInUI && options.sdk !== "ui")
    return yield* setupError(
      "The prebuilt sign-in screen requires clerk-android-ui; use --android-sdk ui.",
    );
  const starter =
    options.starter !== false && !options.inspectOnly
      ? yield* planStarter(inspection, options.signInUI === true)
      : undefined;
  if (starter) local.actions.push(...starter.actions);
  if (starter?.reason && options.signInUI) local.postInstructions.push(starter.reason);
  const { root } = inspection.selection;
  for (const snapshot of [...planSnapshots(inspection), ...(starter?.snapshots ?? [])])
    yield* assertUnchanged(root, snapshot);
  // A non-Git project can still be edited; a backup is always created.
  const gitStatuses = yield* Effect.forEach(
    local.actions.filter(writes),
    (action) =>
      Effect.map(git.fileStatus(root, action.path), (status) => [action.path, status] as const),
    { concurrency: "unbounded" },
  );
  const dirtyFiles = gitStatuses.filter(([, status]) => status === "dirty").map(([path]) => path);
  const cleanGitFiles = gitStatuses
    .filter(([, status]) => status === "clean")
    .map(([path]) => path);
  if (!remote)
    local.postInstructions.push(
      "Native registration was not selected. Enable Native API and register the applicationId and signing fingerprints on the Native Applications page.",
    );
  if (remote?.blocker) local.postInstructions.push(remote.blocker);
  if (identity?.debug.status !== "found" && identity?.issues.length)
    local.postInstructions.push(...identity.issues);
  if (kotlinCheck.status !== "pass") local.postInstructions.push(kotlinCheck.message);
  return {
    inspection,
    local,
    remote,
    identity,
    progress: options.progress,
    dirtyFiles,
    cleanGitFiles,
    sdk: local.sdk,
    sdkCheck,
    kotlinCheck,
    publishableKey: instance?.publishableKey,
    starter,
    signInUIRequested: options.signInUI === true,
    google,
    googleRequested: options.signInWithGoogle === true,
    googleWarning,
    googleCredentials: options.googleCredentials,
    googleCloudSteps: options.signInWithGoogle ? steps : undefined,
  } satisfies SetupPreview as SetupPreview;
});

// This is the review surface. Keys are deliberately omitted.
export function describePreview(preview: SetupPreview) {
  const { selection } = preview.inspection;
  return {
    context: {
      root: selection.root,
      module: selection.module,
      namespace: selection.namespace,
      applicationId: selection.applicationId,
      applicationIdSource: selection.applicationIdSource,
      sdk: preview.inspection.sdk,
    },
    existingGitChanges: preview.dirtyFiles,
    coverage: {
      inspected: [preview.inspection.build.path, preview.inspection.manifest.path],
      minSdk: preview.inspection.minSdk.value,
      kotlin: preview.inspection.kotlin.version ?? preview.inspection.kotlin.source,
      agp: preview.inspection.agp.version,
    },
    sdk: {
      dependency: preview.sdk.type === "skip" ? preview.sdk.skipReason : "Installation planned",
      version: preview.sdkCheck,
      kotlin: preview.kotlinCheck,
    },
    appIntegrationComplete: false,
    identity: preview.identity ? describeIdentity(preview.identity) : undefined,
    sourceIntegration: preview.starter?.tasks.length
      ? "Apply or verify the unchanged Compose starter recipe"
      : preview.local.initializes
        ? "Clerk is initialized in the Application subclass"
        : "Complete the source-integration handoff",
    files: preview.local.actions.map((action) =>
      action.type === "skip"
        ? { path: action.path, status: action.skipReason }
        : { path: action.path, status: action.description },
    ),
    remote: preview.remote
      ? {
          application: preview.remote.context.applicationId,
          instance: preview.remote.context.instanceId,
          packageName: preview.remote.context.packageName,
          fingerprints: preview.remote.context.fingerprints,
          actions: preview.remote.actions,
          ...(preview.remote.blocker ? { blocker: preview.remote.blocker } : {}),
        }
      : "Manual Dashboard setup",
    remaining:
      "Complete the source-integration handoff in existing app files and build the module. Review any manual steps.",
    google: preview.google
      ? {
          status: preview.google.status,
          credentials: preview.google.credentials,
          actions: preview.google.actions,
          blockers: preview.google.blockers,
          ...(preview.googleCloudSteps ? { googleCloudSteps: preview.googleCloudSteps } : {}),
        }
      : "Not planned",
  };
}

export interface ApplyResult {
  status:
    | "incomplete"
    | "manual-steps-required"
    | "requires-source-integration"
    | "requires-build-and-verification";
  appIntegrationComplete: false;
  local: "updated" | "unchanged" | "incomplete";
  remote: "verified" | "manual" | "incomplete";
  instructions: string[];
  message?: string;
  backups: string[];
  changedFiles: string[];
  recovery?: { restored: string[]; needsReview: string[] };
  google: "verified" | "manual" | "incomplete";
  handoff: ReturnType<typeof integrationHandoff>;
  /** The native identity registered with Clerk and where its fingerprints came from. */
  identity?: ReturnType<typeof describeIdentity>;
}

export const applySetup = Effect.fn("android.applySetup")(function* (preview: SetupPreview) {
  const git = yield* Git;
  const { root } = preview.inspection.selection;
  const snapshots = [...planSnapshots(preview.inspection), ...(preview.starter?.snapshots ?? [])];
  for (const snapshot of snapshots) yield* assertUnchanged(root, snapshot);
  if (preview.remote) yield* revalidateRemote(preview.remote);
  const actions = preview.local.actions.filter(writes);
  for (const action of actions) {
    if (action.type === "create") yield* assertAbsent(root, action.path);
    else {
      const snapshot = snapshots.find((item) => item.path === action.path);
      if (!snapshot) return yield* setupError("Review a fresh setup plan.", true);
      yield* assertUnchanged(root, snapshot);
    }
  }
  const result: ApplyResult = {
    status: "incomplete",
    appIntegrationComplete: false,
    local: "unchanged",
    backups: [],
    changedFiles: [],
    remote: "manual",
    google: "manual",
    instructions: preview.local.postInstructions,
    handoff: integrationHandoff(
      preview.inspection.selection,
      preview.inspection.sdk,
      preview.publishableKey,
    ),
    ...(preview.identity ? { identity: describeIdentity(preview.identity) } : {}),
  };
  const finish = () => {
    const { application } = preview.inspection;
    const completed: { id: string; detail: string }[] = [];
    const remaining: { id: string; detail: string }[] = [];
    const step = (id: string, done: boolean, detail: string) =>
      (done ? completed : remaining).push({ id, detail });
    const installed =
      preview.sdk.type !== "skip" ||
      sdkInstalled(preview.inspection.dependencies, preview.inspection.sdk);
    step(
      "sdk-dependency",
      result.local !== "incomplete" && installed,
      result.local === "incomplete"
        ? "Local writes stopped; inspect changedFiles and backups before retrying."
        : installed
          ? "The requested Clerk SDK dependency is declared. Gradle sync and compilation remain unverified."
          : preview.sdk.type === "skip"
            ? preview.sdk.skipReason
            : "SDK installation remains incomplete.",
    );
    step(
      "initialize-clerk",
      result.local !== "incomplete" && preview.local.initializes,
      result.local === "incomplete"
        ? "Source edits require review after interrupted local setup."
        : preview.local.initializes
          ? application.initialized === "custom"
            ? "The registered Application subclass initializes Clerk with its own key."
            : "The registered Application subclass initializes Clerk with the development publishable key resource."
          : (application.reason ?? "Initialize Clerk in the registered Application subclass."),
    );
    if (application.initialized === "custom" && preview.publishableKey !== undefined) {
      if (application.customKey === undefined)
        remaining.push({
          id: "publishable-key",
          detail: `${application.className} initializes Clerk with a key clerk init couldn't read (it isn't one string literal passed to Clerk.initialize). Confirm it is the linked development instance's publishable key.`,
        });
      else if (application.customKey !== preview.publishableKey)
        remaining.push({
          id: "publishable-key",
          detail: `${application.className} initializes Clerk with a different publishable key than the linked development instance's. Initialize it with the linked instance's key, or link the application that key belongs to.`,
        });
    }
    step(
      "native-registration",
      result.remote === "verified",
      result.remote === "verified"
        ? "The applicationId and signing fingerprints are registered and Native API is enabled."
        : (preview.remote?.blocker ?? "Complete or reconcile native registration in Clerk."),
    );
    if (preview.identity?.debug.status !== "found" && preview.identity?.issues.length)
      remaining.push({ id: "debug-fingerprint", detail: preview.identity.issues.join(" ") });
    if (preview.sdkCheck.status === "fail")
      remaining.push({ id: "sdk-version", detail: preview.sdkCheck.message });
    if (preview.kotlinCheck.status !== "pass")
      remaining.push({ id: "kotlin-version", detail: preview.kotlinCheck.message });
    if (result.local !== "incomplete")
      for (const id of preview.starter?.tasks ?? [])
        completed.push({
          id,
          detail:
            "Applied or verified the starter recipe in MainActivity; compilation remains unverified.",
        });
    if (preview.googleRequested)
      step(
        "native-google",
        result.google === "verified",
        result.google === "verified"
          ? "Google is enabled for authentication with a Web client ID; the Android SDK reads it as the One Tap client ID."
          : "The Google connection is incomplete; review Clerk settings and rerun clerk init --sign-in-with-google.",
      );
    // Only the UI artifact renders a Google button; an app on the core artifact may never use
    // Google, so the Clerk default (Google on shared credentials) is a warning, not a step.
    if (preview.googleWarning && usesUiArtifact(preview.inspection))
      remaining.push({ id: "google-provider-review", detail: preview.googleWarning });
    const incomplete = [result.local, result.remote, result.google].includes("incomplete");
    result.status = incomplete
      ? "incomplete"
      : remaining.length
        ? "manual-steps-required"
        : "requires-build-and-verification";
    result.handoff = integrationHandoff(
      preview.inspection.selection,
      preview.inspection.sdk,
      preview.publishableKey,
      {
        cliStatus: incomplete
          ? "incomplete"
          : remaining.length
            ? "manual-steps-required"
            : "complete",
        completed,
        remaining,
        changedFiles: result.changedFiles,
        signInUIRequested: preview.signInUIRequested,
        ...(preview.googleCloudSteps
          ? { google: { steps: preview.googleCloudSteps, verified: result.google === "verified" } }
          : {}),
      },
    );
    return result;
  };
  const applied: AppliedFile[] = [];
  const backups = new Map<string, string>();
  const rollback = Effect.gen(function* () {
    result.backups = [...backups.values()];
    result.local = "incomplete";
    result.recovery = yield* rollbackFiles(root, applied);
    result.changedFiles = result.changedFiles.filter(
      (path) => !result.recovery!.restored.includes(path),
    );
    result.recovery.needsReview = [
      ...new Set([...result.recovery.needsReview, ...result.changedFiles]),
    ];
  });
  // Each write is recoverable; this is deliberately not a durable transaction across files. A
  // Ctrl-C lands between writes, never inside one, and rolls back like a failure.
  const written = yield* Effect.uninterruptibleMask((restore) =>
    Effect.forEach(
      actions,
      (action) =>
        Effect.andThen(
          restore(Effect.yieldNow),
          Effect.gen(function* () {
            if (action.type === "create") yield* createFile(root, action.path, action.content);
            else {
              const backup = yield* replaceProject(
                root,
                snapshots.find((item) => item.path === action.path)!,
                action.content,
              );
              if (backup) backups.set(action.path, backup);
            }
            result.changedFiles.push(action.path);
            result.local = "updated";
            const after = yield* snapshotFile(root, action.path);
            if (after.source !== action.content)
              return yield* setupError("A written file changed during setup.", true);
            applied.push({ before: snapshots.find((item) => item.path === action.path), after });
          }),
        ),
      { discard: true },
    ).pipe(
      Effect.as(true),
      Effect.onInterrupt(() => Effect.ignore(rollback)),
      Effect.catch((error) =>
        Effect.map(rollback, () => {
          result.message = `Local setup stopped (${failureMessage(error)}). Earlier edits were restored where unchanged; review recovery.needsReview and backups for any files requiring attention. No remote changes were attempted.`;
          return false;
        }),
      ),
    ),
  );
  if (!written) return finish();
  // Git restores tracked files that were clean before setup; keep backups for everything else
  // (uncommitted changes, untracked or ignored files, no Git, or a status that couldn't be read).
  for (const [path, backup] of backups) {
    if (preview.cleanGitFiles.includes(path) && (yield* git.tracks(root, path)))
      yield* removeBackup(root, backup);
    else result.backups.push(backup);
  }
  if (!result.backups.length) yield* removeEmptyBackupFolders(root);
  const revalidateLocal = (message: string) =>
    Effect.gen(function* () {
      for (const snapshot of snapshots) {
        const action = actions.find((item) => item.path === snapshot.path);
        if (!action) yield* assertUnchanged(root, snapshot);
        else if ((yield* snapshotFile(root, snapshot.path)).source !== action.content)
          return yield* setupError(message, true);
      }
    });
  if (preview.remote) {
    const remote = preview.remote;
    yield* Effect.gen(function* () {
      yield* revalidateLocal("Local setup changed before remote registration.");
      result.remote = yield* applyRemote(remote);
      if (result.remote === "manual") result.message = remote.blocker;
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          result.remote = "incomplete";
          result.message = `Clerk native registration is incomplete: ${failureMessage(error)} Local edits remain; rerun setup with the same application to reconcile.`;
        }),
      ),
    );
  }
  // The Google connection is instance-level, so a registration this machine can't complete (a
  // fingerprint only the Dashboard can add) doesn't hold it back; a failed registration does.
  if (preview.google && result.remote !== "incomplete") {
    const approved = preview.google;
    yield* Effect.gen(function* () {
      // Native registration may advance the config version, so re-audit and apply only if the
      // Google connection is still what the user approved.
      const google = yield* auditGoogleConnection(approved);
      if (
        google.status !== "satisfied" &&
        (google.status !== "ready" ||
          approved.status !== "ready" ||
          google.credentials !== approved.credentials ||
          !isDeepStrictEqual(google.current, approved.current))
      )
        return yield* setupError(
          "The Google connection changed after the preview; rerun clerk init.",
          true,
        );
      yield* applyGoogleConnection(
        google,
        preview.googleCredentials,
        revalidateLocal("Local setup changed before the Google connection was written."),
      );
      result.google = "verified";
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          result.google = "incomplete";
          result.message = [
            result.message,
            `Sign in with Google was not configured: ${failureMessage(error)}`,
          ]
            .filter(Boolean)
            .join("\n");
        }),
      ),
    );
  }
  return finish();
});
