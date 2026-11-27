import { Effect } from "effect";
import { bundleIdentifiersEqual } from "../../../lib/apple-native-identity.ts";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { IOSSetupError, UsageError } from "../../../lib/errors.ts";
import type { IOSApplication } from "../../../lib/plapi.ts";
import { Plapi } from "../../../lib/plapi.ts";
import {
  idempotencyKey,
  registerNativeApplication,
  resolveInstance as resolveNativeInstance,
  type InstanceEnvironment,
} from "../native/remote.ts";
import { setupError } from "./types.ts";

export type { InstanceEnvironment } from "../native/remote.ts";

export interface RemoteInput {
  applicationId: string;
  instanceId?: string;
  // Concrete identity, discovered from ordinary Xcode settings / Clerk or confirmed by the caller.
  bundleIdentifier: string;
  appIdPrefix: string;
}
interface RemoteContext extends RemoteInput {
  instanceId: string;
  publishableKey: string;
  frontendHost: string;
}
type RemoteAction = "register-application" | "enable-native-api";
export interface RemotePlan {
  context: RemoteContext;
  actions: RemoteAction[];
}

const resolveRemote = Effect.fnUntraced(function* (input: RemoteInput) {
  if (
    !input.applicationId ||
    !/^[A-Z0-9]{10}$/.test(input.appIdPrefix) ||
    input.bundleIdentifier.length > 255 ||
    !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(input.bundleIdentifier)
  ) {
    return yield* new UsageError({
      message:
        "Select a Clerk application and confirm the final Bundle ID and ten-character App ID Prefix.",
    });
  }
  return { ...input, ...(yield* resolveInstance(input)) } satisfies RemoteContext;
});

export const resolveInstance = (
  input: Pick<RemoteInput, "applicationId" | "instanceId">,
  environment: InstanceEnvironment = "development",
) => resolveNativeInstance(input, environment, setupError);

const matchingApplication = Effect.fnUntraced(function* (
  context: RemoteInput,
  applications: ReadonlyArray<IOSApplication>,
) {
  const matches = applications.filter((app) =>
    bundleIdentifiersEqual(app.bundle_id, context.bundleIdentifier),
  );
  if (matches.length > 1 || matches.some((app) => app.app_id_prefix !== context.appIdPrefix)) {
    return yield* new IOSSetupError({
      message:
        "Existing native registrations conflict with this identity; review them in the Dashboard.",
      code: ERROR_CODE.IOS_SETUP_BLOCKED,
    });
  }
  const match = matches[0];
  if (match && match.bundle_id !== context.bundleIdentifier) {
    return yield* new IOSSetupError({
      message: `Bundle ID "${context.bundleIdentifier}" differs in capitalization from Clerk registration "${match.bundle_id}". Match the spelling in Xcode and Clerk, then retry setup.`,
      code: ERROR_CODE.IOS_SETUP_BLOCKED,
    });
  }
  return match;
});

/** What the instance still needs for this identity, from settings already read. Fails when registrations conflict. */
export const remoteActions = Effect.fnUntraced(function* (
  context: RemoteInput,
  nativeEnabled: boolean,
  applications: ReadonlyArray<IOSApplication>,
) {
  const actions: RemoteAction[] = [];
  if (!(yield* matchingApplication(context, applications))) actions.push("register-application");
  if (!nativeEnabled) actions.push("enable-native-api");
  return actions;
});

export const auditRemote = Effect.fn("ios.auditRemote")(function* (context: RemoteContext) {
  const plapi = yield* Plapi;
  const [native, applications] = yield* Effect.all(
    [
      plapi.getNativeSettings(context.applicationId, context.instanceId),
      plapi.listIOSApplications(context.applicationId, context.instanceId),
    ],
    { concurrency: "unbounded" },
  );
  return {
    context,
    actions: yield* remoteActions(context, native.api_enabled, applications),
  } satisfies RemotePlan;
});

export const revalidateRemote = Effect.fn("ios.revalidateRemote")(function* (plan: RemotePlan) {
  const context = yield* resolveRemote(plan.context);
  if (context.publishableKey !== plan.context.publishableKey)
    return yield* new IOSSetupError({
      message: "The instance key changed; review a fresh setup plan.",
      code: ERROR_CODE.IOS_SETUP_STALE,
    });
  const current = yield* auditRemote(context);
  if (current.actions.some((action) => !plan.actions.includes(action)))
    return yield* new IOSSetupError({
      message: "Remote setup now requires an additional action; review a fresh plan.",
      code: ERROR_CODE.IOS_SETUP_STALE,
    });
  return current;
});

export const applyRemote = Effect.fn("ios.applyRemote")(function* (plan: RemotePlan) {
  const plapi = yield* Plapi;
  const { context, actions } = yield* revalidateRemote(plan);
  if (actions.includes("register-application")) {
    const params = { app_id_prefix: context.appIdPrefix, bundle_id: context.bundleIdentifier };
    yield* registerNativeApplication({
      create: plapi.createIOSApplication(
        context.applicationId,
        context.instanceId,
        params,
        idempotencyKey("ios-init", [context.applicationId, context.instanceId, params]),
      ),
      list: plapi.listIOSApplications(context.applicationId, context.instanceId),
      matching: (registrations) => matchingApplication(context, registrations),
      mismatch: () =>
        new IOSSetupError({
          message: "Clerk did not confirm the requested native identity; retry setup.",
          code: ERROR_CODE.IOS_REMOTE_VERIFY_FAILED,
        }),
    });
  }
  // Enable the instance-wide API only once the registration exists.
  if (actions.includes("enable-native-api"))
    yield* plapi.enableNativeApi(context.applicationId, context.instanceId);
  if ((yield* auditRemote(context)).actions.length)
    return yield* new IOSSetupError({
      message: "Remote setup is not yet verified; retry setup to reconcile it.",
      code: ERROR_CODE.IOS_REMOTE_VERIFY_FAILED,
    });
});
