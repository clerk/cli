import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, FileSystem, Option, Result, Schema } from "effect";
import semver from "semver";
import { CliConfig } from "../../lib/config.ts";
import { Credentials } from "../../lib/credentials.ts";
import { parseEnvFile } from "../../lib/dotenv.ts";
import { optionalEnv } from "../../lib/environment.ts";
import { errorMessage } from "../../startup/errors.ts";
import {
  failureMessage,
  InvalidKeyFormatError,
  isAuthFailure,
  PlapiRequestError,
} from "../../lib/errors.ts";
import { formatHostStateProbeFailures } from "../../startup/host-execution.ts";
import { HostCapability } from "../../lib/host-execution.ts";
import { Installer } from "../../lib/installer.ts";
import type { KeylessTarget } from "../../lib/keyless-target.ts";
import { ProjectFiles } from "../../lib/project-files.ts";
import { TokenExchange, userLabel } from "../../lib/token-exchange.ts";
import {
  compareSemver,
  formatChannelFlag,
  formatChannelLabel,
} from "../../startup/update-check.ts";
import { Mode } from "../../lib/mode.ts";
import { type DoctorContext, FIXES, type KeylessInstanceInfo } from "./context.ts";
import { CHECK_NAME, type CheckResult, type FixAction } from "./types.ts";

interface CheckOptions {
  remedy?: string;
  detail?: string;
  fixable?: boolean;
}

interface CheckBuilder {
  pass(message: string, detail?: string): CheckResult;
  fail(message: string, opts?: CheckOptions): CheckResult;
  warn(message: string, opts?: CheckOptions): CheckResult;
  skip(reason: string): CheckResult;
}

function defineCheck(name: string, fixFactory?: () => FixAction): CheckBuilder {
  function buildResult(
    status: "fail" | "warn",
    message: string,
    opts: CheckOptions | undefined,
    fixableByDefault: boolean,
  ): CheckResult {
    const { remedy, detail, fixable = fixableByDefault } = opts ?? {};
    return {
      name,
      status,
      message,
      ...(detail && { detail }),
      ...(remedy && { remedy }),
      ...(fixable && fixFactory && { fix: fixFactory() }),
    };
  }

  return {
    pass(message, detail) {
      return { name, status: "pass", message, ...(detail && { detail }) };
    },
    fail(message, opts) {
      return buildResult("fail", message, opts, true);
    },
    warn(message, opts) {
      return buildResult("warn", message, opts, false);
    },
    skip(reason) {
      return { name, status: "warn", message: `Skipped (${reason})` };
    },
  };
}

/** How to refer to an unclaimed accountless application in check output. */
function keylessLabel(
  keyless: KeylessTarget,
  instance: Option.Option<KeylessInstanceInfo>,
): string {
  const info = Option.getOrUndefined(instance);
  const name = info?.id ? `\`${info.id}\`` : "this application";
  const env = info?.environmentType ? ` (${info.environmentType})` : "";
  return `${name}${env} — secret key from \`${keyless.source}\``;
}

/**
 * How this particular application can be claimed, which is not one answer.
 * `clerk auth login` only claims silently when `clerk init` left a claim token
 * behind; a key that arrived any other way (an SDK's own keyless.json, a
 * hand-copied secret) has no token to redeem and has to be claimed from the
 * dashboard instead.
 *
 * This rides in the check's message rather than its detail: `detail` only
 * renders under `--verbose`, and guidance nobody sees by default isn't
 * guidance.
 */
const claimHint = (ctx: DoctorContext) =>
  Effect.map(ctx.hasClaimBreadcrumb, (breadcrumb) =>
    breadcrumb
      ? "Run `clerk auth login` to claim it."
      : "Claim it from the Clerk Dashboard — `clerk auth login` only claims applications `clerk init` created.",
  );

