import { Effect, Option } from "effect";
import { Bapi } from "../../lib/bapi.ts";
import * as Clerk from "@distilled.cloud/clerk";
import { profileLabel } from "../../startup/config.ts";
import { CliConfig, type ResolvedProfile } from "../../lib/config.ts";
import { Credentials } from "../../lib/credentials.ts";
import { optionalEnv } from "../../lib/environment.ts";
import { AUTH_ERROR_REASON, errorMessage } from "../../startup/errors.ts";
import { AuthRequiredError, failureMessage, withBapiContext } from "../../lib/errors.ts";
import {
  findLocalPublishableKey,
  findLocalSecretKey,
  hasKeyPairMismatch,
  resolveKeylessTarget,
} from "../../lib/keyless-target.ts";
import type { KeylessTarget } from "../../lib/keyless-target.ts";
import { Log } from "../../lib/log.ts";
import { NEXT_STEPS, printNextSteps } from "../../lib/next-steps.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { TokenExchange, userLabel } from "../../lib/token-exchange.ts";
import { Output } from "../../lib/ui.ts";

export interface WhoamiOptions {
  json?: boolean;
  /** The directory to report on; defaults to the process's. */
  cwd?: string;
}

/**
 * Who this directory is acting as: a Clerk account, or — with no account at all
 * — the unclaimed keyless application whose key the project holds. Resolving
 * this first keeps rendering to a single place.
 */
type Identity =
  | {
      kind: "account";
      /**
       * `undefined` when the userinfo response had no email; the JSON then
       * leaves `email` out, as main did.
       */
      email: string | undefined;
      /** The account's user ID, always present in the JSON. */
      userId: string;
      /**
       * The email, or the user ID when there is none, for human output.
       */
      label: string;
      profile: ResolvedProfile | undefined;
      /**
       * Where a local secret key was found that `clerk api` and `clerk users`
       * would actually use instead of this account, or null. Populated when
       * the directory is unlinked, and also when it's linked but an exported
       * `CLERK_SECRET_KEY` overrides the profile — the one local-key source
       * `resolveBapiSecretKey` still honors even then.
       */
      localSecretKeySource: string | null;
    }
  | {
      kind: "keyless";
      instanceId: string | null;
      environmentType: string | null;
      publishableKey: string | null;
      /** True when `publishableKey` was found locally but doesn't address this secret key's own instance. */
      publishableKeyMismatch: boolean;
      keySource: string;
    };

const sessionExpired = () =>
  new AuthRequiredError({ reason: AUTH_ERROR_REASON.SESSION_EXPIRED, message: undefined });

const pairingCheckFailed = (message: string) =>
  Effect.as(
    Log.use((log) => log.debug(`whoami: key pairing check failed (${message})`)),
    false,
  );

/**
 * Whoami's job here is to report, not to block — a pairing check that itself
 * fails (network hiccup on `/v1/domains`, say) shouldn't stop it from showing
 * the identity `/v1/instance` already confirmed. `env pull` is the write path
 * and is the stricter of the two: see `commands/env/pull.ts`.
 */
const checkKeyPairMismatch = Effect.fn("whoami.checkKeyPairMismatch")(
  function* (keyless: KeylessTarget, publishableKey: string) {
    return yield* hasKeyPairMismatch(keyless, publishableKey);
  },
  Effect.catch((error) => pairingCheckFailed(failureMessage(error))),
  // Defects too: a `/v1/domains` body it can't read is no reason to block.
  Effect.catchDefect((defect) => pairingCheckFailed(errorMessage(defect))),
);

const describeKeyless = Effect.fn("whoami.describeKeyless")(function* (
  cwd: string,
  keyless: KeylessTarget,
) {
  const bapi = yield* Bapi;
  const log = yield* Log;

  const body = yield* (yield* Output).withSpinner(
    "Fetching instance info...",
    bapi
      .run(Clerk.getInstance({}), keyless.secretKey)
      .pipe(
        withBapiContext(`Failed to read the accountless secret key from \`${keyless.source}\``),
      ),
  );
  // Read unchecked: a null body throws here, as a defect.
  const instance = body as { id?: string; environment_type?: string };

  const publishableKey = Option.getOrNull(yield* findLocalPublishableKey(cwd));
  const publishableKeyMismatch = publishableKey
    ? yield* checkKeyPairMismatch(keyless, publishableKey)
    : false;

  if (publishableKeyMismatch) {
    yield* log.warn(
      `The publishable key found locally doesn't belong to this secret key's application — the server (secret key from \`${keyless.source}\`) and the browser (\`${publishableKey}\`) would be talking to different apps.\n` +
        "Check your env files for a leftover key from another project, or run `clerk env pull` once they match.",
    );
  }

  return {
    kind: "keyless",
    instanceId: instance.id ?? null,
    environmentType: instance.environment_type ?? null,
    publishableKey,
    publishableKeyMismatch,
    keySource: keyless.source,
  } satisfies Identity as Identity;
});

