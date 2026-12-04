/**
 * Which application and instance a profile-dependent command targets.
 *
 * Resolution order:
 *   1. Explicit --app flag (works from any directory)
 *   2. The profile linked to the directory
 *   3. A not-linked error with the two ways out
 */

import { Effect, Option } from "effect";
import { CliConfig } from "./config.ts";
import type { Profile } from "../startup/config.ts";
import { InstanceNotFoundError, NotLinkedError } from "./errors.ts";
import type { AccountContext } from "./keyless-target.ts";
import { type Application, type ApplicationInstance, Plapi } from "./plapi.ts";

/**
 * The flags that pick an application and instance.
 */
export interface AppContextOptions {
  readonly app?: string | undefined;
  readonly instance?: string | undefined;
  readonly cwd: string;
}

export const INSTANCE_ALIASES: Record<string, "development" | "production"> = {
  dev: "development",
  development: "development",
  prod: "production",
  production: "production",
};

/**
 * The instance `flag` names in a linked profile: an environment alias, or a
 * literal instance ID. No flag means the development instance.
 */
export const resolveInstanceId = (
  profile: Profile,
  flag?: string,
): Effect.Effect<{ id: string; label: string }, InstanceNotFoundError> => {
  if (!flag) return Effect.succeed({ id: profile.instances.development, label: "development" });

  const env = INSTANCE_ALIASES[flag];
  if (!env) return Effect.succeed({ id: flag, label: flag }); // literal instance ID

  const id = profile.instances[env];
  if (!id) {
    return Effect.fail(
      new InstanceNotFoundError({
        message: `No ${env} instance configured. Run \`clerk link\` to set one up.`,
        docsUrl: "https://clerk.com/docs/guides/development/managing-environments",
      }),
    );
  }
  return Effect.succeed({ id, label: env });
};

/**
 * The instance `instance` names in a fetched application: an environment
 * alias or an instance ID, else the development instance. An ID the
 * application doesn't have is `found: false`, so callers word the failure.
 */
export const resolveFetchedApplicationInstance = (
  appId: string,
  app: Application,
  instance?: string,
): Effect.Effect<
  | { found: true; instance: ApplicationInstance; instanceId: string; instanceLabel: string }
  | { found: false; instanceId: string; instanceLabel: string },
  InstanceNotFoundError
> => {
  const notFound = (env: string) =>
    Effect.fail(
      new InstanceNotFoundError({ message: `No ${env} instance found for application ${appId}.` }),
    );

  if (instance) {
    const env = INSTANCE_ALIASES[instance];
    if (env) {
      const matched = app.instances.find((entry) => entry.environment_type === env);
      if (!matched) return notFound(env);
      return Effect.succeed({
        found: true,
        instance: matched,
        instanceId: matched.instance_id,
        instanceLabel: env,
      });
    }

    const matched = app.instances.find((entry) => entry.instance_id === instance);
    if (matched) {
      return Effect.succeed({
        found: true,
        instance: matched,
        instanceId: matched.instance_id,
        // Label by environment type, not the raw id — downstream guardrails
        // (e.g. the production impersonation warning) key off this label.
        instanceLabel: matched.environment_type || instance,
      });
    }

    return Effect.succeed({ found: false, instanceId: instance, instanceLabel: instance });
  }

  const development = app.instances.find((entry) => entry.environment_type === "development");
  if (!development) return notFound("development");
  return Effect.succeed({
    found: true,
    instance: development,
    instanceId: development.instance_id,
    instanceLabel: "development",
  });
};

/**
 * Resolve the application and instance from `--app`/`--instance` or the
 * linked profile.
 */
export const resolveAppContext = Effect.fn("resolveAppContext")(function* (
  options: AppContextOptions,
) {
  if (options.app) {
    const appId = options.app;
    const app = yield* (yield* Plapi).fetchApplication(appId);
    const resolved = yield* resolveFetchedApplicationInstance(appId, app, options.instance);
    if (!resolved.found) {
      return yield* new InstanceNotFoundError({
        message: `Instance ${resolved.instanceId} not found in application ${appId}.`,
      });
    }

    return {
      appId,
      appLabel: app.name || appId,
      instanceId: resolved.instanceId,
      instanceLabel: resolved.instanceLabel,
    } satisfies AccountContext;
  }

  const resolved = yield* (yield* CliConfig).resolveProfile(options.cwd);
  if (Option.isNone(resolved)) {
    return yield* new NotLinkedError({
      message:
        "No Clerk project linked to this directory.\n" +
        "Either:\n" +
        "  - Run `clerk link` from your project directory\n" +
        "  - Pass --app <app_id> to target an app directly",
    });
  }

  const { profile } = resolved.value;
  const instance = yield* resolveInstanceId(profile, options.instance);
  return {
    appId: profile.appId,
    appLabel: profile.appName || profile.appId,
    instanceId: instance.id,
    instanceLabel: instance.label,
  } satisfies AccountContext;
});
