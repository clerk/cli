/**
 * Instance + FAPI host resolution for `clerk api --fapi`.
 *
 * FAPI is the public API that clerk-js consumes. Its host is per-instance and
 * derived from the instance's publishable key. The passthrough request itself
 * is `Fapi.request` in `lib/fapi.ts`.
 */

import { Effect } from "effect";
import { resolveAppContext, resolveFetchedApplicationInstance } from "../../lib/app-context.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { InstanceNotFoundError, UsageError, withApiContext } from "../../lib/errors.ts";
import { decodePublishableKey } from "../../lib/fapi.ts";
import { Plapi } from "../../lib/plapi.ts";

const ENVIRONMENTS_DOCS = "https://clerk.com/docs/guides/development/managing-environments";

interface ResolveOptions {
  readonly app?: string | undefined;
  readonly instance?: string | undefined;
  readonly cwd: string;
}

/**
 * The instance `--app`/`--instance` or the linked profile names.
 */
const resolveInstance = Effect.fn("api.resolveFapiInstance")(function* (options: ResolveOptions) {
  const target = options.app
    ? { appId: options.app, instanceId: options.instance }
    : yield* resolveAppContext({ instance: options.instance, cwd: options.cwd }).pipe(
        Effect.catchTag("NotLinkedError", () =>
          Effect.fail(
            new UsageError({
              message:
                "No instance found. Link a project with `clerk link`, or pass --app <app_id>.",
              docsUrl: ENVIRONMENTS_DOCS,
              code: ERROR_CODE.NOT_LINKED,
            }),
          ),
        ),
      );

  const app = yield* (yield* Plapi)
    .fetchApplication(target.appId)
    .pipe(withApiContext("Failed to resolve instance"));
  const resolved = yield* resolveFetchedApplicationInstance(target.appId, app, target.instanceId);
  if (!resolved.found) {
    return yield* new InstanceNotFoundError({
      message: `Instance ${resolved.instanceId} not found in application.`,
      docsUrl: ENVIRONMENTS_DOCS,
    });
  }
  return resolved.instance;
});

/**
 * Resolve the instance's FAPI host from its publishable key.
 */
export const resolveFapiHost = Effect.fn("api.resolveFapiHost")(function* (
  options: ResolveOptions,
) {
  const instance = yield* resolveInstance(options);
  // An instance without a key fails the decode as a malformed key would.
  return (yield* decodePublishableKey(instance.publishable_key ?? "")).fapiHost;
});
