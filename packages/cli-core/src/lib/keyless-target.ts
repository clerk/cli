/**
 * Finding and addressing an unclaimed keyless application from the files a
 * project already has on disk.
 *
 * Commands that can operate on an instance directly (config, feature toggles,
 * open, doctor) resolve a target through here so the account and keyless paths
 * are decided once, the same way, everywhere.
 */

import * as Clerk from "@distilled.cloud/clerk";
import { join } from "node:path";
import { Clock, Effect, FileSystem, Option, Schema } from "effect";
import { type AppContextOptions, resolveAppContext } from "./app-context.ts";
import { Bapi } from "./bapi.ts";
import { CliConfig } from "./config.ts";
import { Credentials } from "./credentials.ts";
import { parseEnvFile } from "./dotenv.ts";
import { Environment, optionalEnv } from "./environment.ts";
import { keylessCopy, type KeyAccess } from "./copy.ts";
import { InvalidKeyFormatError, UsageError } from "./errors.ts";
import { decodePublishableKey } from "./fapi.ts";
import { SDK_KEYLESS_FILE } from "./keyless.ts";
import { Log } from "./log.ts";
import { ProjectFiles } from "./project-files.ts";

export interface KeylessTarget {
  secretKey: string;
  /** Where the key came from, for display (`CLERK_SECRET_KEY env var`, `.env.local`). */
  source: string;
}

export interface AccountContext {
  appId: string;
  appLabel: string;
  instanceId: string;
  instanceLabel: string;
}

/**
 * Where a command should send its reads and writes. Resolve this once and
 * branch on `kind`, so the account and keyless paths can't drift per command.
 */
export type InstanceTarget =
  | { kind: "account"; ctx: AccountContext; label: string }
  | { kind: "keyless"; keyless: KeylessTarget; label: string };

const ENV_FILES = [".env", ".env.local"];

/**
 * The `source` of a key read from the SDK's own keyless file, the one source
 * that says the application is accountless.
 */
export const SDK_KEYLESS_SOURCE = SDK_KEYLESS_FILE.join("/");

// Shape: `{ publishableKey, secretKey, claimUrl, apiKeysUrl }`.
const SdkKeylessApp = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

/** How an exported variable is named as a key's source: `NUXT_CLERK_SECRET_KEY env var`. */
export const ENV_VAR_SOURCE_SUFFIX = " env var";

interface LocatedKey {
  readonly value: string;
  readonly source: string;
}

interface SdkKeys {
  readonly secretKey: string | undefined;
  readonly publishableKey: string | undefined;
}

/**
 * The SDK's own keyless file, ignoring a missing or partially-written one.
 */
export const readSdkKeylessApp = Effect.fn("keyless.readSdkKeylessApp")(
  function* (cwd: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = join(cwd, ...SDK_KEYLESS_FILE);
    if (!(yield* fs.exists(path))) return Option.none<SdkKeys>();
    const parsed = yield* fs
      .readFileString(path)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(SdkKeylessApp)));
    return Option.some<SdkKeys>({
      secretKey: typeof parsed.secretKey === "string" ? parsed.secretKey : undefined,
      publishableKey: typeof parsed.publishableKey === "string" ? parsed.publishableKey : undefined,
    });
  },
  // A half-written file during an SDK refresh isn't worth failing over.
  Effect.orElseSucceed(() => Option.none<SdkKeys>()),
);

/**
 * Looks for a key under any of `names`, in the order the app itself would
 * resolve one: the environment first, then env files with a later file
 * overriding an earlier one.
 */
