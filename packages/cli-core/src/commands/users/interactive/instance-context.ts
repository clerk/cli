/**
 * The application, instance, and secret key an interactive users flow works
 * against, picking them when nothing names one.
 */

import * as Clerk from "@distilled.cloud/clerk";
import { Effect, Option } from "effect";
import { resolveAppContext, resolveFetchedApplicationInstance } from "../../../lib/app-context.ts";
import { AppPicker } from "../../../lib/app-picker.ts";
import { Bapi } from "../../../lib/bapi.ts";
import { validateSecretKey } from "../../../lib/bapi-command.ts";
import { CliConfig } from "../../../lib/config.ts";
import {
  BapiResponseError,
  InstanceNotFoundError,
  NoSecretKeyError,
  UsageError,
  withApiContext,
} from "../../../lib/errors.ts";
import { decodePublishableKey } from "../../../lib/fapi.ts";
import { Plapi } from "../../../lib/plapi.ts";
import { Prompts } from "../../../lib/prompts.ts";
import { Mode } from "../../../lib/mode.ts";

export type UsersInstanceContext = {
  secretKey: string;
  appId?: string;
  appLabel?: string;
  instanceId?: string;
  instanceLabel?: string;
  publishableKey?: string;
  fapiHost?: string;
};

export type ResolveUsersInstanceContextOptions = {
  app?: string;
  instance?: string;
  secretKey?: string;
  cwd: string;
};

type CurrentBapiInstance = {
  id: string;
  publishableKey?: string;
  instanceLabel: string;
  fapiHost?: string;
};

/**
 * `pk` decoded, or `None` when it is malformed.
 */
const decodeKey = (pk: string) => Effect.option(decodePublishableKey(pk));

/**
 * The instance a secret key addresses, from BAPI `/v1/instance`.
 */
const fetchCurrentBapiInstance = Effect.fn("users.fetchCurrentBapiInstance")(function* (
  secretKey: string,
) {
  // The raw text, so a body that isn't JSON is told from one that is a JSON
  // string. A JSON body of any other shape is read unchecked: null throws.
  const rawBody = yield* (yield* Bapi).runText(Clerk.getInstance({}), secretKey);
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return yield* new BapiResponseError({
      message: "BAPI returned non-JSON response from /v1/instance.",
    });
  }

  const instance = body as { id?: unknown; publishable_key?: unknown };
  if (typeof instance.id !== "string" || instance.id.length === 0) {
    return yield* new BapiResponseError({
      message: "BAPI /v1/instance response did not include an instance id.",
    });
  }

  const current: CurrentBapiInstance = {
    id: instance.id,
    instanceLabel: secretKey.startsWith("sk_live_") ? "production" : "development",
  };
  if (typeof instance.publishable_key === "string" && instance.publishable_key.length > 0) {
    current.publishableKey = instance.publishable_key;
    // Fall back to the secret-key prefix when the publishable key is malformed.
    const decoded = yield* decodeKey(instance.publishable_key);
    if (Option.isSome(decoded)) {
      current.instanceLabel = decoded.value.instanceType;
      current.fapiHost = decoded.value.fapiHost;
    }
  }
  return current;
});

/**
 * The linked profile's name for `appId`, or the ID itself.
 */
const resolveExplicitAppLabel = Effect.fn("users.resolveExplicitAppLabel")(function* (
  appId: string,
  cwd: string,
) {
  const resolved = yield* (yield* CliConfig).resolveProfile(cwd);
  if (Option.isSome(resolved) && resolved.value.profile.appId === appId) {
    return resolved.value.profile.appName || appId;
  }
  return appId;
});

/**
 * Resolve the context for a `--secret-key`, which addresses exactly one
 * instance: its own.
 */
