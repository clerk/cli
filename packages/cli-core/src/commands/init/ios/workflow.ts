import type { ScaffoldPlan } from "../frameworks/types.ts";
import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { IOSSetupError, failureMessage } from "../../../lib/errors.ts";
import { Git } from "../../../lib/git.ts";
import {
  assertAbsent,
  assertUnchanged,
  createFile,
  removeBackup,
  removeEmptyBackupFolders,
  replaceProject,
  snapshotFile,
  rollbackFiles,
  type AppliedFile,
} from "./files.ts";
import { planStarter } from "./starter.ts";
import {
  personalTeamConflictNote,
  personalTeamConflicts,
  planAllCapabilities,
  readEntitlements,
} from "./capabilities.ts";
import { sdkHealth, resolvedSDKHealth } from "./sdk-health.ts";
import { integrationHandoff } from "./handoff.ts";
import {
  describeIdentity,
  discoverBundleIdentifier,
  discoverRemote,
  identityRequired,
  type IdentityDiscovery,
  type IdentityPrompt,
  type RemoteSelection,
} from "./identity.ts";
import {
  auditIOSNativeAppleConnection,
  auditIOSNativeAppleHealth,
  applyIOSNativeAppleConnection,
  type IOSNativeApplePlan,
} from "./native-apple.ts";
import { planAppleSetup } from "./plan.ts";
import { sdkLinked } from "./sdk.ts";
import { parse, setupError } from "./types.ts";
import { applyRemote, auditRemote, revalidateRemote, type RemotePlan } from "./remote.ts";
import {
  inspectSelectedProject,
  resolvePackages,
  xcodeWasResolving,
  type Inspection,
  type InspectOptions,
} from "./xcode.ts";

const PERSONAL_TEAM_APPLE =
  "This app is signed by a Personal Team, which can't use Sign in with Apple, so its capability was left out. Choose a paid Apple Developer Program team in Xcode, then run clerk init again.";
const PERSONAL_TEAM_DOMAINS =
  "Associated Domains were left out: a Personal Team can't provision them for a Mac app, so passkeys and password AutoFill stay off. Choose a paid Apple Developer Program team in Xcode, then run clerk init again.";

export interface SetupOptions extends InspectOptions {
  remote?: RemoteSelection;
  capabilities?: boolean;
  signInWithApple?: boolean;
  signInUI?: boolean;
  starter?: boolean;
  inspectOnly?: boolean;
  checkAppleConnection?: boolean;
  /** The app is signed by a Personal Team: no Sign in with Apple, and on macOS no Associated Domains. */
  personalTeam?: boolean;
  /** Asks for a Bundle ID or App ID Prefix that can't be discovered. */
  promptIdentity?: IdentityPrompt;
  /** An inspection of the same project taken earlier (say, before prompting), to avoid a second xcodebuild pass. */
  inspection?: Inspection;
}
export interface SetupPreview {
  inspection: Inspection;
  local: ScaffoldPlan;
  remote?: RemotePlan;
  discovery?: IdentityDiscovery;
  resolvePackages: boolean;
  progress?: (message: string) => Effect.Effect<void>;
  dirtyFiles: string[];
  /** Files git reported clean before setup, so it can restore them and their backups can go. */
  cleanGitFiles: string[];
  capabilities?: Effect.Success<ReturnType<typeof planAllCapabilities>>;
  sdk: ScaffoldPlan["actions"][number];
  sdkCheck: ReturnType<typeof sdkHealth>;
  apple?: IOSNativeApplePlan;
  appleRequested: boolean;
  appleWarning?: string;
  /** Why a Mac app signed by a Personal Team has no Associated Domain. */
  personalTeamNote?: string;
  /** Entitlements already in a file that its Personal Team can't sign, one note per file. */
  personalTeamConflicts: string[];
  signInUIRequested: boolean;
  starter?: Effect.Success<ReturnType<typeof planStarter>>;
}