const findKeyInProject = Effect.fn("keyless.findKeyInProject")(function* (
  cwd: string,
  names: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;

  for (const name of new Set(names)) {
    const value = yield* optionalEnv(name);
    if (Option.isSome(value) && value.value) {
      return Option.some<LocatedKey>({
        value: value.value,
        source: `${name}${ENV_VAR_SOURCE_SUFFIX}`,
      });
    }
  }

  // Priority is by name, not by position: the framework-specific name beats
  // the generic fallback even when the generic one appears later in the same
  // file. Within one name, a later file still overrides an earlier one.
  const foundByName = new Map<string, LocatedKey>();
  for (const envFile of ENV_FILES) {
    const path = join(cwd, envFile);
    const contents = yield* fs.exists(path).pipe(
      Effect.flatMap((exists) =>
        exists ? Effect.asSome(fs.readFileString(path)) : Effect.succeedNone,
      ),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    if (Option.isNone(contents)) continue;

    for (const line of parseEnvFile(contents.value)) {
      if (line.type !== "entry" || !line.value) continue;
      if (names.includes(line.key)) {
        foundByName.set(line.key, { value: line.value, source: envFile });
      }
    }
  }

  return Option.fromNullishOr(names.map((name) => foundByName.get(name)).find(Boolean));
});

/**
 * A key the project holds locally under any of `names`, falling back to the
 * keys an SDK created for itself.
 */
const findLocalKey = Effect.fn("keyless.findLocalKey")(function* (
  cwd: string,
  names: ReadonlyArray<string>,
  sdkKey: keyof SdkKeys,
) {
  const located = yield* findKeyInProject(cwd, names);
  if (Option.isSome(located)) return located;

  return Option.flatMap(yield* readSdkKeylessApp(cwd), (app) => {
    const value = app[sdkKey];
    return value ? Option.some<LocatedKey>({ value, source: SDK_KEYLESS_SOURCE }) : Option.none();
  });
});

/**
 * The instance secret key a keyless project keeps locally. Falls back to the
 * keys an SDK created for itself, which it only does when nothing else supplies
 * them — so that file goes last.
 */
export const findLocalSecretKey = Effect.fn("keyless.findLocalSecretKey")(function* (cwd: string) {
  const names = [yield* (yield* ProjectFiles).secretKeyName(cwd), "CLERK_SECRET_KEY"];
  const found = yield* findLocalKey(cwd, names, "secretKey");
  if (Option.isSome(found)) {
    yield* (yield* Log).debug(`accountless: secret key from ${found.value.source}`);
  }
  return Option.map(found, ({ value, source }): KeylessTarget => ({ secretKey: value, source }));
});

/**
 * The publishable key a keyless project holds locally, when one can be found.
 */
export const findLocalPublishableKey = Effect.fn("keyless.findLocalPublishableKey")(function* (
  cwd: string,
) {
  const names = [yield* (yield* ProjectFiles).publishableKeyName(cwd), "CLERK_PUBLISHABLE_KEY"];
  return Option.map(yield* findLocalKey(cwd, names, "publishableKey"), (key) => key.value);
});

/**
 * Whether a publishable key found locally does NOT belong to the same
 * application as the keyless secret key. `findLocalSecretKey` and
 * `findLocalPublishableKey` search independently — nothing stops one from
 * returning app A's key and the other app B's, e.g. two keyless apps whose
 * keys both happen to sit in the same `.env.local`. Presenting or writing
 * that pair as one identity produces an app that fails at runtime in a way
 * that's very hard to trace: the server trusts one app, the browser talks to
 * another.
 *
 * `GET /v1/instance` doesn't echo a publishable key back for an unclaimed
 * keyless app, so the only BAPI route that names the Frontend API host a
 * secret key addresses is `/v1/domains` — every instance has at least one.
 * Comparing that host against the one the publishable key decodes to
 * (`decodePublishableKey` in `lib/fapi.ts`) is sound: unlike comparing
 * `_test_`/`_live_` prefixes, a same-environment key from a different
 * application can never pass it, and a legitimately matched pair always will.
 *
 * A malformed publishable key isn't this check's problem to report — callers
 * that need `sk_`/`pk_` validation already do it elsewhere — so it reads as
 * no mismatch rather than failing.
 */
export const hasKeyPairMismatch = Effect.fn("keyless.hasKeyPairMismatch")(function* (
  keyless: KeylessTarget,
  publishableKey: string,
) {
  const decoded = yield* Effect.option(decodePublishableKey(publishableKey));
  if (Option.isNone(decoded)) return false;
  const fapiHost = decoded.value.fapiHost;

  const bapi = yield* Bapi;
  const body = yield* bapi.run(Clerk.listDomains({}), keyless.secretKey);
  // Read unchecked: a null body or domain throws here, as a defect.
  const domains = (body as { data?: unknown }).data;
  if (!Array.isArray(domains)) return false;

  const matchesADomain = domains.some((domain) => {
    const frontendApiUrl = (domain as { frontend_api_url?: unknown }).frontend_api_url;
    if (typeof frontendApiUrl !== "string") return false;
    try {
      return new URL(frontendApiUrl).host === fapiHost;
    } catch {
      return false;
    }
  });

  return !matchesADomain;
});

/**
 * Whether Clerk says the key's application belongs to an account: GET
 * /v1/instance's `workspace_id` is null until it is claimed. Any `sk_` key
 * takes the secret-key path, claimed or not, so a refusal asks this before
 * calling the application unclaimed. `undefined` when Clerk can't be asked, or
 * doesn't say; callers keep the accountless wording then.
 */
export const isClaimedKeylessTarget = Effect.fn("keyless.isClaimedKeylessTarget")(
  function* (target: KeylessTarget) {
    const body = yield* (yield* Bapi).run(Clerk.getInstance({}), target.secretKey);
    const workspaceId =
      typeof body === "object" && body !== null && "workspace_id" in body
        ? body.workspace_id
        : undefined;
    if (workspaceId === undefined) return undefined;
    return typeof workspaceId === "string" && workspaceId.length > 0;
  },
  Effect.orElseSucceed((): boolean | undefined => undefined),
);

/**
 * What a refusal needs to word itself for this key: see `KeyAccess`.
 */
export const keyAccess = Effect.fn("keyless.keyAccess")(function* (target: KeylessTarget) {
  const access: KeyAccess = {
    claimed: yield* isClaimedKeylessTarget(target),
    source: target.source,
  };
  return access;
});

/**
 * The keyless target for a command, or `None` when the account path applies.
 *
 * Account credentials are deliberately NOT part of this decision: these
 * commands must work from the instance secret key alone, with or without a
 * platform API key or a login session. What rules keyless out is an explicit
 * destination — `--app` or a linked profile — because that names an application
 * the secret key on disk may not even belong to.
 */
export const resolveKeylessTarget = Effect.fn("keyless.resolveKeylessTarget")(function* (
  options: AppContextOptions,
) {
  if (options.app) return Option.none<KeylessTarget>();

  const config = yield* CliConfig;
  if (Option.isSome(yield* config.resolveProfile(options.cwd))) return Option.none<KeylessTarget>();

  const target = yield* findLocalSecretKey(options.cwd);
  if (Option.isNone(target)) return target;

  if (!target.value.secretKey.startsWith("sk_")) {
    return yield* new InvalidKeyFormatError({
      message: `Expected a secret key starting with \`sk_\` in ${target.value.source}, found something else.`,
    });
  }

  // The secret key addresses exactly one instance — its own — so there is no
  // instance to choose between.
  if (options.instance) {
    return yield* new UsageError({
      message: keylessCopy.instanceFlagWithKey(target.value.source, yield* keyAccess(target.value)),
    });
  }

  return target;
});

/**
 * Says so when a signed-in user is getting the smaller, keyless view of an
 * instance they could be reaching in full. Only the configuration surface
 * warns, through `resolveInstanceTarget`: `clerk link` would widen what
 * `config pull` and the feature toggles can see, but does nothing for
 * `whoami`, `env pull`, `open` or `doctor`, which want the same keyless
 * answer either way. A resolver that warns is also one no diagnostic tool can
 * call without polluting its own report.
 *
 * The stored session's own recorded expiry stands in for "the account path
 * is broken", so wording the warning costs no refresh round trip.
 */
const warnKeylessCoversLess = Effect.fn("keyless.warnKeylessCoversLess")(function* (
  source: string,
) {
  const credentials = yield* Credentials;
  const log = yield* Log;
  if (!(yield* credentials.hasAccountCredentials)) return;

  const notLinked = `This directory isn't linked to an application — using the secret key from ${source}, which covers fewer settings.\n`;
  const linkHint = "Run `clerk link` (or pass --app <app_id>) to use the full configuration.";

  // A platform API key never expires this way and is on its own enough to link,
  // so it always gets the plain wording.
  if (Option.isSome((yield* Environment).platformApiKey)) {
    return yield* log.warn(notLinked + linkHint);
  }

  const session = yield* credentials.storedSession;
  const now = yield* Clock.currentTimeMillis;
  const locallyExpired = Option.exists(
    session,
    ({ expiresAt }) => Number.isFinite(expiresAt) && expiresAt <= now,
  );
  yield* log.warn(
    locallyExpired
      ? `This directory isn't linked to an application, and the stored session has expired — using the secret key from ${source}, which covers fewer settings.\n` +
          "Run `clerk auth login` to re-authenticate, then `clerk link` (or pass --app <app_id>) to use the full configuration."
      : notLinked + linkHint,
  );
});

/**
 * Where an instance-config command sends its reads and writes: the keyless
 * target when the directory holds an unclaimed application's secret key and
 * names no application, else the account target from `--app`/`--instance` or
 * the linked profile.
 */
export const resolveInstanceTarget = Effect.fn("keyless.resolveInstanceTarget")(function* (
  options: AppContextOptions,
) {
  const keyless = yield* resolveKeylessTarget(options);
  if (Option.isSome(keyless)) {
    yield* warnKeylessCoversLess(keyless.value.source);
    const target: InstanceTarget = {
      kind: "keyless",
      keyless: keyless.value,
      label: `this accountless application (secret key from ${keyless.value.source})`,
    };
    return target;
  }

  const ctx = yield* resolveAppContext(options);
  const target: InstanceTarget = {
    kind: "account",
    ctx,
    label: `${ctx.appLabel} (${ctx.instanceLabel})`,
  };
  return target;
});
