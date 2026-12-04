/**
 * Tagged errors for the Effect code path, and the single boundary that turns
 * them into the {@link Failure} the global handler renders.
 *
 * Effect programs fail with these so each function's signature lists what it
 * can produce. `runCliEffect` maps a program's failure through
 * {@link toFailure} before rejecting, so the global handler in
 * `cli-program.ts`, exit codes, and telemetry read plain data and never load
 * Effect.
 */

import { Effect, Schema } from "effect";
import type { HttpClientError } from "effect/http";
import {
  AUTH_ERROR_REASON,
  type AuthErrorReason,
  BILLING_ERROR_REASON,
  docsUrlForMode,
  ERROR_CODE,
  type ErrorCode,
  errorMessage,
  EXIT_CODE,
  parseApiBody,
} from "../startup/errors.ts";
import { ABORTED, apiFailure, type Failure, failureOfThrown } from "../startup/failure.ts";

/**
 * A command example shown under an error.
 */
const Example = Schema.Struct({ command: Schema.String, description: Schema.String });

/**
 * A Platform API request came back with a non-ok status.
 */
export class PlapiRequestError extends Schema.TaggedError<PlapiRequestError>()(
  "PlapiRequestError",
  {
    status: Schema.Number,
    body: Schema.String,
    url: Schema.String,
    /** The response headers (lower-case names), kept by passthrough requests. */
    headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    context: Schema.optional(Schema.String),
  },
) {
  /**
   * The Clerk error code of the body's first error.
   */
  get code(): string | null {
    return parseApiBody(this.status, this.body).code;
  }

  /**
   * The `long_message` of the body's first error.
   */
  get longMessage(): string | null {
    return parseApiBody(this.status, this.body).longMessage;
  }
}

/**
 * A Platform API request succeeded but the body did not match the expected shape.
 */
export class PlapiResponseError extends Schema.TaggedError<PlapiResponseError>()(
  "PlapiResponseError",
  {
    url: Schema.String,
    detail: Schema.String,
    context: Schema.optional(Schema.String),
  },
) {}

/**
 * A Platform API resource the CLI validates field by field (Native API
 * settings, iOS registrations) came back in an unexpected shape.
 */
export class PlapiUnexpectedResponseError extends Schema.TaggedError<PlapiUnexpectedResponseError>()(
  "PlapiUnexpectedResponseError",
  {
    resource: Schema.String,
  },
) {}

/**
 * No usable credentials: not logged in, or the stored session has expired.
 */
export class AuthRequiredError extends Schema.TaggedError<AuthRequiredError>()(
  "AuthRequiredError",
  {
    reason: Schema.Literals([AUTH_ERROR_REASON.NOT_LOGGED_IN, AUTH_ERROR_REASON.SESSION_EXPIRED]),
    // Always set, even to `undefined`: an omitted key reads as the `""` that
    // errors inherit, which would hide the reason text.
    message: Schema.UndefinedOr(Schema.String),
    docsUrl: Schema.optional(Schema.String),
    /** Commands that get the user past the error. */
    examples: Schema.optional(Schema.Array(Example)),
  },
) {}

/**
 * A key was supplied with the wrong prefix (e.g. `sk_` where `ak_` was expected).
 */
export class InvalidKeyFormatError extends Schema.TaggedError<InvalidKeyFormatError>()(
  "InvalidKeyFormatError",
  {
    message: Schema.String,
  },
) {}

/**
 * The credentials file could not be read. Keychain failures never surface;
 * they read as no stored credentials.
 */