export const checkLoggedIn = Effect.fn("doctor.checkLoggedIn")(function* (ctx: DoctorContext) {
  const check = defineCheck(CHECK_NAME.loggedIn, FIXES.login);

  // Malformed-key detection is a side effect of resolving the keyless target
  // (see KeylessResolution), so resolve it before any early return — a
  // Platform API key or stored account token must not hide a broken local
  // CLERK_SECRET_KEY that other commands still prefer over account credentials.
  const { target: keyless, keyError } = yield* ctx.keyless;

  if (ctx.hasPlatformAPIKey) {
    if (Option.isSome(keyError)) {
      return check.warn(
        `Platform API key configured, but the local secret key is unusable: ${keyError.value.message}`,
        {
          remedy:
            "Fix or remove the malformed secret key — some commands prefer it over account credentials.",
          fixable: false,
        },
      );
    }
    return check.pass("Platform API key configured");
  }

  // Only consult OAuth credential storage when a Platform API key is not
  // configured. The Platform key is sufficient for Doctor, and an unreadable
  // fallback credential store must not make an otherwise valid setup fail.
  if (yield* ctx.hasStoredCredentials) {
    if (Option.isSome(keyError)) {
      return check.warn(
        `Logged in, but the local secret key is unusable: ${keyError.value.message}`,
        {
          remedy:
            "Fix or remove the malformed key — some commands prefer it over your account session.",
          fixable: false,
        },
      );
    }
    return check.pass("Logged in (token found in credential store)");
  }

  // No account session doesn't mean the project is broken: an unclaimed
  // accountless application is a legitimate, healthy way to run the CLI.
  if (Option.isSome(keyless)) {
    const instance = yield* ctx.keylessInstance;
    return check.pass(
      `Not logged in — running on the unclaimed accountless application ${keylessLabel(keyless.value, instance)}. ${yield* claimHint(ctx)}`,
    );
  }

  // A local key that isn't a secret key at all is the one keyless state that
  // is genuinely broken — report it here as the named diagnosis, once, rather
  // than letting it crash every keyless-aware check (see KeylessResolution).
  if (Option.isSome(keyError)) {
    return check.fail(
      `Not logged in, and the local secret key is unusable: ${keyError.value.message}`,
      {
        remedy: "Fix or remove the malformed key, or run `clerk auth login` to authenticate.",
        fixable: false,
      },
    );
  }

  return check.fail("Not logged in", {
    remedy: "Run `clerk auth login` to authenticate.",
  });
});

export const checkHostExecution = Effect.fn("doctor.checkHostExecution")(function* () {
  const check = defineCheck(CHECK_NAME.hostExecution);
  if (!(yield* Mode).isAgent) {
    return check.pass("Skipped (human mode)");
  }

  const probe = yield* (yield* HostCapability).stateProbe;
  if (probe.ok) {
    return check.pass("Host-only Clerk state is writable in agent mode");
  }

  return check.warn("Host-only Clerk state is not writable in agent mode", {
    detail: formatHostStateProbeFailures(probe.failures),
    remedy:
      "This may be a sandboxed run. Re-run the command on the host shell before trusting auth, link, env, or API failures.",
    fixable: false,
  });
});

/**
 * The stored session's user, `None` when nothing usable is stored.
 */
const authenticatedUser = Effect.gen(function* () {
  const token = yield* (yield* Credentials).validToken;
  if (Option.isNone(token)) return Option.none<string>();
  const userInfo = yield* (yield* TokenExchange).userInfo(token.value);
  return Option.some(userLabel(userInfo));
});

