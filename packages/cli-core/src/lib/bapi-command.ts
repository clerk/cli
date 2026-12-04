/**
 * Which instance secret key a Backend API command authenticates with.
 */

import { Effect, Option } from "effect";
import { resolveAppContext, resolveFetchedApplicationInstance } from "./app-context.ts";
import { optionalEnv } from "./environment.ts";
import { InstanceNotFoundError, NoSecretKeyError, withApiContext } from "./errors.ts";
import { resolveKeylessTarget } from "./keyless-target.ts";
import { Plapi, validateKeyPrefix } from "./plapi.ts";

const ENVIRONMENTS_DOCS = "https://clerk.com/docs/guides/development/managing-environments";
const SECRET_KEY_DOCS = "https://clerk.com/docs/guides/development/clerk-environment-variables";

/**
 * The flags that name a secret key, or the application and instance to read
 * one from.
 */
export interface ResolveBapiSecretKeyOptions {
  readonly app?: string | undefined;
  readonly instance?: string | undefined;
  readonly secretKey?: string | undefined;
  readonly cwd: string;
}

/**
 * Fail with {@link InvalidKeyFormatError} when `key` is a Platform API key.
 */
export const validateSecretKey = (key: string) => validateKeyPrefix(key, "sk_");

const noSecretKeyFor = (instanceLabel: string) =>
  new NoSecretKeyError({
    message: `No secret key found for ${instanceLabel} instance.`,
    docsUrl: SECRET_KEY_DOCS,
    usage: false,
  });

const instanceNotFound = (instanceId: string) =>
  new InstanceNotFoundError({
    message: `Instance ${instanceId} not found in application.`,
    docsUrl: ENVIRONMENTS_DOCS,
  });

/**
 * The secret key for a Backend API command, in order: `--secret-key`, the
 * instance of `--app`, `CLERK_SECRET_KEY`, an unclaimed keyless project's
 * key on disk, then the linked profile's instance.
 */
export const resolveBapiSecretKey = Effect.fn("resolveBapiSecretKey")(function* (
  options: ResolveBapiSecretKeyOptions,
) {
  if (options.secretKey) {
    yield* validateSecretKey(options.secretKey);
    return options.secretKey;
  }

  const plapi = yield* Plapi;

  if (options.app) {
    const appId = options.app;
    const app = yield* plapi
      .fetchApplication(appId)
      .pipe(withApiContext("Failed to resolve secret key"));
    const resolved = yield* resolveFetchedApplicationInstance(appId, app, options.instance);
    if (!resolved.found) return yield* instanceNotFound(resolved.instanceId);
    if (!resolved.instance.secret_key) return yield* noSecretKeyFor(resolved.instanceLabel);
    return resolved.instance.secret_key;
  }

  // An explicitly exported CLERK_SECRET_KEY wins over everything below,
  // including a linked profile — same precedence this command family has
  // always had. Routing it through resolveKeylessTarget instead would lose
  // both halves of that contract: the keyless resolver stands down entirely
  // when the directory is linked, and refuses --instance, which has always
  // been a no-op next to an env key that addresses exactly one instance.
  const envSecretKey = yield* optionalEnv("CLERK_SECRET_KEY");
  if (Option.isSome(envSecretKey) && envSecretKey.value) {
    yield* validateSecretKey(envSecretKey.value);
    return envSecretKey.value;
  }

  // An unclaimed keyless application keeps its only secret key on disk
  // (.env.local, or the SDK's own keyless.json) — the same resolution `whoami`,
  // `config`, and `env pull` already share. The shipped binary is compiled with
  // --no-compile-autoload-dotenv, so without this every `users`/`api` command
  // would report "no secret key" on a perfectly live keyless project the moment
  // it wasn't run via `bun run` (which autoloads .env.local for us in dev).
  const keyless = yield* resolveKeylessTarget({ instance: options.instance, cwd: options.cwd });
  if (Option.isSome(keyless)) return keyless.value.secretKey;

  const ctx = yield* resolveAppContext({ instance: options.instance, cwd: options.cwd }).pipe(
    Effect.catchTag("NotLinkedError", () =>
      Effect.fail(
        new NoSecretKeyError({
          message:
            "No secret key found. Provide one via:\n" +
            "  --secret-key <key>\n" +
            "  CLERK_SECRET_KEY environment variable\n" +
            "  Link a project with `clerk link`, or pass --app <app_id>",
          docsUrl: SECRET_KEY_DOCS,
          usage: true,
        }),
      ),
    ),
  );

  const app = yield* plapi
    .fetchApplication(ctx.appId)
    .pipe(withApiContext("Failed to resolve secret key"));
  const instance = app.instances.find((entry) => entry.instance_id === ctx.instanceId);
  if (!instance) return yield* instanceNotFound(ctx.instanceId);
  if (!instance.secret_key) return yield* noSecretKeyFor(ctx.instanceLabel);
  return instance.secret_key;
});