export class CredentialStoreError extends Schema.TaggedError<CredentialStoreError>()(
  "CredentialStoreError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/**
 * An OAuth endpoint answered with a non-2xx status.
 */
const Refused = Schema.TaggedStruct("Refused", { status: Schema.Number, body: Schema.String });

/**
 * The OAuth token endpoint did not hand back a usable session.
 *
 * `operation` is the grant that was redeemed: `refresh` for a stored refresh
 * token, `exchange` for the authorization code `clerk auth login` received.
 *
 * - `Refused`: a non-2xx response, with its status and body.
 * - `MissingRefreshToken`: a 2xx response without a refresh token to store.
 * - `Failed`: the request could not be made, or its response not read.
 *
 * `context` replaces the operation's prefix on a `Refused` failure.
 */
export class TokenExchangeError extends Schema.TaggedError<TokenExchangeError>()(
  "TokenExchangeError",
  {
    operation: Schema.Literals(["refresh", "exchange"]),
    context: Schema.optional(Schema.String),
    reason: Schema.Union([
      Refused,
      Schema.TaggedStruct("MissingRefreshToken", {}),
      Schema.TaggedStruct("Failed", { cause: Schema.Defect() }),
    ]),
  },
) {}

/**
 * The OAuth userinfo endpoint did not identify the signed-in user.
 *
 * - `Refused`: a non-2xx response, with its status and body.
 * - `Failed`: the request could not be made, or its body not decoded.
 */
export class UserInfoError extends Schema.TaggedError<UserInfoError>()("UserInfoError", {
  reason: Schema.Union([Refused, Schema.TaggedStruct("Failed", { cause: Schema.Defect() })]),
}) {}

/**
 * The browser sign-in did not hand an authorization code back to the loopback
 * callback server.
 *
 * - `Timeout`: no callback arrived in time.
 * - `Denied`: the authorization server redirected back with an `error`.
 * - `StateMismatch`: the callback's `state` was not the one this run sent.
 * - `MissingCode`: the callback carried no authorization code.
 * - `ListenFailed`: the server could not bind a loopback port.
 */
export class AuthCallbackError extends Schema.TaggedError<AuthCallbackError>()(
  "AuthCallbackError",
  {
    reason: Schema.Union([
      Schema.TaggedStruct("Timeout", {}),
      Schema.TaggedStruct("Denied", { description: Schema.String }),
      Schema.TaggedStruct("StateMismatch", {}),
      Schema.TaggedStruct("MissingCode", {}),
      Schema.TaggedStruct("ListenFailed", { cause: Schema.Defect() }),
    ]),
  },
) {}

/**
 * The CLI config file could not be checked for. A missing or malformed file
 * is not an error; it reads as the default config.
 */
export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * A Backend API request came back with a non-ok status.
 */
export class BapiRequestError extends Schema.TaggedError<BapiRequestError>()("BapiRequestError", {
  status: Schema.Number,
  body: Schema.String,
  url: Schema.String,
  context: Schema.optional(Schema.String),
  /** The response headers, keyed in lower case (`retry-after` on a 429). */
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
}) {}

/**
 * A Backend API request succeeded but the body did not match the expected shape.
 */
export class BapiResponseError extends Schema.TaggedError<BapiResponseError>()(
  "BapiResponseError",
  {
    message: Schema.String,
  },
) {}

/**
 * A Backend API request got no response within `seconds`.
 */
export class BapiTimeoutError extends Schema.TaggedError<BapiTimeoutError>()("BapiTimeoutError", {
  url: Schema.String,
  seconds: Schema.Number,
}) {}

/**
 * A Frontend API request came back with a non-ok status. `headers` keeps the
 * response headers (lower-case names), e.g. `retry-after` on a 429.
 */
export class FapiRequestError extends Schema.TaggedError<FapiRequestError>()("FapiRequestError", {
  status: Schema.Number,
  body: Schema.String,
  url: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  context: Schema.optional(Schema.String),
}) {}

/**
 * A Frontend API request succeeded but the body did not match the expected shape.
 */
export class FapiResponseError extends Schema.TaggedError<FapiResponseError>()(
  "FapiResponseError",
  {
    message: Schema.String,
  },
) {}

/**
 * The directory has no linked profile and no `--app` was passed.
 */
export class NotLinkedError extends Schema.TaggedError<NotLinkedError>()("NotLinkedError", {
  message: Schema.String,
}) {}

/**
 * No secret key could be found for a Backend API command. `usage` marks the
 * case where nothing named one at all, which exits like a usage error.
 */
export class NoSecretKeyError extends Schema.TaggedError<NoSecretKeyError>()("NoSecretKeyError", {
  message: Schema.String,
  docsUrl: Schema.optional(Schema.String),
  usage: Schema.Boolean,
}) {}

/**
 * The targeted instance doesn't exist in the profile or the application.
 */
export class InstanceNotFoundError extends Schema.TaggedError<InstanceNotFoundError>()(
  "InstanceNotFoundError",
  {
    message: Schema.String,
    docsUrl: Schema.optional(Schema.String),
  },
) {}

/**
 * A publishable and a secret key found locally belong to different applications.
 */
export class KeyPairMismatchError extends Schema.TaggedError<KeyPairMismatchError>()(
  "KeyPairMismatchError",
  {
    message: Schema.String,
  },
) {}

/**
 * The command needs a claimed application, but the target is an unclaimed
 * keyless one reached through its secret key.
 */
export class ClaimRequiredError extends Schema.TaggedError<ClaimRequiredError>()(
  "ClaimRequiredError",
  {
    message: Schema.String,
  },
) {}

/**
 * A deploy PLAPI call failed in a way `commands/deploy/errors.ts` translates
 * into a typed CLI error (plan too small, domain not allowed, application
 * gone, …), carrying that error's message and code.
 */
export class DeployRequestError extends Schema.TaggedError<DeployRequestError>()(
  "DeployRequestError",
  {
    message: Schema.String,
    code: Schema.Literals([
      ERROR_CODE.PLAN_INSUFFICIENT,
      ERROR_CODE.PROVIDER_DOMAIN_NOT_ALLOWED,
      ERROR_CODE.HOME_URL_TAKEN,
      ERROR_CODE.PRODUCTION_INSTANCE_EXISTS,
      ERROR_CODE.NOT_LINKED,
      ERROR_CODE.FORM_PARAM_INVALID,
      ERROR_CODE.DEPLOY_DOMAIN_MISSING,
      ERROR_CODE.DEPLOY_DOMAIN_UNCHECKED,
      ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED,
    ]),
    docsUrl: Schema.optional(Schema.String),
  },
) {}

/**
 * `clerk deploy` stopped with the deploy unfinished: the user skipped a step
 * (`deploy_paused`), cancelled a prompt (`deploy_cancelled`, exit 130), or
 * every DNS component verified while Clerk is still finalizing
 * (`deploy_finalizing`).
 */
export class DeployPausedError extends Schema.TaggedError<DeployPausedError>()(
  "DeployPausedError",
  {
    message: Schema.String,
    code: Schema.Literals([
      ERROR_CODE.DEPLOY_PAUSED,
      ERROR_CODE.DEPLOY_CANCELLED,
      ERROR_CODE.DEPLOY_FINALIZING,
    ]),
    exitCode: Schema.Literals([EXIT_CODE.GENERAL, EXIT_CODE.SIGINT]),
  },
) {}

/**
 * Invalid arguments or options, like `throwUsageError` in `errors.ts`.
 */
export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  message: Schema.String,
  /** The error code agents see; `usage_error` when unset. */
  code: Schema.optional(Schema.Literals(Object.values(ERROR_CODE))),
  docsUrl: Schema.optional(Schema.String),
  /** Shown beneath the error, as `throwUsageError`'s `examples`. */
  examples: Schema.optional(Schema.Array(Example)),
}) {}

/**
 * The OpenAPI catalog behind `clerk api ls` and the interactive request
 * builder could not be fetched, and there was no cached copy to fall back on.
 */
export class ApiCatalogError extends Schema.TaggedError<ApiCatalogError>()("ApiCatalogError", {
  url: Schema.String,
  detail: Schema.String,
}) {}