export const checkTokenValid = Effect.fn("doctor.checkTokenValid")(function* (ctx: DoctorContext) {
  const check = defineCheck(CHECK_NAME.tokenValid, FIXES.login);
  if (ctx.hasPlatformAPIKey) {
    const verified = yield* Effect.result(ctx.verifyAccountAccess);
    if (Result.isSuccess(verified)) return check.pass("Platform API key access verified");
    const error = verified.failure;
    if (isAuthFailure(error) || error instanceof InvalidKeyFormatError) {
      return check.fail("Platform API key is invalid or lacks applications:read access", {
        remedy:
          "Replace CLERK_PLATFORM_API_KEY with a valid key that has applications:read access, then rerun `clerk doctor`.",
        fixable: false,
      });
    }
    return check.warn("Could not reach Clerk to verify the Platform API key", {
      detail: failureMessage(error),
      remedy: "Check your network connection and rerun `clerk doctor`.",
      fixable: false,
    });
  }

  if (!(yield* ctx.hasStoredCredentials)) {
    const { target } = yield* ctx.keyless;
    return Option.isSome(target)
      ? check.pass("No account session — not required for this accountless application")
      : check.skip("no token");
  }

  const user = yield* Effect.result(authenticatedUser);
  if (Result.isSuccess(user)) {
    return Option.match(user.success, {
      onNone: () => check.skip("no token"),
      onSome: (label) => check.pass(`Authenticated as ${label}`),
    });
  }

  if (!isAuthFailure(user.failure)) {
    return check.warn("Could not reach Clerk to verify authentication — network issue", {
      detail:
        "Your stored token from a previous login is likely still valid. " +
        "The auth server was unreachable.",
      remedy:
        "Check your network connection. If issues persist, run `clerk auth login` to re-authenticate.",
    });
  }

  // OAuth userinfo isn't available in every environment that accepts the
  // same session through the Platform API. Only a confirmed account read
  // overrides the rejection; anything else keeps the expired result.
  if (Result.isSuccess(yield* Effect.result(ctx.verifyAccountAccess))) {
    return check.pass("Account access verified through the Clerk API");
  }

  // Same fallback whoami uses: an expired session doesn't strand a keyless
  // project, so don't tell the user their setup is broken.
  const { target } = yield* ctx.keyless;
  if (Option.isSome(target)) {
    const instance = yield* ctx.keylessInstance;
    return check.warn(
      `Stored session is expired — falling back to the accountless application ${keylessLabel(target.value, instance)}`,
      {
        remedy:
          "Run `clerk auth login` to re-authenticate your account (optional for accountless work).",
        fixable: false,
      },
    );
  }

  return check.fail("Token is expired or invalid", {
    remedy: "Run `clerk auth login` to re-authenticate.",
  });
});

const RESOLUTION_LABELS: Record<string, string> = {
  remote: "git remote",
  "git-common-dir": "git repo",
  directory: "directory",
};

export const checkProjectLinked = Effect.fn("doctor.checkProjectLinked")(function* (
  ctx: DoctorContext,
) {
  const check = defineCheck(CHECK_NAME.projectLinked, FIXES.link);
  const resolved = yield* ctx.profile;
  if (Option.isSome(resolved)) {
    const { path, profile, resolvedVia } = resolved.value;
    const via = `via ${RESOLUTION_LABELS[resolvedVia] ?? resolvedVia} (${path})`;

    return check.pass(
      `Linked ${via}`,
      `Workspace: ${profile.workspaceId || "(none)"}\nDev instance: ${profile.instances.development}\nProd instance: ${profile.instances.production ?? "(not set)"}`,
    );
  }

  // Unlinked isn't automatically broken: a project running on an unclaimed
  // accountless application has nothing to link yet.
  const { target } = yield* ctx.keyless;
  if (Option.isSome(target)) {
    const label = keylessLabel(target.value, yield* ctx.keylessInstance);

    // Someone with an account who hasn't linked this directory *could* reach
    // the full account configuration — say so, unlike the fully unclaimed case.
    if (yield* ctx.hasAccountCredentials) {
      return check.warn(
        `Not linked — using the accountless application ${label}, which covers fewer settings`,
        {
          remedy: "Run `clerk link` to use the full account configuration.",
          fixable: true,
        },
      );
    }

    return check.pass(
      `Not linked — running on the unclaimed accountless application ${label}. ${yield* claimHint(ctx)}`,
    );
  }

  return check.fail("Not linked to a Clerk application", {
    remedy: "Run `clerk link` to associate this project with a Clerk app.",
  });
});