const resolveIdentity = Effect.fn("whoami.resolveIdentity")(function* (cwd: string) {
  const credentials = yield* Credentials;
  const log = yield* Log;

  // Stored credentials that can no longer be refreshed are, for this command's
  // purposes, the same as no credentials: there is no account to report. Ask the
  // question in a way that can't fail, so an expired session falls through to
  // the keyless path instead of aborting it.
  const token = yield* credentials.validToken.pipe(
    Effect.catch((error) =>
      Effect.as(
        log.debug(`credentials: stored session unusable (${failureMessage(error)})`),
        Option.none<string>(),
      ),
    ),
  );

  // No usable account, but the directory may still hold a working keyless
  // application. Report what it is instead of a flat "not logged in".
  if (Option.isNone(token)) {
    const keyless = yield* resolveKeylessTarget({ cwd });
    if (Option.isNone(keyless)) {
      // Nothing to fall back to, so the distinction matters again: a session
      // that expired is fixed by logging in again, not by logging in for the
      // first time.
      if (yield* credentials.hasStoredCredentials) return yield* sessionExpired();
      return yield* new AuthRequiredError({
        reason: AUTH_ERROR_REASON.NOT_LOGGED_IN,
        message: undefined,
      });
    }
    return yield* describeKeyless(cwd, keyless.value);
  }

  const userInfo = yield* (yield* Output)
    .withSpinner("Fetching account info...", (yield* TokenExchange).userInfo(token.value))
    .pipe(Effect.catch(() => Effect.fail(sessionExpired())));

  // Best-effort only: don't fail whoami when local profile resolution fails.
  const profile = Option.getOrUndefined(
    yield* (yield* CliConfig).resolveProfile(cwd).pipe(Effect.catch(() => Effect.succeedNone)),
  );

  // Unlinked but holding a local secret key: the Backend API commands will use
  // that key, not this account, so whoami must say so or its answer is wrong
  // for half the command surface. A linked directory isn't automatically safe
  // from this either — resolveBapiSecretKey lets an exported CLERK_SECRET_KEY
  // win over even a linked profile, so check for that specific override
  // instead of skipping discovery outright.
  const localSecretKeySource = profile
    ? Option.isSome(Option.filter(yield* optionalEnv("CLERK_SECRET_KEY"), Boolean))
      ? "CLERK_SECRET_KEY env var"
      : null
    : Option.getOrNull(Option.map(yield* findLocalSecretKey(cwd), (key) => key.source));

  return {
    kind: "account",
    email: userInfo.email,
    userId: userInfo.userId,
    label: userLabel(userInfo),
    profile,
    localSecretKeySource,
  } satisfies Identity as Identity;
});

function toJson(identity: Identity): Record<string, unknown> {
  if (identity.kind === "keyless") {
    const { kind: _kind, ...keyless } = identity;
    // `keyless` is a deprecated alias of `accountless`, kept for agents that
    // still parse the legacy key.
    return { email: null, userId: null, accountless: keyless, keyless, linked: null };
  }

  const resolved = identity.profile;
  return {
    email: identity.email,
    userId: identity.userId,
    localSecretKeySource: identity.localSecretKeySource,
    linked: resolved
      ? {
          appId: resolved.profile.appId,
          appName: resolved.profile.appName ?? null,
          instances: {
            development: resolved.profile.instances.development,
            production: resolved.profile.instances.production ?? null,
          },
          resolvedVia: resolved.resolvedVia,
          path: resolved.path,
        }
      : null,
  };
}

const render = Effect.fn("whoami.render")(function* (identity: Identity) {
  const log = yield* Log;

  if (identity.kind === "keyless") {
    yield* log.data(identity.instanceId ?? "unknown instance");
    yield* log.info(
      `Not logged in — running on an unclaimed accountless application (key from \`${identity.keySource}\`)`,
    );
    // Not NEXT_STEPS.WHOAMI: `clerk link` claims only an app a signed-out `clerk init` created,
    // and an SDK-created app needs `clerk open`. These steps work for both.
    yield* Effect.sync(() => printNextSteps(NEXT_STEPS.WHOAMI_KEYLESS));
    return;
  }

  yield* log.data(identity.label);
  if (identity.profile) {
    yield* log.info(`Linked to \`${profileLabel(identity.profile.profile)}\``);
  }
  if (identity.localSecretKeySource) {
    yield* log.warn(
      identity.profile
        ? `An exported secret key (from \`${identity.localSecretKeySource}\`) overrides the linked application — \`clerk api\` and \`clerk users\` will use that key's instance instead.\n` +
            "Unset `CLERK_SECRET_KEY` to use the linked application instead."
        : `This directory isn't linked, but holds a secret key (from \`${identity.localSecretKeySource}\`) — \`clerk api\` and \`clerk users\` will use that key's instance, not your account.\n` +
            "Run `clerk link` to point them at an application of yours, or remove the key.",
    );
  }
  const steps = identity.profile ? NEXT_STEPS.WHOAMI_LINKED : NEXT_STEPS.WHOAMI;
  yield* Effect.sync(() => printNextSteps(steps));
});

/**
 * `clerk whoami` as an Effect program. Unlike most commands it draws no
 * frame: stdout is the identity alone, so `clerk whoami | grep @` works.
 */
export const whoamiProgram = Effect.fn("whoami")(function* (options: WhoamiOptions = {}) {
  const identity = yield* resolveIdentity(options.cwd ?? process.cwd());

  if (yield* (yield* Output).printJson(toJson(identity), options)) return;

  yield* render(identity);
});

/**
 * The action for `clerk whoami`.
 */
export async function whoami(options: WhoamiOptions = {}): Promise<void> {
  await runCliEffect(whoamiProgram(options), MainLayer);
}