export const prepareSetup = Effect.fn("ios.prepareSetup")(function* (options: SetupOptions) {
  const git = yield* Git;
  const inspection: Inspection = options.inspection
    ? { ...options.inspection, input: { ...options.inspection.input, products: options.products } }
    : yield* inspectSelectedProject({
        ...options,
        resolvePackages: options.inspectOnly ? false : options.resolvePackages,
      });
  const localPlan = yield* parse(() => {
    const plan = planAppleSetup(inspection.input);
    for (const context of inspection.contexts.slice(1))
      planAppleSetup({
        ...inspection.input,
        selection: context.selection,
        settingsJSON: context.settingsJSON,
      });
    return plan;
  });
  const sdkCheck = sdkHealth(inspection.input);
  if (sdkCheck.status === "fail")
    localPlan.actions[0] = {
      type: "skip",
      path: inspection.document.path,
      skipReason: sdkCheck.message,
    };
  localPlan.postInstructions[0] = `Xcode inspected ${inspection.contexts.map((context) => `${context.selection.configuration}/${context.selection.sdk}`).join(", ")} for ${inspection.input.selection.targetName}. Unchecked configurations: ${inspection.uncheckedConfigurations.join(", ") || "none"}. Other platforms, signing, and source integration remain unverified.`;
  const discovery = options.remote
    ? yield* discoverRemote(options.remote, inspection, options.promptIdentity)
    : undefined;
  if (discovery && !discovery.context) return yield* identityRequired(discovery);
  const remote = discovery?.context ? yield* auditRemote(discovery.context) : undefined;
  if (options.signInWithApple && !remote)
    return yield* setupError(
      "Native Apple sign-in requires an explicitly selected Clerk application and confirmed native identity.",
    );
  const originalAction = localPlan.actions[0]!;
  const mac = inspection.input.selection.sdk === "macosx";
  let appleEnabled = options.signInWithApple === true;
  let appleWarning: string | undefined;
  if (options.checkAppleConnection && remote && !options.signInWithApple) {
    const health = yield* auditIOSNativeAppleHealth({
      ...remote.context,
      platform: inspection.input.selection.sdk === "macosx" ? "macos" : "ios",
    }).pipe(Effect.option);
    if (health._tag === "None")
      appleWarning =
        "Apple provider settings could not be checked. Review them in Clerk or rerun setup when account access is restored.";
    else {
      const { runtime } = health.value;
      const enabledInClerk = runtime.current?.enabled === true;
      // Follow Clerk's setting only when the user wasn't asked; an explicit
      // "no" must not add the Sign in with Apple entitlement.
      if (options.signInWithApple === undefined) appleEnabled = enabledInClerk;
      if (enabledInClerk && options.personalTeam) appleWarning = PERSONAL_TEAM_APPLE;
      else if (enabledInClerk && options.signInWithApple === false)
        appleWarning =
          "Sign in with Apple is enabled for this Clerk instance, but its capability was not added. Apple sign-in fails on device until you add it, or rerun with --sign-in-with-apple.";
      else if (runtime.status === "blocked" || (appleEnabled && runtime.status !== "satisfied"))
        appleWarning =
          "The enabled Apple connection needs review in Clerk; rerun with --sign-in-with-apple to review its setup.";
    }
  }
  const capabilities =
    options.capabilities || options.signInWithApple
      ? yield* planAllCapabilities(
          inspection,
          originalAction.type === "modify" ? originalAction.content : inspection.document.source,
          remote?.context.frontendHost,
          appleEnabled,
          !(options.personalTeam && mac),
        )
      : undefined;
  // Setup never removes entitlements, so name the ones already there that the team can't sign,
  // instead of saying they were left out.
  const conflictNotes: string[] = [];
  const conflicting = new Set<string>();
  if (options.personalTeam && capabilities) {
    const files = new Set<string>();
    for (const context of inspection.contexts) {
      const file = context.settings.CODE_SIGN_ENTITLEMENTS?.trim();
      if (!file || files.has(file)) continue;
      files.add(file);
      const conflicts = yield* readEntitlements(context).pipe(
        Effect.flatMap((source) =>
          source === undefined
            ? Effect.succeed([])
            : parse(() => personalTeamConflicts(source, mac)),
        ),
        Effect.option,
      );
      if (conflicts._tag === "None") continue;
      for (const conflict of conflicts.value) conflicting.add(conflict);
      if (conflicts.value.length)
        conflictNotes.push(personalTeamConflictNote(file, conflicts.value));
    }
    if (appleWarning === PERSONAL_TEAM_APPLE && conflicting.has("Sign in with Apple"))
      appleWarning = undefined;
  }
  if (capabilities) {
    if (
      capabilities.projectSource !==
      (originalAction.type === "modify" ? originalAction.content : inspection.document.source)
    )
      localPlan.actions[0] = {
        type: "modify",
        path: inspection.document.path,
        content: capabilities.projectSource,
        description:
          originalAction.type === "skip"
            ? "Update capability settings"
            : "Update selected SDK linkage and capability settings",
      };
    localPlan.actions.push(...capabilities.actions);
  }
  const apple =
    options.signInWithApple && capabilities?.appleEntitlement && remote
      ? yield* auditIOSNativeAppleConnection({
          applicationId: remote.context.applicationId,
          instanceId: remote.context.instanceId,
          bundleIdentifier: remote.context.bundleIdentifier,
          platform: inspection.input.selection.sdk === "macosx" ? "macos" : "ios",
        })
      : undefined;

  if (apple?.status === "blocked")
    return yield* setupError(
      "The existing Apple connection needs review in Clerk before setup can proceed.",
    );
  if (options.signInUI && options.products !== "ui")
    return yield* setupError("Sign-in UI requires ClerkKitUI; use --apple-sdk ui.");
  const starter =
    options.starter !== false && sdkLinked(originalAction)
      ? yield* planStarter(inspection, remote?.context.publishableKey, options.signInUI === true)
      : undefined;
  if (starter) localPlan.actions.push(...starter.actions);
  const { root } = inspection.input.selection;
  yield* assertUnchanged(root, inspection.document);
  for (const snapshot of [...(capabilities?.snapshots ?? []), ...(starter?.snapshots ?? [])])
    yield* assertUnchanged(root, snapshot);
  // A non-Git project can still be edited; a backup is always created.
  const gitStatuses = yield* Effect.forEach(
    localPlan.actions.filter((action) => action.type !== "skip"),
    (action) =>
      Effect.map(git.fileStatus(root, action.path), (status) => [action.path, status] as const),
    { concurrency: "unbounded" },
  );
  const dirtyFiles = gitStatuses.filter(([, status]) => status === "dirty").map(([path]) => path);
  const cleanGitFiles = gitStatuses
    .filter(([, status]) => status === "clean")
    .map(([path]) => path);
  const instructions = localPlan.postInstructions;
  if (remote) {
    localPlan.postInstructions = instructions.map((instruction) =>
      instruction.replace("<frontend-api-host>", remote.context.frontendHost),
    );
  } else
    instructions.push(
      "Native registration was not selected. Enable Native API and register the final Bundle ID / App ID Prefix in the Dashboard.",
    );
  if (capabilities && capabilities.status !== "manual") {
    localPlan.postInstructions = localPlan.postInstructions.filter(
      (instruction) =>
        !instruction.startsWith("In Signing & Capabilities,") &&
        !instruction.startsWith("Enable Outgoing Connections") &&
        !instruction.startsWith("Selected entitlement setting:") &&
        !(options.signInWithApple && instruction.startsWith("Review enabled sign-in methods")),
    );
    localPlan.postInstructions.push(
      `Capability scope: ${capabilities.scope}. Only the listed contexts were inspected.`,
    );
  } else if (capabilities?.reason) localPlan.postInstructions.push(capabilities.reason);
  const preview: SetupPreview = {
    inspection,
    local: localPlan,
    remote,
    discovery,
    resolvePackages: options.resolvePackages !== false,
    progress: options.progress,
    capabilities,
    apple,
    appleRequested: options.signInWithApple === true,
    appleWarning,
    personalTeamNote:
      options.personalTeam && capabilities && mac && !conflicting.has("Associated Domains")
        ? PERSONAL_TEAM_DOMAINS
        : undefined,
    personalTeamConflicts: conflictNotes,
    signInUIRequested: options.signInUI === true,
    starter,
    sdk: originalAction,
    sdkCheck,
    dirtyFiles,
    cleanGitFiles,
  };
  return preview;
});