export const checkLinkedAppExists = Effect.fn("doctor.checkLinkedAppExists")(function* (
  ctx: DoctorContext,
) {
  const check = defineCheck(CHECK_NAME.linkedAppExists, FIXES.link);
  if (!(yield* ctx.hasAccountCredentials)) {
    // This check is account-only — the Platform API application record has no
    // keyless equivalent — so an unclaimed keyless project has nothing to skip
    // *over*, just nothing to verify.
    const { target } = yield* ctx.keyless;
    return check.skip(
      Option.isSome(target)
        ? "accountless application, no linked app to verify"
        : "not authenticated",
    );
  }

  const resolved = yield* ctx.profile;
  if (Option.isNone(resolved)) return check.skip("no project linked");

  const app = yield* Effect.result(ctx.application);
  if (Result.isSuccess(app)) {
    if (Option.isNone(app.success)) return check.skip("could not fetch application");
    const { name, application_id } = app.success.value;
    return check.pass(`Application "${name || application_id}" (${application_id}) is reachable`);
  }

  const error = app.failure;
  if (error instanceof PlapiRequestError && error.status === 404) {
    return check.fail(`Application ${resolved.value.profile.appId} not found on Clerk`, {
      remedy:
        "The application doesn't exist or may have been deleted from the Clerk Dashboard. Run `clerk link` to link to a different application, or `clerk unlink` to remove the stale link.",
    });
  }
  return check.fail(`Could not reach Clerk to verify application: ${failureMessage(error)}`, {
    remedy: "Check your network connection and authentication.",
    fixable: false,
  });
});

export const checkInstances = Effect.fn("doctor.checkInstances")(function* (ctx: DoctorContext) {
  const check = defineCheck(CHECK_NAME.instances, FIXES.link);
  if (!(yield* ctx.hasAccountCredentials)) {
    // A linked profile's dev/prod instance IDs are an account-only concept —
    // the secret key on disk already addresses its one instance directly.
    const { target } = yield* ctx.keyless;
    return check.skip(
      Option.isSome(target)
        ? "accountless application, no linked instances to verify"
        : "not authenticated",
    );
  }

  const resolved = yield* ctx.profile;
  if (Option.isNone(resolved)) return check.skip("no project linked");

  const app = yield* Effect.result(ctx.application);
  if (Result.isFailure(app)) {
    return check.fail(`Could not verify instances: ${failureMessage(app.failure)}`, {
      remedy: "Check your network connection and authentication.",
      fixable: false,
    });
  }
  if (Option.isNone(app.success)) return check.skip("could not fetch application");
  const apiInstanceIds = new Set(app.success.value.instances.map((i) => i.instance_id));

  const devId = resolved.value.profile.instances.development;
  const prodId = resolved.value.profile.instances.production;

  const parts: string[] = [];
  const stale: string[] = [];

  const classify = (label: string, id: string) => {
    const target = apiInstanceIds.has(id) ? parts : stale;
    target.push(`${label} (${id})`);
  };

  classify("development", devId);
  if (prodId) classify("production", prodId);

  if (stale.length > 0) {
    return check.fail(`Instance ID mismatch: ${stale.join(", ")} not found in application`, {
      remedy:
        "Run `clerk link` to re-link with valid instances, or `clerk unlink` and `clerk link` to start fresh.",
    });
  }

  if (!prodId) {
    return check.warn(`Instance IDs: ${parts.join(", ")} (production not configured)`, {
      detail: "Production instance is optional but recommended for deployment.",
    });
  }

  return check.pass(`Instance IDs: ${parts.join(", ")}`);
});

const ENV_FILES = [".env.local", ".env"] as const;

const readEnvEntries = Effect.fn("doctor.readEnvEntries")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const entries: Record<string, string> = {};
  for (const line of parseEnvFile(yield* fs.readFileString(path))) {
    if (line.type === "entry") entries[line.key] = line.value;
  }
  return entries;
});

const findEnvFile = Effect.fn("doctor.findEnvFile")(function* (cwd: string) {
  const found = yield* (yield* ProjectFiles).findEnvFile(cwd, ENV_FILES);
  if (Option.isNone(found)) return Option.none<{ name: string; entries: Record<string, string> }>();
  const entries = yield* readEnvEntries(join(cwd, found.value));
  return Option.some({ name: found.value, entries });
});

const identifyEnvironment = Effect.fn("doctor.identifyEnvironment")(function* (
  ctx: DoctorContext,
  publishableKeyValue: string,
  secretKeyValue: string,
) {
  const app = yield* ctx.application.pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(app)) return null;

  const match =
    app.value.instances.find((i) => i.publishable_key === publishableKeyValue) ??
    app.value.instances.find((i) => i.secret_key === secretKeyValue);
  return match?.environment_type ?? null;
});