const resolveFromSecretKey = Effect.fn("users.resolveFromSecretKey")(function* (
  secretKey: string,
  options: ResolveUsersInstanceContextOptions,
) {
  yield* validateSecretKey(secretKey);
  if (!options.app && !options.instance) return { secretKey } satisfies UsersInstanceContext;

  const current = yield* fetchCurrentBapiInstance(secretKey);
  if (
    options.instance &&
    options.instance !== current.id &&
    options.instance !== current.instanceLabel
  ) {
    return yield* new UsageError({
      message: `--instance ${options.instance} does not match the supplied --secret-key target (${current.instanceLabel}, ${current.id}).`,
    });
  }

  const ctx: UsersInstanceContext = {
    secretKey,
    appId: options.app,
    appLabel: options.app ? yield* resolveExplicitAppLabel(options.app, options.cwd) : undefined,
    instanceId: current.id,
    instanceLabel: current.instanceLabel,
    publishableKey: current.publishableKey,
    fapiHost: current.fapiHost,
  };
  return ctx;
});

/**
 * Resolve the application, instance, and secret key a users flow targets:
 * `--secret-key` as given, else `--app` or the linked profile, falling back
 * to the application picker in human mode when neither names one.
 */
export const resolveUsersInstanceContext = Effect.fn("users.resolveInstanceContext")(function* (
  options: ResolveUsersInstanceContextOptions,
) {
  if (options.secretKey) return yield* resolveFromSecretKey(options.secretKey, options);

  const { isHuman } = yield* Mode;
  let appId = options.app;
  let instanceHint = options.instance;
  if (!appId) {
    const linked = yield* resolveAppContext({ instance: options.instance, cwd: options.cwd }).pipe(
      Effect.map(Option.some),
      Effect.catchTag("NotLinkedError", (error) =>
        isHuman ? Effect.succeedNone : Effect.fail(error),
      ),
    );
    if (Option.isSome(linked)) {
      appId = linked.value.appId;
      instanceHint = linked.value.instanceId;
    } else {
      const picker = yield* AppPicker;
      const picked = yield* picker.pickOrCreate({
        apps: yield* picker.apps,
        message: "Select a Clerk application to use:",
      });
      appId = picked.application_id;
    }
  }

  const app = yield* (yield* Plapi)
    .fetchApplication(appId)
    .pipe(withApiContext("Failed to resolve instance context"));

  // Never guess silently between instances. Defaulting to development would
  // make the same command resolve differently depending on which instances an
  // app happens to have (e.g. once a production instance is added), breaking
  // the guarantee that a command produces a repeatable result. So when the app
  // has more than one instance and --instance didn't pin one, resolve the
  // ambiguity explicitly: human mode prompts, agent mode errors.
  if (!options.instance && app.instances.length > 1) {
    if (!isHuman) {
      return yield* new UsageError({
        message:
          "This application has multiple instances. Pass --instance <ins_id|development|production> to choose one explicitly.",
      });
    }
    instanceHint = yield* (yield* Prompts).select({
      message: "Select an instance to use:",
      choices: app.instances.map((entry) => ({
        name: `${entry.instance_id} (${entry.environment_type})`,
        value: entry.instance_id,
      })),
      // Reached only without `--instance`; agent mode was refused above with
      // the forms `--instance` takes.
      answeredBy: { flag: "--instance", value: Option.none() },
    });
  }

  const resolvedAppId = appId;
  const resolved = yield* resolveFetchedApplicationInstance(resolvedAppId, app, instanceHint);
  if (!resolved.found) {
    return yield* new InstanceNotFoundError({
      message: `Instance ${resolved.instanceId} not found in application.`,
    });
  }

  const instance = resolved.instance;
  if (!instance.secret_key) {
    return yield* new NoSecretKeyError({
      message: `No secret key found for ${resolved.instanceLabel} instance.`,
      usage: false,
    });
  }

  const ctx: UsersInstanceContext = {
    secretKey: instance.secret_key,
    appId,
    appLabel: app.name || appId,
    instanceId: resolved.instanceId,
    instanceLabel: resolved.instanceLabel,
  };
  if (instance.publishable_key) {
    ctx.publishableKey = instance.publishable_key;
    // Leave fapiHost undefined if the publishable key is malformed.
    const decoded = yield* decodeKey(instance.publishable_key);
    if (Option.isSome(decoded)) ctx.fapiHost = decoded.value.fapiHost;
  }
  return ctx;
});