// This is the review surface. Raw build settings and keys are deliberately omitted.
export function describePreview(preview: SetupPreview) {
  return {
    context: preview.inspection.input.selection,
    existingGitChanges: preview.dirtyFiles,
    coverage: {
      inspected: preview.inspection.contexts.map((context) => ({
        configuration: context.selection.configuration,
        platform: context.selection.sdk,
      })),
      uncheckedConfigurations: preview.inspection.uncheckedConfigurations,
    },
    sdk: {
      linkage: preview.sdk.type === "skip" ? preview.sdk.skipReason : "Installation planned",
      version: preview.sdkCheck,
    },
    appIntegrationComplete: false,
    identity: preview.discovery ? describeIdentity(preview.discovery) : undefined,
    packageResolution: preview.resolvePackages
      ? "Xcode will resolve packages after local edits"
      : "Not requested",
    sourceIntegration: preview.starter?.tasks.length
      ? "Apply or verify the unchanged SwiftUI starter recipe"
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
          bundleIdentifier: preview.remote.context.bundleIdentifier,
          appIdPrefix: preview.remote.context.appIdPrefix,
          actions: preview.remote.actions,
        }
      : "Manual Dashboard setup",
    remaining:
      "Complete the source-integration handoff in existing app files, resolve packages, and build. Review any manual capability steps and other configurations.",
    capabilities: preview.capabilities
      ? {
          status: preview.capabilities.status,
          scope: preview.capabilities.scope,
          reason: preview.capabilities.reason,
          contexts: preview.capabilities.contexts,
        }
      : "Manual Xcode setup",
    apple: preview.apple
      ? {
          status: preview.apple.status,
          actions: preview.apple.actions,
          blockers: preview.apple.blockers,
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
  packages: "resolved" | "skipped" | "incomplete";
  apple: "verified" | "manual" | "incomplete";
  handoff: ReturnType<typeof integrationHandoff>;
  capabilities: { status: "manual" | "configured"; scope?: string; reason?: string };
  /** The native identity registered with Clerk and where its App ID Prefix came from. */
  identity?: {
    bundleIdentifier: string;
    appIdPrefix: string;
    prefixSource: string;
    /** Non-empty when the registered App ID Prefix differs from the signing team; says what to do. */
    warnings: string[];
  };
}

export const applySetup = Effect.fn("ios.applySetup")(function* (preview: SetupPreview) {
  const git = yield* Git;
  const { root } = preview.inspection.input.selection;
  const document = preview.inspection.document;
  yield* assertUnchanged(root, document);
  if (preview.remote) yield* revalidateRemote(preview.remote);
  // A Bundle ID read from Xcode can come from an xcconfig the snapshots don't cover, so
  // read it again. Do it before the local edits add the Clerk package: until that
  // resolves, xcodebuild can't report settings, and registration shouldn't wait on it.
  let bundleIdentifierError: unknown;
  if (preview.remote && preview.discovery?.bundleSource === "xcode") {
    const { input, contexts } = preview.inspection;
    const remote = preview.remote;
    yield* Effect.gen(function* () {
      const current = yield* inspectSelectedProject({
        root,
        project: input.selection.project,
        target: input.selection.targetId,
        configuration: contexts.length === 1 ? input.selection.configuration : undefined,
        sdk: input.selection.sdk,
        products: input.products,
        minimumVersion: input.minimumVersion,
      });
      if ((yield* discoverBundleIdentifier(current)) !== remote.context.bundleIdentifier)
        return yield* setupError(
          "The Bundle ID changed after the preview; rerun clerk init.",
          true,
        );
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          bundleIdentifierError = error;
        }),
      ),
    );
  }
  const snapshots = [
    document,
    ...(preview.capabilities?.snapshots ?? []),
    ...(preview.starter?.snapshots ?? []),
  ];
  const actions = preview.local.actions.filter((action) => action.type !== "skip");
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
    packages: "skipped",
    apple: "manual",
    remote: "manual",
    instructions: preview.local.postInstructions,
    handoff: integrationHandoff(
      preview.inspection.input.selection,
      preview.inspection.input.products,
      preview.remote?.context.publishableKey,
    ),
    capabilities: {
      status: "manual",
      scope: preview.capabilities?.scope,
      reason: preview.capabilities?.reason,
    },
    ...(preview.remote && preview.discovery
      ? {
          identity: {
            bundleIdentifier: preview.remote.context.bundleIdentifier,
            appIdPrefix: preview.remote.context.appIdPrefix,
            prefixSource: preview.discovery.prefixSource,
            warnings: preview.discovery.warnings,
          },
        }
      : {}),
  };
  let sdkCheck = preview.sdkCheck;
  let xcodeStillResolving = false;
  const finish = () => {
    const completed: { id: string; detail: string }[] = [];
    const remaining: { id: string; detail: string }[] = [];
    const step = (id: string, done: boolean, detail: string) =>
      (done ? completed : remaining).push({ id, detail });
    const linked = sdkLinked(preview.sdk);
    step(
      "sdk-linkage",
      result.local !== "incomplete" && linked,
      result.local === "incomplete"
        ? "Local writes stopped; inspect changedFiles and backups before retrying."
        : linked
          ? "Requested SDK products are linked in the project. Package resolution and compilation remain unverified."
          : preview.sdk.type === "skip"
            ? preview.sdk.skipReason
            : "SDK installation remains incomplete.",
    );
    step(
      "native-registration",
      result.remote === "verified",
      result.remote === "verified"
        ? "Confirmed native identity is registered and Native API is enabled."
        : "Complete or reconcile native registration in Clerk.",
    );
    if (preview.capabilities)
      for (const context of preview.capabilities.contexts)
        step(
          `capabilities: ${context.scope}`,
          result.local !== "incomplete" && context.status !== "manual",
          context.reason ??
            (result.local === "incomplete"
              ? "Capability edits require review after interrupted local setup."
              : "The requested capability settings are configured; signing remains unverified."),
        );
    else
      remaining.push({
        id: "capabilities",
        detail: "Capabilities were not configured by this invocation; review them in Xcode.",
      });
    if (preview.appleRequested)
      step(
        "native-apple",
        result.apple === "verified",
        result.apple === "verified"
          ? "Native Apple sign-in is enabled for the confirmed Bundle ID."
          : "Apple provider activation is incomplete; review Clerk settings and local entitlements.",
      );
    for (const detail of preview.discovery?.warnings ?? [])
      remaining.push({ id: "app-id-prefix-review", detail });
    if (preview.appleWarning)
      remaining.push({ id: "apple-provider-review", detail: preview.appleWarning });
    if (preview.personalTeamNote)
      remaining.push({ id: "associated-domains", detail: preview.personalTeamNote });
    for (const detail of preview.personalTeamConflicts)
      remaining.push({ id: "personal-team-entitlements", detail });
    if (sdkCheck.status === "fail" || (preview.sdk.type === "skip" && sdkCheck.status !== "pass"))
      remaining.push({ id: "sdk-version", detail: sdkCheck.message });
    if (preview.resolvePackages)
      step(
        "swift-packages",
        result.packages === "resolved",
        result.packages === "resolved"
          ? "Xcode resolved Swift package dependencies. Compilation remains unverified."
          : xcodeStillResolving
            ? "Xcode is still resolving this project's Swift packages; let it finish, then run clerk init again."
            : "Swift package resolution remains incomplete; retry setup after checking Xcode's network and private-package access.",
      );
    for (const configuration of preview.inspection.uncheckedConfigurations)
      remaining.push({
        id: `configuration: ${configuration}`,
        detail:
          "This configuration was not inspected. Run setup with --xcode-configuration to review it.",
      });
    if (result.local !== "incomplete")
      for (const id of preview.starter?.tasks ?? [])
        completed.push({
          id,
          detail:
            "Applied or verified the starter recipe in the existing app files; compilation remains unverified.",
        });
    const incomplete = [result.local, result.remote, result.apple, result.packages].includes(
      "incomplete",
    );
    result.status = incomplete
      ? "incomplete"
      : remaining.length
        ? "manual-steps-required"
        : preview.starter?.tasks.length
          ? "requires-build-and-verification"
          : "requires-source-integration";
    if (result.local !== "incomplete" && preview.starter?.tasks.length) {
      result.instructions.push(
        "The recognized starter's Clerk source setup is configured. Make one Debug build; runtime testing requires an explicit user request.",
      );
    }
    if (result.packages === "resolved")
      result.instructions = result.instructions.map((instruction) =>
        instruction.startsWith("Resolve Swift packages and build")
          ? "Swift packages are resolved. Build the selected target in Xcode; source compilation remains unverified."
          : instruction,
      );
    result.handoff = integrationHandoff(
      preview.inspection.input.selection,
      preview.inspection.input.products,
      preview.remote?.context.publishableKey,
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
        configurations: preview.inspection.contexts.map(
          (context) => context.selection.configuration,
        ),
        xcode: {
          developerDir: preview.inspection.settings.DEVELOPER_DIR,
          projectFormat: preview.inspection.input.projectFormat,
        },
      },
    );
    return result;
  };
  const applied: AppliedFile[] = [];
  const messages: string[] = [];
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
  // Entitlement file first, project reference last. Each write is recoverable;
  // this is deliberately not a durable transaction across several files. A
  // Ctrl-C lands between writes, never inside one, and rolls back like a failure.
  const written = yield* Effect.uninterruptibleMask((restore) =>
    Effect.forEach(
      [
        ...actions.filter((item) => item.path !== document.path),
        ...actions.filter((item) => item.path === document.path),
      ],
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
  if (preview.capabilities && preview.capabilities.status !== "manual")
    result.capabilities.status = "configured";
  if (preview.resolvePackages && sdkLinked(preview.sdk)) {
    yield* Effect.gen(function* () {
      yield* resolvePackages(root, preview.inspection.input.selection.project, preview.progress);
      result.packages = "resolved";
      sdkCheck = (yield* resolvedSDKHealth(preview.inspection.input)) ?? sdkCheck;
    }).pipe(
      // Registration doesn't depend on packages, so carry on and report both.
      Effect.catch((error) =>
        Effect.sync(() => {
          result.packages = "incomplete";
          xcodeStillResolving = xcodeWasResolving(error);
          messages.push(failureMessage(error));
        }),
      ),
    );
  }
  const revalidateLocal = Effect.gen(function* () {
    for (const snapshot of snapshots) {
      const action = actions.find((item) => item.path === snapshot.path);
      if (!action) yield* assertUnchanged(root, snapshot);
      else if ((yield* snapshotFile(root, snapshot.path)).source !== action.content)
        return yield* setupError("Local setup changed before remote registration.", true);
    }
    for (const action of actions.filter((item) => item.type === "create"))
      if ((yield* snapshotFile(root, action.path)).source !== action.content)
        return yield* setupError("New local files changed before remote registration.", true);
  });
  if (preview.remote) {
    const remote = preview.remote;
    yield* Effect.gen(function* () {
      yield* revalidateLocal;
      if (bundleIdentifierError) return yield* Effect.fail(bundleIdentifierError);
      yield* applyRemote(remote);
      result.remote = "verified";
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          result.remote = "incomplete";
          messages.push(
            `Clerk native registration is incomplete: ${failureMessage(error)} Local edits remain; rerun setup with the same application to reconcile.`,
          );
        }),
      ),
    );
  }
  if (preview.apple && result.remote === "verified") {
    const approved = preview.apple;
    yield* Effect.gen(function* () {
      // Native registration may advance the config version, so re-audit and
      // apply only if the Apple connection is still what the user approved.
      const apple = yield* auditIOSNativeAppleConnection(approved);
      if (
        apple.status !== "satisfied" &&
        (apple.status !== "ready" ||
          approved.status !== "ready" ||
          !isDeepStrictEqual(apple.current, approved.current) ||
          apple.bundleIdentifierConfiguration !== approved.bundleIdentifierConfiguration)
      )
        return yield* new IOSSetupError({
          message: "The Apple connection changed after the preview; rerun clerk init.",
          code: ERROR_CODE.IOS_SETUP_STALE,
        });
      yield* applyIOSNativeAppleConnection(apple, revalidateLocal);
      result.apple = "verified";
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          result.apple = "incomplete";
          messages.push(`Sign in with Apple was not configured: ${failureMessage(error)}`);
        }),
      ),
    );
  }
  if (messages.length) result.message = messages.join("\n");
  return finish();
});