export const checkEnvVars = Effect.fn("doctor.checkEnvVars")(function* (ctx: DoctorContext) {
  const check = defineCheck(CHECK_NAME.envVars, () => FIXES.envPull(ctx.cwd));
  const files = yield* ProjectFiles;
  const found = yield* findEnvFile(ctx.cwd);

  if (Option.isNone(found)) {
    return check.warn("No .env.local or .env file found", {
      remedy: "Run `clerk env pull` to create one with your Clerk keys.",
      fixable: true,
    });
  }

  const { name: foundFile, entries } = found.value;
  const publishableKeyName = yield* files.publishableKeyName(ctx.cwd);
  const secretKeyName = yield* files.secretKeyName(ctx.cwd);
  const hasPublishable = publishableKeyName in entries && entries[publishableKeyName] !== "";
  const hasSecret = secretKeyName in entries && entries[secretKeyName] !== "";

  if (!hasPublishable || !hasSecret) {
    const missing: string[] = [];
    if (!hasPublishable) missing.push(publishableKeyName);
    if (!hasSecret) missing.push(secretKeyName);

    return check.warn(`${foundFile} is missing: ${missing.join(", ")}`, {
      remedy: "Run `clerk env pull` to populate your environment variables.",
      fixable: true,
    });
  }

  const envLabel = yield* identifyEnvironment(
    ctx,
    entries[publishableKeyName]!,
    entries[secretKeyName]!,
  );

  if (envLabel) {
    return check.pass(
      `${foundFile} contains ${publishableKeyName} and ${secretKeyName} (${envLabel} instance)`,
    );
  }

  return check.pass(`${foundFile} contains ${publishableKeyName} and ${secretKeyName}`);
});

// ── Pinned JWT key check ─────────────────────────────────────────────────────

const BACKEND_PACKAGE = "@clerk/backend";

/**
 * The first `@clerk/backend` release on each major whose `jwtKey` path accepts
 * every signing key size. Signing key size differs per instance, and newer
 * instances use 3072-bit keys, which earlier releases fail with
 * `token-invalid-signature` when verifying against a pinned key. 1.x has no
 * such release; majors after the last listed one include the change.
 */
const JWT_KEY_MIN_BACKEND: Record<number, string> = { 2: "2.35.0", 3: "3.36.0" };
const JWT_KEY_LATEST_LISTED_MAJOR = 3;

const JWT_KEY_DETAIL =
  "Signing key size differs per instance; newer instances use 3072-bit keys. With a pinned JWT key, `@clerk/backend` before 3.36.0 (Core 3) or 2.35.0 (Core 2) rejects tokens signed with those keys (`token-invalid-signature`).";

/** Names of the non-empty `*CLERK_JWT_KEY` variables. Values are never read out. */
function pinnedJwtKeyNames(entries: Record<string, string | undefined>): string[] {
  return Object.keys(entries).filter((key) => key.endsWith("CLERK_JWT_KEY") && !!entries[key]);
}

/** Node-style lookup of `node_modules/<name>` from `startDir` upward. */
const findPackageDir = Effect.fn("doctor.findPackageDir")(function* (
  startDir: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  let dir = startDir;
  while (true) {
    const pkgDir = join(dir, "node_modules", name);
    if (yield* fs.exists(join(pkgDir, "package.json"))) return pkgDir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
});

const PackageVersion = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));
const readPackageVersion = Effect.fn("doctor.readPackageVersion")(function* (pkgDir: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(join(pkgDir, "package.json")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(PackageVersion)),
    Effect.map((pkg) => pkg.version),
    Effect.orElseSucceed(() => null),
  );
});

/**
 * The `@clerk/backend` the project's Clerk SDK loads. Resolving from the SDK's
 * real path first finds a copy nested under it (npm) or beside it in the
 * store (pnpm), which a lookup from the cwd alone misses.
 */
const findBackendDir = Effect.fn("doctor.findBackendDir")(function* (cwd: string) {
  const files = yield* ProjectFiles;
  const sdk = Option.getOrUndefined(yield* files.detectFramework(cwd))?.sdk;
  if (sdk && sdk !== BACKEND_PACKAGE) {
    const sdkDir = yield* findPackageDir(cwd, sdk);
    const fs = yield* FileSystem.FileSystem;
    const realSdkDir = sdkDir
      ? yield* fs.realPath(sdkDir).pipe(Effect.orElseSucceed(() => null))
      : null;
    const nested = realSdkDir ? yield* findPackageDir(realSdkDir, BACKEND_PACKAGE) : null;
    if (nested) return nested;
  }
  return yield* findPackageDir(cwd, BACKEND_PACKAGE);
});

