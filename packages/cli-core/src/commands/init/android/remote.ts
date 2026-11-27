import { Effect } from "effect";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { AndroidSetupError, UsageError } from "../../../lib/errors.ts";
import { Plapi, type AndroidApplication as PlapiAndroidApplication } from "../../../lib/plapi.ts";
import {
  idempotencyKey,
  registerNativeApplication,
  resolveInstance as resolveNativeInstance,
  type InstanceContext,
  type InstanceEnvironment,
} from "../native/remote.ts";
import { PACKAGE_NAME } from "./gradle.ts";
import { missingFingerprintsMessage, normalizeFingerprints } from "./identity.ts";
import { parse, setupError } from "./types.ts";

/** A native Android registration, as the Platform API returns it. */
export type AndroidApplication = Readonly<Omit<PlapiAndroidApplication, "fingerprints">> & {
  readonly fingerprints: ReadonlyArray<string>;
};

export interface RemoteInput {
  applicationId: string;
  instanceId?: string;
  /** The installed applicationId. */
  packageName: string;
  /** Normalized SHA-256 fingerprints the registration must carry. */
  fingerprints: string[];
}
export type RemoteContext = Omit<RemoteInput, "instanceId"> & InstanceContext;
type RemoteAction = "register-application" | "enable-native-api";
export interface RemotePlan {
  context: RemoteContext;
  actions: RemoteAction[];
  /** The existing registration, when there is one. */
  registration?: AndroidApplication;
  /**
   * Why the registration can't be completed from here: it exists without a known fingerprint, and
   * the Platform API can't amend it yet. Local setup still proceeds; the remote side is manual.
   */
  blocker?: string;
}

export const resolveInstance = (
  input: Pick<RemoteInput, "applicationId" | "instanceId">,
  environment: InstanceEnvironment = "development",
) => resolveNativeInstance(input, environment, setupError);

const resolveRemote = Effect.fnUntraced(function* (input: RemoteInput) {
  if (!input.applicationId || !PACKAGE_NAME.test(input.packageName))
    return yield* new UsageError({
      message: "Select a Clerk application and confirm the installed applicationId.",
    });
  return { ...input, ...(yield* resolveInstance(input)) } satisfies RemoteContext;
});

/**
 * The registration for this package, when there is one. Clerk matches package names exactly.
 * A registration without every known fingerprint is returned with a `blocker`: there is no
 * update endpoint yet, so the Dashboard has to add it. Throws when registrations conflict.
 */
export function matchingRegistration(
  context: RemoteInput,
  registrations: ReadonlyArray<AndroidApplication>,
): { registration?: AndroidApplication; blocker?: string } {
  const matches = registrations.filter((app) => app.package_name === context.packageName);
  if (matches.length > 1)
    throw setupError(
      `Clerk has ${matches.length} registrations for ${context.packageName}; review them on the Native Applications page.`,
    );
  const match = matches[0];
  if (!match) return {};
  if (match.namespace !== "android_app")
    throw setupError(
      `Clerk registers ${context.packageName} with namespace "${match.namespace}" instead of "android_app"; review it on the Native Applications page.`,
    );
  const registered = normalizeFingerprints(match.fingerprints);
  const missing = context.fingerprints.filter((fingerprint) => !registered.includes(fingerprint));
  if (missing.length)
    return {
      registration: match,
      blocker: missingFingerprintsMessage(context.packageName, missing, registered),
    };
  return { registration: match };
}

/** What the instance still needs for this identity, from settings already read. Throws when registrations conflict. */
export function remoteActions(
  context: RemoteInput,
  nativeEnabled: boolean,
  registrations: ReadonlyArray<AndroidApplication>,
): Pick<RemotePlan, "actions" | "registration" | "blocker"> {
  const actions: RemoteAction[] = [];
  const { registration, blocker } = matchingRegistration(context, registrations);
  if (!registration) actions.push("register-application");
  if (!nativeEnabled) actions.push("enable-native-api");
  return { actions, registration, ...(blocker ? { blocker } : {}) };
}

export const auditRemote = Effect.fn("android.auditRemote")(function* (context: RemoteContext) {
  const plapi = yield* Plapi;
  const [native, registrations] = yield* Effect.all(
    [
      plapi.getNativeSettings(context.applicationId, context.instanceId),
      plapi.listAndroidApplications(context.applicationId, context.instanceId),
    ],
    { concurrency: "unbounded" },
  );
  const actions = yield* parse(() => remoteActions(context, native.api_enabled, registrations));
  return { context, ...actions } satisfies RemotePlan as RemotePlan;
});

export const revalidateRemote = Effect.fn("android.revalidateRemote")(function* (plan: RemotePlan) {
  const context = yield* resolveRemote(plan.context);
  if (context.publishableKey !== plan.context.publishableKey)
    return yield* setupError("The instance key changed; review a fresh setup plan.", true);
  const current = yield* auditRemote(context);
  if (current.actions.some((action) => !plan.actions.includes(action)))
    return yield* setupError(
      "Remote setup now requires an additional action; review a fresh plan.",
      true,
    );
  return current;
});

/**
 * Applies the plan. "manual" means Native API is on but the existing registration still lacks a
 * known fingerprint, which only the Dashboard can add; `plan.blocker` says which.
 */
export const applyRemote = Effect.fn("android.applyRemote")(function* (plan: RemotePlan) {
  const plapi = yield* Plapi;
  const { context, actions } = yield* revalidateRemote(plan);
  if (actions.includes("register-application")) {
    if (!context.fingerprints.length)
      return yield* setupError(
        "A registration needs at least one signing certificate fingerprint; pass --android-fingerprint.",
      );
    const params = {
      namespace: "android_app" as const,
      package_name: context.packageName,
      fingerprints: context.fingerprints,
    };
    yield* registerNativeApplication({
      create: plapi.createAndroidApplication(
        context.applicationId,
        context.instanceId,
        params,
        idempotencyKey("android-init", [context.applicationId, context.instanceId, params]),
      ),
      list: plapi.listAndroidApplications(context.applicationId, context.instanceId),
      matching: (registrations) =>
        Effect.gen(function* () {
          const { registration, blocker } = yield* parse(() =>
            matchingRegistration(context, registrations),
          );
          if (blocker) return yield* setupError(blocker);
          return registration;
        }),
      mismatch: () =>
        new AndroidSetupError({
          message: "Clerk did not confirm the requested native identity; retry setup.",
          code: ERROR_CODE.ANDROID_REMOTE_VERIFY_FAILED,
        }),
    });
  }
  // Enable the instance-wide API only once the registration exists.
  if (actions.includes("enable-native-api"))
    yield* plapi.enableNativeApi(context.applicationId, context.instanceId);
  const current = yield* auditRemote(context);
  if (current.actions.length)
    return yield* new AndroidSetupError({
      message: "Remote setup is not yet verified; retry setup to reconcile it.",
      code: ERROR_CODE.ANDROID_REMOTE_VERIFY_FAILED,
    });
  return current.blocker ? ("manual" as const) : ("verified" as const);
});