/**
 * `clerk webhooks listen` could not open its first relay connection in time.
 */
export class RelayUnreachableError extends Schema.TaggedError<RelayUnreachableError>()(
  "RelayUnreachableError",
  {},
) {}

/**
 * A project file (such as the env file being written) could not be read or written.
 */
export class ProjectFileError extends Schema.TaggedError<ProjectFileError>()("ProjectFileError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * A file the user named on the command line does not exist.
 */
export class MissingInputFileError extends Schema.TaggedError<MissingInputFileError>()(
  "MissingInputFileError",
  {
    file: Schema.String,
  },
) {}

/**
 * A file the user named on the command line was read, but holds no usable
 * data (malformed JSON, or not the shape the command expects).
 */
export class InvalidInputFileError extends Schema.TaggedError<InvalidInputFileError>()(
  "InvalidInputFileError",
  {
    message: Schema.String,
  },
) {}

/**
 * A billing or usage guardrail rejected the request: the feature isn't on the
 * plan, or its quota is used up.
 */
export class BillingError extends Schema.TaggedError<BillingError>()("BillingError", {
  message: Schema.String,
  reason: Schema.Literals(Object.values(BILLING_ERROR_REASON)),
  code: Schema.Literals([
    ERROR_CODE.IMPERSONATION_NOT_ENABLED,
    ERROR_CODE.IMPERSONATION_LIMIT_EXCEEDED,
  ]),
  docsUrl: Schema.optional(Schema.String),
}) {}

/**
 * `clerk impersonate revoke` found nothing it can revoke: the actor token was
 * already accepted, or no impersonation session carries the operator's stamp.
 */
export class ImpersonationError extends Schema.TaggedError<ImpersonationError>()(
  "ImpersonationError",
  {
    message: Schema.String,
    code: Schema.Literals([
      ERROR_CODE.ACTOR_TOKEN_ALREADY_ACCEPTED,
      ERROR_CODE.IMPERSONATION_SESSION_NOT_FOUND,
    ]),
    /** Shown beneath the error, as `CliError`'s `examples`. */
    examples: Schema.optional(
      Schema.Array(Schema.Struct({ command: Schema.String, description: Schema.String })),
    ),
  },
) {}

/**
 * An MCP client could not be driven: nothing to target, an invalid config, or
 * a client CLI that is missing or failed.
 */
export class McpError extends Schema.TaggedError<McpError>()("McpError", {
  message: Schema.String,
  code: Schema.Literals([
    ERROR_CODE.MCP_NO_CLIENT_DETECTED,
    ERROR_CODE.MCP_CLIENT_CONFIG_INVALID,
    ERROR_CODE.MCP_CLIENT_CLI_NOT_FOUND,
    ERROR_CODE.MCP_CLIENT_CLI_FAILED,
    ERROR_CODE.MCP_BRIDGE_REMOVED,
  ]),
  docsUrl: Schema.optional(Schema.String),
}) {}

/**
 * `clerk agents mcp` could not configure or check an MCP server: the URL is
 * held by another OAuth resource, the application is on the legacy OAuth
 * provider, the URL is not a registered server, or a check failed. A
 * registration that failed for another reason after instance settings were
 * turned on carries that failure's code, if it has one.
 */
export class AgentsMcpError extends Schema.TaggedError<AgentsMcpError>()("AgentsMcpError", {
  message: Schema.String,
  /** The error code agents see; `agents_mcp_failed` when unset. */
  code: Schema.optional(Schema.Literals(Object.values(ERROR_CODE))),
}) {}

/**
 * An MCP client config file could not be written.
 */
export class McpConfigFileError extends Schema.TaggedError<McpConfigFileError>()(
  "McpConfigFileError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/**
 * A file the user named on the command line could not be read.
 */
export class InputFileError extends Schema.TaggedError<InputFileError>()("InputFileError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * A request was still answered 429 after every retry the backoff allows.
 */
export class RateLimitExceededError extends Schema.TaggedError<RateLimitExceededError>()(
  "RateLimitExceededError",
  {
    attempts: Schema.Number,
  },
) {}

/**
 * No entry in a webhook's signature header matched the computed HMAC.
 */
export class WebhookSignatureError extends Schema.TaggedError<WebhookSignatureError>()(
  "WebhookSignatureError",
  {
    message: Schema.String,
  },
) {}

/**
 * `clerk doctor` finished with at least one failing check. `crashed` marks a
 * run where a check itself broke, which is a CLI bug rather than a finding
 * about the user's project.
 */
export class DoctorFailedError extends Schema.TaggedError<DoctorFailedError>()(
  "DoctorFailedError",
  {
    message: Schema.String,
    crashed: Schema.Boolean,
  },
) {}

/**
 * `clerk init` could not set up the project: no framework it recognizes, a
 * new project it could not create, or an accountless application Clerk sent
 * back without its keys.
 */
export class InitError extends Schema.TaggedError<InitError>()("InitError", {
  message: Schema.String,
  code: Schema.Literals([
    ERROR_CODE.FRAMEWORK_UNDETECTED,
    ERROR_CODE.BOOTSTRAP_UNSUPPORTED,
    ERROR_CODE.PROJECT_DIR_EXISTS,
    ERROR_CODE.GENERATOR_FAILED,
    ERROR_CODE.KEYLESS_APP_INCOMPLETE,
  ]),
}) {}

/**
 * A step of `clerk init` that runs as a plain function (a framework
 * scaffolder, the issue scan, native Apple setup) threw. The global handler
 * sees exactly what it threw.
 */
export class InitStepError extends Schema.TaggedError<InitStepError>()("InitStepError", {
  cause: Schema.Defect(),
}) {}

/**
 * Native Apple setup stopped on a condition the user can act on: the project
 * or Clerk application blocks automatic setup, changed after its preview, or
 * did not end up in the approved state.
 */
export class IOSSetupError extends Schema.TaggedError<IOSSetupError>()("IOSSetupError", {
  message: Schema.String,
  code: Schema.Literals([
    ERROR_CODE.IOS_SETUP_BLOCKED,
    ERROR_CODE.IOS_SETUP_STALE,
    ERROR_CODE.IOS_SETUP_PLAN_INVALID,
    ERROR_CODE.IOS_REMOTE_APPLY_FAILED,
    ERROR_CODE.IOS_REMOTE_VERIFY_FAILED,
    ERROR_CODE.PLAPI_UNEXPECTED_RESPONSE,
  ]),
}) {}

/**
 * Native Android setup stopped on a condition the user can act on: the project
 * or Clerk application blocks automatic setup, changed after its preview, or
 * did not end up in the approved state.
 */
export class AndroidSetupError extends Schema.TaggedError<AndroidSetupError>()(
  "AndroidSetupError",
  {
    message: Schema.String,
    code: Schema.Literals([
      ERROR_CODE.ANDROID_SETUP_BLOCKED,
      ERROR_CODE.ANDROID_SETUP_STALE,
      ERROR_CODE.ANDROID_REMOTE_VERIFY_FAILED,
      ERROR_CODE.PLAPI_UNEXPECTED_RESPONSE,
    ]),
  },
) {}

/**
 * Native Android setup found a project layout it doesn't edit. `clerk init`
 * falls back to the manual path on it (the key in the env file plus the
 * quickstart steps), so it is its own error; `reason` says why.
 */
export class AndroidUnsupportedLayoutError extends Schema.TaggedError<AndroidUnsupportedLayoutError>()(
  "AndroidUnsupportedLayoutError",
  {
    message: Schema.String,
    reason: Schema.String,
  },
) {}

/**
 * Native Android setup found more than one application module and nobody chose
 * one. `choices` lists what was found, for `--json`.
 */
export class AndroidSelectionRequiredError extends Schema.TaggedError<AndroidSelectionRequiredError>()(
  "AndroidSelectionRequiredError",
  {
    message: Schema.String,
    choices: Schema.Array(Schema.Struct({ module: Schema.String, buildPath: Schema.String })),
  },
) {}

/**
 * Native Android setup has no signing certificate fingerprint to register.
 * `identity` is what it found, as `--json` reports it.
 */
export class AndroidIdentityRequiredError extends Schema.TaggedError<AndroidIdentityRequiredError>()(
  "AndroidIdentityRequiredError",
  {
    message: Schema.String,
    identity: Schema.Unknown,
  },
) {}

/**
 * Native Sign in with Google needs the Google Web client ID and secret, which
 * only the user has. The plan, identity, Google Cloud steps, and Frontend API
 * host are what `--json` reports alongside the question.
 */
export class AndroidGoogleCredentialsRequiredError extends Schema.TaggedError<AndroidGoogleCredentialsRequiredError>()(
  "AndroidGoogleCredentialsRequiredError",
  {
    message: Schema.String,
    plan: Schema.Unknown,
    identity: Schema.Unknown,
    steps: Schema.Array(Schema.String),
    frontendHost: Schema.String,
  },
) {}

/**
 * A new native app (`clerk init --starter`) needs an answer only the user can
 * give. With `--json`, init also reports it as an `input-required` status
 * naming the flag to rerun with.
 */
export class NativeStarterInputError extends Schema.TaggedError<NativeStarterInputError>()(
  "NativeStarterInputError",
  {
    message: Schema.String,
    field: Schema.Literals(["name", "bundleId", "teamId", "androidPackage"]),
    suggestion: Schema.optional(Schema.String),
    choices: Schema.optional(
      Schema.Array(
        Schema.Struct({ id: Schema.String, name: Schema.String, personal: Schema.Boolean }),
      ),
    ),
    code: Schema.Literals([ERROR_CODE.USAGE_ERROR, ERROR_CODE.PROJECT_DIR_EXISTS]),
  },
) {}

/**
 * `clerk logs` could not find what it was asked for: no log group with that
 * ID (`log_group_not_found`), or a Backend API without the event type list
 * (`log_types_unavailable`).
 */
export class LogsError extends Schema.TaggedError<LogsError>()("LogsError", {
  message: Schema.String,
  code: Schema.Literals([ERROR_CODE.LOG_GROUP_NOT_FOUND, ERROR_CODE.LOG_TYPES_UNAVAILABLE]),
  examples: Schema.optional(
    Schema.Array(Schema.Struct({ command: Schema.String, description: Schema.String })),
  ),
}) {}

/**
 * The instance's plan doesn't include a billing feature a config write needs
 * (`clerk security fix` naming the gated checks), with a command that applies
 * the rest when there is one.
 */
export class PlanInsufficientError extends Schema.TaggedError<PlanInsufficientError>()(
  "PlanInsufficientError",
  {
    message: Schema.String,
    docsUrl: Schema.optional(Schema.String),
    /** Shown beneath the error, as `CliError`'s `examples`. */
    examples: Schema.optional(Schema.Array(Example)),
  },
) {}

/**
 * A `clerk migrate` step stopped on something other than bad input: an
 * export platform that refused or failed a request, a file that could not be
 * written, a run in a state the command cannot act on. Exits 1, like the
 * legacy `CliError` it replaces; bad input is a `UsageError` (exit 2).
 */
export class MigrateError extends Schema.TaggedError<MigrateError>()("MigrateError", {
  message: Schema.String,
  /** The error code agents see; `migrate_failed` when unset. */
  code: Schema.optional(Schema.Literals(Object.values(ERROR_CODE))),
  docsUrl: Schema.optional(Schema.String),
  /** Shown beneath the error, as `CliError`'s `examples`. */
  examples: Schema.optional(Schema.Array(Example)),
}) {}

/**
 * An `xcodebuild` run failed. `message` ends with the tail of Xcode's own
 * explanation, kept in `stderr`.
 */
export class XcodeCommandError extends Schema.TaggedError<XcodeCommandError>()(
  "XcodeCommandError",
  {
    message: Schema.String,
    stderr: Schema.String,
  },
) {
  /**
   * `message`, followed by the last lines of `stderr`.
   */
  static fromOutput(message: string, stderr = ""): XcodeCommandError {
    // Package URLs can embed credentials (https://user:token@host/...).
    const tail = stderr
      .trim()
      .split("\n")
      .slice(-12)
      .join("\n")
      .replace(/:\/\/[^\s/@]+@/g, "://***@");
    return new XcodeCommandError({
      message: tail ? `${message}\n\nXcode reported:\n${tail}` : message,
      stderr,
    });
  }
}

/**
 * Native Apple setup found more than one app (or none) and nobody chose one.
 */
export class IOSSelectionRequiredError extends Schema.TaggedError<IOSSelectionRequiredError>()(
  "IOSSelectionRequiredError",
  {
    message: Schema.String,
    choices: Schema.Array(
      Schema.Struct({ project: Schema.String, targetId: Schema.String, targetName: Schema.String }),
    ),
  },
) {}

/**
 * Native Apple setup can't settle the Bundle ID or App ID Prefix to register.
 * `identity` is what it found, as `--json` reports it.
 */
export class IOSIdentityRequiredError extends Schema.TaggedError<IOSIdentityRequiredError>()(
  "IOSIdentityRequiredError",
  {
    message: Schema.String,
    identity: Schema.Unknown,
  },
) {}

const KeyOwner = Schema.Struct({ appId: Schema.String, appName: Schema.optional(Schema.String) });

/**
 * An existing Apple app passes `Clerk.configure` a publishable key that belongs to another
 * application than the link, so native setup stopped before changing anything. `keys` names each
 * mismatched configuration; `relink` is set when relinking would fix every configuration, with
 * the key's application when it's known. With `--json` it's reported as `input-required`.
 */
export class IOSPublishableKeyMismatchError extends Schema.TaggedError<IOSPublishableKeyMismatchError>()(
  "IOSPublishableKeyMismatchError",
  {
    message: Schema.String,
    keys: Schema.Array(
      Schema.Struct({
        configuration: Schema.String,
        source: Schema.String,
        frontendApiHost: Schema.String,
        /** The key that keeps the linked application here, such as "Linked (app_123)'s production publishable key". */
        replacement: Schema.String,
        /** The key's application, when it's among the applications the CLI can list. */
        application: Schema.optional(KeyOwner),
      }),
    ),
    relink: Schema.optional(Schema.Struct({ application: Schema.optional(KeyOwner) })),
    /** A configuration whose key belongs to the linked application. */
    matching: Schema.optional(Schema.String),
    /** Configurations whose key couldn't be read. */
    unverified: Schema.Array(Schema.String),
  },
) {}

/**
 * The user declined or cancelled a prompt. Not a failure: the global handler
 * exits cleanly with no error output, as for `throwUserAbort` in `errors.ts`.
 */
export class UserAbortError extends Schema.TaggedError<UserAbortError>()("UserAbortError", {}) {}

/**
 * The npm registry could not say which version is the latest.
 *
 * - `Unreachable`: the request failed, timed out, or its body was unreadable.
 * - `Status`: a non-2xx response.
 * - `Malformed`: a 2xx response without a usable version for the channel.
 */
export class UpdateCheckError extends Schema.TaggedError<UpdateCheckError>()("UpdateCheckError", {
  reason: Schema.Union([
    Schema.TaggedStruct("Unreachable", {}),
    Schema.TaggedStruct("Status", { status: Schema.Number }),
    Schema.TaggedStruct("Malformed", {}),
  ]),
}) {}

/**
 * A package manager's global install of a new CLI version did not succeed.
 *
 * - `PermissionDenied`: the install needs elevated rights; `hint` is the command to retry.
 * - `InstallerNotFound`: the package manager is not on PATH.
 * - `Failed`: the install failed for a reason the installer didn't attribute.
 * - `StaleTap`: Homebrew installed an older version than the one requested.
 */
export class UpdateInstallError extends Schema.TaggedError<UpdateInstallError>()(
  "UpdateInstallError",
  {
    reason: Schema.Union([
      Schema.TaggedStruct("PermissionDenied", { hint: Schema.String }),
      Schema.TaggedStruct("InstallerNotFound", { installer: Schema.String }),
      Schema.TaggedStruct("Failed", { stderr: Schema.String }),
      Schema.TaggedStruct("StaleTap", {
        installed: Schema.String,
        expected: Schema.String,
        packageSpec: Schema.String,
      }),
    ]),
  },
) {}

/**
 * The requested CLI environment has no profile in this build.
 */
export class InvalidEnvironmentError extends Schema.TaggedError<InvalidEnvironmentError>()(
  "InvalidEnvironmentError",
  {
    message: Schema.String,
  },
) {}

/**
 * A prompt was needed but nobody can answer it: the run is in agent mode, or
 * the command needs a terminal on stdin.
 */
export class NoInteractiveTerminalError extends Schema.TaggedError<NoInteractiveTerminalError>()(
  "NoInteractiveTerminalError",
  {
    message: Schema.String,
  },
) {}

/**
 * The user's editor could not be run: `command` is not installed or not
 * executable, or it was killed.
 */
export class EditorError extends Schema.TaggedError<EditorError>()("EditorError", {
  command: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * Attach a human-readable context to PLAPI failures. The global handler prints
 * it as the error's prefix.
 */
export const withApiContext =
  (context: string) =>
  <A, E, R>(
    effect: Effect.Effect<A, E | PlapiRequestError | PlapiResponseError, R>,
  ): Effect.Effect<A, E | PlapiRequestError | PlapiResponseError, R> =>
    Effect.mapError(effect, (error) => {
      if (error instanceof PlapiRequestError) return new PlapiRequestError({ ...error, context });
      if (error instanceof PlapiResponseError) return new PlapiResponseError({ ...error, context });
      return error;
    });

/**
 * Attach a human-readable context to BAPI failures, like {@link withApiContext}.
 */
export const withBapiContext =
  (context: string) =>
  <A, E, R>(
    effect: Effect.Effect<A, E | BapiRequestError, R>,
  ): Effect.Effect<A, E | BapiRequestError, R> =>
    Effect.mapError(effect, (error) =>
      error instanceof BapiRequestError ? new BapiRequestError({ ...error, context }) : error,
    );

/**
 * Fail with a {@link ProjectFileError} for `path` in place of whatever
 * reading, writing, or checking it failed with, which becomes its cause.
 */
export const asProjectFileError =
  (path: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, ProjectFileError, R> =>
    Effect.mapError(effect, (cause) => new ProjectFileError({ path, cause }));

const EffectCliError = Schema.Union([
  PlapiRequestError,
  PlapiResponseError,
  PlapiUnexpectedResponseError,
  AuthRequiredError,
  InvalidKeyFormatError,
  CredentialStoreError,
  TokenExchangeError,
  UserInfoError,
  AuthCallbackError,
  ConfigError,
  BapiRequestError,
  BapiResponseError,
  BapiTimeoutError,
  FapiRequestError,
  FapiResponseError,
  NotLinkedError,
  NoSecretKeyError,
  InstanceNotFoundError,
  KeyPairMismatchError,
  ClaimRequiredError,
  DeployRequestError,
  DeployPausedError,
  UsageError,
  ProjectFileError,
  BillingError,
  ImpersonationError,
  McpError,
  McpConfigFileError,
  AgentsMcpError,
  UpdateCheckError,
  UpdateInstallError,
  InputFileError,
  InvalidInputFileError,
  MissingInputFileError,
  WebhookSignatureError,
  RateLimitExceededError,
  RelayUnreachableError,
  ApiCatalogError,
  UserAbortError,
  NoInteractiveTerminalError,
  EditorError,
  InvalidEnvironmentError,
  DoctorFailedError,
  InitError,
  InitStepError,
  IOSSetupError,
  XcodeCommandError,
  IOSSelectionRequiredError,
  IOSIdentityRequiredError,
  IOSPublishableKeyMismatchError,
  AndroidSetupError,
  AndroidUnsupportedLayoutError,
  AndroidSelectionRequiredError,
  AndroidIdentityRequiredError,
  AndroidGoogleCredentialsRequiredError,
  NativeStarterInputError,
  LogsError,
  MigrateError,
  PlanInsufficientError,
]);

/**
 * Every tagged failure the Effect code path can surface to the CLI boundary.
 */
export type EffectCliError = typeof EffectCliError.Type;

/**
 * Every failure a command program may surface to {@link toFailure}: the
 * tagged errors, plus a request that never got a response.
 */
export type CliFailure = EffectCliError | HttpClientError.HttpClientError;

const isEffectCliError = Schema.is(EffectCliError);

const AUTH_ERROR_MESSAGE: Record<AuthErrorReason, string> = {
  [AUTH_ERROR_REASON.NOT_LOGGED_IN]: "Not logged in. Run `clerk auth login` to authenticate",
  [AUTH_ERROR_REASON.SESSION_EXPIRED]: "Session expired. Run `clerk auth login` to re-authenticate",
};

/**
 * A known failure, as the handler renders it.
 */
const cli = (
  message: string,
  options: {
    code?: ErrorCode;
    exitCode?: number;
    docsUrl?: string;
    examples?: ReadonlyArray<{ readonly command: string; readonly description: string }>;
  } = {},
): Failure => ({
  kind: "cli",
  message,
  ...(options.code === undefined ? {} : { code: options.code }),
  exitCode: options.exitCode ?? EXIT_CODE.GENERAL,
  ...(options.docsUrl === undefined ? {} : { docsUrl: docsUrlForMode(options.docsUrl) }),
  ...(options.examples === undefined
    ? {}
    : { examples: options.examples.map((example) => ({ ...example })) }),
});

/**
 * A failure without an error code: agents get `unexpected_error`.
 */
const unexpected = (message: string): Failure => ({ kind: "unexpected", message });

function fromTagged(error: EffectCliError): Failure {
  switch (error._tag) {
    case "PlapiRequestError":
      return apiFailure(error.status, error.body, { context: error.context, url: error.url });
    case "PlapiResponseError":
      return cli(
        `${error.context ?? "Request failed"}: unexpected response from the Platform API (${error.detail})`,
        { code: ERROR_CODE.PLAPI_UNEXPECTED_RESPONSE },
      );
    case "PlapiUnexpectedResponseError":
      return cli(`Clerk returned an unexpected ${error.resource} response.`, {
        code: ERROR_CODE.PLAPI_UNEXPECTED_RESPONSE,
      });
    case "AuthRequiredError":
      return cli(error.message ?? AUTH_ERROR_MESSAGE[error.reason], {
        code: ERROR_CODE.AUTH_REQUIRED,
        docsUrl: error.docsUrl,
        examples: error.examples,
      });
    case "InvalidKeyFormatError":
      return cli(error.message, { code: ERROR_CODE.INVALID_KEY_FORMAT });
    case "CredentialStoreError":
    case "ConfigError":
    case "ProjectFileError":
    case "McpConfigFileError":
      // Unwrapped so the user sees the system error itself.
      return toFailure(error.cause);
    case "TokenExchangeError":
      return fromTokenExchange(error);
    case "UserInfoError":
      return fromUserInfo(error.reason);
    case "AuthCallbackError":
      return fromAuthCallback(error.reason);
    case "BapiRequestError":
      return apiFailure(error.status, error.body, { context: error.context });
    case "BapiResponseError":
      return cli(error.message, { code: ERROR_CODE.BAPI_UNEXPECTED_RESPONSE });
    case "BapiTimeoutError":
      return cli(`Could not reach ${error.url} within ${error.seconds}s.`, {
        code: ERROR_CODE.BAPI_TIMEOUT,
      });
    case "FapiRequestError":
      return apiFailure(error.status, error.body, { context: error.context, url: error.url });
    case "FapiResponseError":
      return cli(error.message, { code: ERROR_CODE.FAPI_ERROR });
    case "NotLinkedError":
      return cli(error.message, { code: ERROR_CODE.NOT_LINKED });
    case "NoSecretKeyError":
      return cli(error.message, {
        code: ERROR_CODE.NO_SECRET_KEY,
        docsUrl: error.docsUrl,
        ...(error.usage ? { exitCode: EXIT_CODE.USAGE } : {}),
      });
    case "InstanceNotFoundError":
      return cli(error.message, { code: ERROR_CODE.INSTANCE_NOT_FOUND, docsUrl: error.docsUrl });
    case "KeyPairMismatchError":
      return cli(error.message, { code: ERROR_CODE.KEY_PAIR_MISMATCH });
    case "ClaimRequiredError":
      return cli(error.message, { code: ERROR_CODE.AUTH_REQUIRED });
    case "DeployRequestError":
      return cli(error.message, { code: error.code, docsUrl: error.docsUrl });
    case "DeployPausedError":
      return cli(error.message, { code: error.code, exitCode: error.exitCode });
    case "UsageError":
      return cli(error.message, {
        code: error.code ?? ERROR_CODE.USAGE_ERROR,
        exitCode: EXIT_CODE.USAGE,
        docsUrl: error.docsUrl,
        examples: error.examples,
      });
    case "McpError":
      return cli(error.message, { code: error.code, docsUrl: error.docsUrl });
    case "AgentsMcpError":
      return cli(error.message, { code: error.code ?? ERROR_CODE.AGENTS_MCP_FAILED });
    case "BillingError":
      return cli(error.message, { code: error.code, docsUrl: error.docsUrl });
    case "ImpersonationError":
      return cli(error.message, { code: error.code, examples: error.examples });
    case "UpdateCheckError":
      return fromUpdateCheck(error.reason);
    case "UpdateInstallError":
      return fromUpdateInstall(error.reason);
    case "InputFileError":
      // The system error's message, as a `Bun.file` read reports it.
      return cli(`Could not read ${error.path}: ${failureMessage(error.cause)}`, {
        code: ERROR_CODE.FILE_NOT_FOUND,
      });
    case "MissingInputFileError":
      return cli(`File not found: ${error.file}`, { code: ERROR_CODE.FILE_NOT_FOUND });
    case "InvalidInputFileError":
      return cli(error.message, { code: ERROR_CODE.INVALID_JSON });
    case "RateLimitExceededError":
      return cli(`Rate limit exceeded after ${error.attempts} retries`, {
        code: ERROR_CODE.RATE_LIMITED,
      });
    case "WebhookSignatureError":
      return cli(error.message, { code: ERROR_CODE.INVALID_WEBHOOK_SIGNATURE });
    case "RelayUnreachableError":
      return cli("Cannot reach the Svix relay — check your network and try again.", {
        code: ERROR_CODE.RELAY_UNREACHABLE,
      });
    case "ApiCatalogError":
      return cli(
        `Unable to fetch API catalog. Check your network connection.\n` +
          `  URL: ${error.url}\n` +
          `  ${error.detail}`,
        { code: ERROR_CODE.CATALOG_ERROR },
      );
    case "UserAbortError":
      return ABORTED;
    case "NoInteractiveTerminalError":
      return cli(error.message, { code: ERROR_CODE.NO_INTERACTIVE_TERMINAL });
    case "EditorError":
      return cli(
        `Could not run the editor \`${error.command}\`: ${failureMessage(error.cause)}\n` +
          "Set VISUAL or EDITOR to an installed editor command.",
        { code: ERROR_CODE.EDITOR_FAILED },
      );
    case "InvalidEnvironmentError":
      return cli(error.message, { code: ERROR_CODE.INVALID_ENVIRONMENT });
    case "InitError":
      return cli(error.message, { code: error.code });
    case "InitStepError":
      // Exactly what the step threw.
      return error.cause instanceof Error
        ? failureOfThrown(error.cause)
        : unexpected(String(error.cause));
    case "DoctorFailedError":
      return cli(error.message, {
        code: error.crashed ? ERROR_CODE.DOCTOR_CHECK_CRASHED : ERROR_CODE.DOCTOR_FAILED,
      });
    case "IOSSetupError":
      return cli(error.message, { code: error.code });
    case "XcodeCommandError":
      return cli(error.message, { code: ERROR_CODE.IOS_SETUP_BLOCKED });
    case "IOSSelectionRequiredError":
    case "IOSIdentityRequiredError":
    case "IOSPublishableKeyMismatchError":
      return cli(error.message, { code: ERROR_CODE.USAGE_ERROR, exitCode: EXIT_CODE.USAGE });
    case "AndroidSetupError":
      return cli(error.message, { code: error.code });
    case "AndroidUnsupportedLayoutError":
      return cli(error.message, { code: ERROR_CODE.ANDROID_SETUP_BLOCKED });
    case "AndroidSelectionRequiredError":
    case "AndroidIdentityRequiredError":
    case "AndroidGoogleCredentialsRequiredError":
      return cli(error.message, { code: ERROR_CODE.USAGE_ERROR, exitCode: EXIT_CODE.USAGE });
    case "NativeStarterInputError":
      return error.code === ERROR_CODE.USAGE_ERROR
        ? cli(error.message, { code: error.code, exitCode: EXIT_CODE.USAGE })
        : cli(error.message, { code: error.code });
    case "LogsError":
      return cli(error.message, { code: error.code, examples: error.examples });
    case "MigrateError":
      return cli(error.message, {
        code: error.code ?? ERROR_CODE.MIGRATE_FAILED,
        docsUrl: error.docsUrl,
        examples: error.examples,
      });
    case "PlanInsufficientError":
      return cli(error.message, {
        code: ERROR_CODE.PLAN_INSUFFICIENT,
        docsUrl: error.docsUrl,
        examples: error.examples,
      });
  }
}

/**
 * What `clerk update` reports when the registry check failed.
 */
function fromUpdateCheck(reason: UpdateCheckError["reason"]): Failure {
  switch (reason._tag) {
    case "Unreachable":
      return cli("Could not reach npm registry. Check your network connection.", {
        code: ERROR_CODE.REGISTRY_UNREACHABLE,
      });
    case "Status":
      return cli(`Registry returned HTTP ${reason.status}.`, { code: ERROR_CODE.UPDATE_FAILED });
    case "Malformed":
      return cli("Unexpected response shape from the npm registry.", {
        code: ERROR_CODE.UPDATE_FAILED,
      });
  }
}

/**
 * What `clerk update` reports when a global install failed.
 */
function fromUpdateInstall(reason: UpdateInstallError["reason"]): Failure {
  switch (reason._tag) {
    case "PermissionDenied":
      return cli(`Permission denied. Try: sudo ${reason.hint}`, {
        code: ERROR_CODE.UPDATE_PERMISSION_DENIED,
      });
    case "InstallerNotFound":
      return cli(`${reason.installer} not found on PATH.`, {
        code: ERROR_CODE.INSTALLER_NOT_FOUND,
      });
    case "Failed":
      return cli(`Update failed: ${reason.stderr || "unknown error"}`, {
        code: ERROR_CODE.UPDATE_FAILED,
      });
    case "StaleTap":
      return cli(
        `Homebrew tap is stale: installed ${reason.installed}, expected ${reason.expected}. ` +
          `Update via another installer (e.g. \`npm install -g ${reason.packageSpec}\`) ` +
          `or wait for the tap to catch up.`,
        { code: ERROR_CODE.UPDATE_FAILED },
      );
  }
}

const TOKEN_EXCHANGE_CONTEXT: Record<TokenExchangeError["operation"], string> = {
  refresh: "Token refresh failed",
  exchange: "Token exchange failed",
};

/**
 * What a refused OAuth token or user info request reports.
 */
function fromTokenExchange({ operation, reason, context }: TokenExchangeError): Failure {
  switch (reason._tag) {
    case "Refused":
      return apiFailure(reason.status, reason.body, {
        context: context ?? TOKEN_EXCHANGE_CONTEXT[operation],
      });
    case "MissingRefreshToken":
      return cli(
        "Authentication response did not include a refresh token. Run `clerk auth login` to re-authenticate",
        { code: ERROR_CODE.AUTH_REQUIRED },
      );
    case "Failed":
      return toFailure(reason.cause);
  }
}

/**
 * What a failed user info request reports.
 */
function fromUserInfo(reason: UserInfoError["reason"]): Failure {
  switch (reason._tag) {
    case "Refused":
      return apiFailure(reason.status, reason.body, { context: "Failed to fetch user info" });
    case "Failed":
      return toFailure(reason.cause);
  }
}

/**
 * What a failed browser sign-in callback reports.
 */
function fromAuthCallback(reason: AuthCallbackError["reason"]): Failure {
  switch (reason._tag) {
    case "Timeout":
      return cli(
        "Authentication timed out. Run `clerk auth login` to try again — if your browser did not open, open the printed URL in any browser, and if that browser is on another device, paste the URL it lands on back into the terminal.",
        { code: ERROR_CODE.AUTH_TIMEOUT },
      );
    case "Denied":
      return cli(`OAuth error: ${reason.description}`, { code: ERROR_CODE.OAUTH_PROVIDER_ERROR });
    case "StateMismatch":
      return cli("Invalid state parameter. Possible CSRF attack.", {
        code: ERROR_CODE.OAUTH_STATE_MISMATCH,
      });
    case "MissingCode":
      return cli("No authorization code received.", { code: ERROR_CODE.OAUTH_NO_CODE });
    case "ListenFailed":
      return cli(
        `Could not start the local sign-in callback server: ${errorMessage(reason.cause)}`,
        { code: ERROR_CODE.CALLBACK_BIND_FAILED },
      );
  }
}

/**
 * What a failure from the Effect code path reports to the global handler.
 *
 * Tagged errors map case by case. Anything else is a foreign error (e.g. an
 * `HttpClientError` for a failed connection); when it wraps an `Error` cause,
 * the cause is what the user sees, as a failed `fetch` rejection reads.
 */
export function toFailure(error: unknown): Failure {
  if (!(error instanceof Error)) return unexpected(String(error));
  if (isEffectCliError(error)) return fromTagged(error);
  return failureOfThrown(error.cause instanceof Error ? error.cause : error);
}

/**
 * The message the global handler would print for `error`, for code that quotes
 * a failure in its own output.
 */
export const failureMessage = (error: unknown): string => toFailure(error).message;

/**
 * True when `error` means the credentials were missing or refused: an
 * `auth_required` failure, or an API answering 401 or 403.
 */
export function isAuthFailure(error: unknown): boolean {
  const failure = toFailure(error);
  return (
    (failure.kind === "cli" && failure.code === ERROR_CODE.AUTH_REQUIRED) ||
    (failure.kind === "api" && (failure.status === 401 || failure.status === 403))
  );
}