export const checkJwtKey = Effect.fn("doctor.checkJwtKey")(function* ({ cwd }: DoctorContext) {
  const check = defineCheck(CHECK_NAME.jwtKey);
  const fs = yield* FileSystem.FileSystem;
  // Unlike the env-file check, read every env file: a key pinned in `.env`
  // still applies when `.env.local` exists.
  const fileNames = yield* Effect.forEach(ENV_FILES, (file) =>
    Effect.gen(function* () {
      const path = join(cwd, file);
      if (!(yield* fs.exists(path))) return [];
      return pinnedJwtKeyNames(yield* readEnvEntries(path));
    }),
  );
  // Names are discovered at runtime, including framework-specific prefixes.
  const envNames = yield* Effect.sync(() => pinnedJwtKeyNames(process.env));
  const names = [...new Set([...fileNames.flat(), ...envNames])].sort();

  if (names.length === 0) {
    return check.pass("Skipped (no pinned JWT key configured)");
  }

  const keyLabel = names.join(", ");
  const removeKey = `remove ${keyLabel} so tokens are verified through the JWKS with your secret key`;
  const backendDir = yield* findBackendDir(cwd);
  // Without a package.json this isn't a JavaScript project (Go, Python, ...),
  // so `@clerk/backend` is not what verifies its tokens.
  if (!backendDir && Option.isNone(yield* (yield* ProjectFiles).dependencies(cwd))) {
    return check.pass("Skipped (no package.json found)");
  }
  const version = backendDir ? yield* readPackageVersion(backendDir) : null;
  const parsed = version ? semver.parse(version) : null;

  if (!parsed) {
    return check.warn(
      `${keyLabel} is set, but the installed \`@clerk/backend\` version could not be determined`,
      {
        detail: JWT_KEY_DETAIL,
        remedy: `Make sure \`@clerk/backend\` is 3.36.0+ (Core 3) or 2.35.0+ (Core 2), or ${removeKey}.`,
      },
    );
  }

  const min = JWT_KEY_MIN_BACKEND[parsed.major];
  const supported =
    parsed.major > JWT_KEY_LATEST_LISTED_MAJOR || (min !== undefined && semver.gte(parsed, min));

  if (supported) {
    return check.pass(
      `\`@clerk/backend\` ${version} verifies ${keyLabel} for every signing key size`,
    );
  }

  const upgrade =
    min === undefined
      ? "Upgrade to a Clerk SDK built on `@clerk/backend` 3.36.0+ (Core 3) or 2.35.0+ (Core 2)"
      : `Upgrade \`@clerk/backend\` to ${min}+ (directly or through your Clerk framework SDK)`;
  return check.warn(
    `\`@clerk/backend\` ${version} can't verify tokens from 3072-bit signing keys with ${keyLabel}`,
    { detail: JWT_KEY_DETAIL, remedy: `${upgrade}, or ${removeKey}.` },
  );
});

export const checkConfigFile = Effect.fn("doctor.checkConfigFile")(function* () {
  const check = defineCheck(CHECK_NAME.configFile, FIXES.login);
  const fs = yield* FileSystem.FileSystem;
  const configFile = (yield* CliConfig).path;
  if (!(yield* fs.exists(configFile))) {
    return check.warn(`${configFile} does not exist`, {
      detail: "The config file is created when you first run `clerk auth login` or `clerk link`.",
      remedy: "Run `clerk auth login` to initialize the CLI.",
      fixable: true,
    });
  }

  const text = yield* fs.readFileString(configFile);
  let config: { profiles?: Record<string, unknown>; auth?: unknown };
  try {
    config = JSON.parse(text) as typeof config;
  } catch (error) {
    return check.fail(`${configFile} failed to parse`, {
      detail: errorMessage(error),
      remedy: `Check the JSON syntax in ${configFile}, or delete it and re-run \`clerk auth login\`.`,
    });
  }
  const profileCount = Object.keys(config.profiles ?? {}).length;
  const hasAuth = !!config.auth;
  return check.pass(
    `${configFile} is valid (${profileCount} profile${profileCount !== 1 ? "s" : ""}, auth: ${hasAuth ? "yes" : "no"})`,
  );
});

// ── CLI version check ─────────────────────────────────────────────────────────

export const checkCliVersion = Effect.fn("doctor.checkCliVersion")(function* () {
  const check = defineCheck(CHECK_NAME.cliVersion);
  const installer = yield* Installer;
  const { version, isDevBuild } = installer.running;
  if (isDevBuild) {
    return check.pass("Running development build");
  }

  const channel = installer.channel;
  const channelLabel = formatChannelLabel(channel);

  const latest = yield* Effect.option(installer.latestVersion(channel, { timeout: "3 seconds" }));
  if (Option.isNone(latest)) {
    return check.warn("Could not reach npm registry to check for updates", {
      detail: "Check your network connection.",
      fixable: false,
    });
  }

  // Write to cache so the postAction notification fires from cache next time
  yield* installer.writeUpdateCache(latest.value, channel);

  if (compareSemver(latest.value, version) <= 0) {
    return check.pass(`Up to date (${version}${channelLabel})`);
  }

  return check.warn(`Update available: ${version} → ${latest.value}${channelLabel}`, {
    remedy: `Run \`clerk update${formatChannelFlag(channel)}\` to update`,
  });
});

// ── Shell completion check ───────────────────────────────────────────────────

type DetectedShell = "bash" | "zsh" | "fish";

const detectShell = Effect.gen(function* () {
  // FISH_VERSION is set by fish itself, so it's a stronger signal than $SHELL — which only reflects
  // the login shell and won't follow an interactive `chsh`-less switch into fish.
  if (Option.isSome(yield* optionalEnv("FISH_VERSION"))) return "fish";
  const name = Option.getOrUndefined(yield* optionalEnv("SHELL"))
    ?.split("/")
    .pop();
  if (name === "bash" || name === "zsh" || name === "fish") return name;
  return null;
});

const fileContains = Effect.fn("doctor.fileContains")(function* (paths: string[], needle: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const path of paths) {
    if (!(yield* fs.exists(path))) continue;
    if ((yield* fs.readFileString(path)).includes(needle)) return true;
  }
  return false;
});

const fileExists = Effect.fn("doctor.fileExists")(function* (path: string) {
  return yield* (yield* FileSystem.FileSystem).exists(path);
});

const SHELL_COMPLETION = {
  fish: {
    isInstalled: (home: string) => fileExists(join(home, ".config/fish/completions/clerk.fish")),
    remedy:
      "Run `mkdir -p ~/.config/fish/completions && clerk completion fish > ~/.config/fish/completions/clerk.fish`",
  },
  bash: {
    isInstalled: (home: string) =>
      fileContains([join(home, ".bashrc"), join(home, ".bash_profile")], "clerk completion"),
    remedy: 'Add `eval "$(clerk completion bash)"` to your ~/.bashrc',
  },
  zsh: {
    isInstalled: (home: string) =>
      Effect.flatMap(fileContains([join(home, ".zshrc")], "clerk completion"), (found) =>
        found ? Effect.succeed(true) : fileExists(join(home, ".zfunc/_clerk")),
      ),
    remedy:
      'Add `eval "$(clerk completion zsh)"` to your ~/.zshrc (run `clerk completion --help` for other install methods)',
  },
} satisfies Record<DetectedShell, { isInstalled: (home: string) => unknown; remedy: string }>;

export const checkShellCompletion = Effect.fn("doctor.checkShellCompletion")(function* () {
  const check = defineCheck(CHECK_NAME.shellCompletion);
  const shell = yield* detectShell;
  if (!shell) return check.pass("Shell completion (could not detect shell, skipped)");

  const home = Option.getOrElse(yield* optionalEnv("HOME"), homedir);
  const { isInstalled, remedy } = SHELL_COMPLETION[shell];

  if (yield* isInstalled(home)) return check.pass(`Shell completion installed for ${shell}`);
  return check.warn(`Shell completion not installed for ${shell}`, { remedy });
});
