import type { Example } from "./help.ts";
import { isAgent } from "./mode.ts";

/** Standard process exit codes used by the CLI. */
export const EXIT_CODE = {
  /** Clean exit, no error. */
  SUCCESS: 0,
  /** General runtime error. */
  GENERAL: 1,
  /** Invalid arguments or options. */
  USAGE: 2,
  /** Interrupted by Ctrl+C (128 + SIGINT signal 2). */
  SIGINT: 130,
  /** The terminal closed (128 + SIGHUP signal 1). */
  SIGHUP: 129,
  /** Asked to stop (128 + SIGTERM signal 15). */
  SIGTERM: 143,
} as const;

type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

/**
 * Machine-readable error codes for programmatic consumption.
 *
 * Agents and CI scripts can branch on these codes instead of regex-matching
 * error messages. Every {@link CliError} should include a code from this list.
 */
export const ERROR_CODE = {
  /** Not authenticated — run `clerk auth login` or set an API key. */
  AUTH_REQUIRED: "auth_required",
  /** No project linked to this directory. */
  NOT_LINKED: "not_linked",
  /** API key has wrong prefix (e.g. sk_ where ak_ expected). */
  INVALID_KEY_FORMAT: "invalid_key_format",
  /** Invalid command arguments or options. */
  USAGE_ERROR: "usage_error",
  /** Referenced instance not found. */
  INSTANCE_NOT_FOUND: "instance_not_found",
  /** Referenced application not found or has no matching resources. */
  APP_NOT_FOUND: "app_not_found",
  /** Secret key unavailable for the target instance. */
  NO_SECRET_KEY: "no_secret_key",
  /** File not found on disk. */
  FILE_NOT_FOUND: "file_not_found",
  /** A webhook signature failed local HMAC verification. */
  INVALID_WEBHOOK_SIGNATURE: "invalid_webhook_signature",
  /** Input is not valid JSON or not an object. */
  INVALID_JSON: "invalid_json",
  /** A `clerk api -d` body arrived visibly mangled by shell quoting — stripped or wrapped. */
  INVALID_JSON_SHELL_QUOTING: "invalid_json_shell_quoting",
  /** Failed to fetch or parse the OpenAPI catalog. */
  CATALOG_ERROR: "catalog_error",
  /** Doctor checks found issues. */
  DOCTOR_FAILED: "doctor_failed",
  /**
   * A doctor check threw instead of returning a result, so nothing was learned
   * about what it was meant to verify. Distinct from {@link DOCTOR_FAILED},
   * which means every check ran and one of them found a real problem with the
   * user's integration — a bug in the CLI and a broken project are different
   * things to chase.
   */
  DOCTOR_CHECK_CRASHED: "doctor_check_crashed",
  /** Frontend API request failed. */
  FAPI_ERROR: "fapi_error",
  /** Subscription plan does not cover the dev instance's enabled features. */
  PLAN_INSUFFICIENT: "plan_insufficient",
  /** Application already has a production instance; flow should re-derive state. */
  PRODUCTION_INSTANCE_EXISTS: "production_instance_exists",
  /** `home_url` is a provider domain (e.g. *.vercel.app) and not allowed. */
  PROVIDER_DOMAIN_NOT_ALLOWED: "provider_domain_not_allowed",
  /** `home_url` is already claimed by another instance. */
  HOME_URL_TAKEN: "home_url_taken",
  /** PLAPI rejected a request parameter as malformed. */
  FORM_PARAM_INVALID: "form_param_invalid",
  /** Impersonation isn't enabled on the app's subscription plan. */
  IMPERSONATION_NOT_ENABLED: "impersonation_not_enabled",
  /** Actor token creation rejected because the impersonation quota is exhausted. */
  IMPERSONATION_LIMIT_EXCEEDED: "impersonation_limit_exceeded",
  /** Actor token already accepted — revoking now requires `--user` to end the session. */
  ACTOR_TOKEN_ALREADY_ACCEPTED: "actor_token_already_accepted",
  /** No active impersonation session matched the operator's actor stamp. */
  IMPERSONATION_SESSION_NOT_FOUND: "impersonation_session_not_found",
  /** No MCP client detected on the system. */
  MCP_NO_CLIENT_DETECTED: "mcp_no_client_detected",
  /** Requested MCP client is not in the supported registry. */
  MCP_CLIENT_NOT_SUPPORTED: "mcp_client_not_supported",
  /** Existing MCP client config is malformed or has a conflicting entry. */
  MCP_CLIENT_CONFIG_INVALID: "mcp_client_config_invalid",
  /** The resolved MCP URL (`CLERK_MCP_URL` / env profile / hosted default) is malformed or uses a non-http(s) scheme. */
  MCP_URL_REQUIRED: "mcp_url_required",
  /** The target client's own CLI (e.g. `claude`, `code`) is not on PATH, so registration can't be delegated to it. */
  MCP_CLIENT_CLI_NOT_FOUND: "mcp_client_cli_not_found",
  /** The target client's own CLI exited non-zero or timed out while registering/removing the entry. */
  MCP_CLIENT_CLI_FAILED: "mcp_client_cli_failed",
  /** An editor launched the `clerk mcp run` bridge, removed in clerk 4.0; `clerk mcp install` replaces the entry. */
  MCP_BRIDGE_REMOVED: "mcp_bridge_removed",
  /** No supported framework could be detected in the target directory. */
  FRAMEWORK_UNDETECTED: "framework_undetected",
  /** The detected framework has no `clerk init` bootstrap generator. */
  BOOTSTRAP_UNSUPPORTED: "bootstrap_unsupported",
  /** A third-party generator (create-next-app et al) failed or produced nothing. */
  GENERATOR_FAILED: "generator_failed",
  /** The target project directory is already taken. */
  PROJECT_DIR_EXISTS: "project_dir_exists",
  /** `clerk init --accountless`: Clerk created an accountless application but sent back no publishable or secret key. */
  KEYLESS_APP_INCOMPLETE: "keyless_app_incomplete",
  /** Self-update failed for a reason the installer didn't attribute. */
  UPDATE_FAILED: "update_failed",
  /** Self-update needs elevated permissions. */
  UPDATE_PERMISSION_DENIED: "update_permission_denied",
  /** The installer that owns this binary isn't on PATH. */
  INSTALLER_NOT_FOUND: "installer_not_found",
  /** The npm registry was unreachable. */
  REGISTRY_UNREACHABLE: "registry_unreachable",
  /** The command is experimental and its `CLERK_EXPERIMENTAL` name isn't set. */
  EXPERIMENT_DISABLED: "experiment_disabled",
  /** Production instance was created but came back without a domain. */
  DEPLOY_DOMAIN_MISSING: "deploy_domain_missing",
  /**
   * `clerk deploy --domain` found a production instance whose domain Clerk
   * hasn't returned yet, so the requested domain couldn't be checked against it.
   * Unlike `production_instance_exists`, the domain may be the right one: the
   * next step is to wait for it, not to ask the user.
   */
  DEPLOY_DOMAIN_UNCHECKED: "deploy_domain_unchecked",
  /**
   * `clerk deploy` stopped with the deploy unfinished and something left for
   * the user to do: they skipped an OAuth provider. (Skipping the DNS check is
   * not a pause — the run carries on and ends as a success.) The three codes
   * below are one situation each, rather than one code plus a modifier, so
   * telling them apart never means joining `error_code` against `exit_code`.
   */
  DEPLOY_PAUSED: "deploy_paused",
  /** The user interrupted a `clerk deploy` prompt after the production instance existed. */
  DEPLOY_CANCELLED: "deploy_cancelled",
  /** Every DNS component verified; Clerk had not finished provisioning yet. Nobody is waiting on the user. */
  DEPLOY_FINALIZING: "deploy_finalizing",
  /**
   * The production instance exists, but `clerk deploy` could not resolve it, or
   * Clerk could not return its domain's status yet (a 404 on the domain).
   */
  DEPLOY_INSTANCE_UNRESOLVED: "deploy_instance_unresolved",
  /**
   * Local publishable key and secret key address different applications (`clerk env pull`), or the
   * folder's publishable key belongs to an app other than the one `clerk link` just claimed.
   */
  KEY_PAIR_MISMATCH: "key_pair_mismatch",
  /** The URL is already an OAuth resource on the instance that isn't marked as an MCP server. */
  OAUTH_RESOURCE_CONFLICT: "oauth_resource_conflict",
  /** The application still uses the legacy OAuth provider, which can't host MCP servers. */
  LEGACY_OAUTH_PROVIDER: "legacy_oauth_provider",
  /** `clerk agents mcp check` was given a URL that isn't an MCP server on the instance. */
  MCP_SERVER_NOT_REGISTERED: "mcp_server_not_registered",
  /** `clerk agents mcp check` found a configuration check that failed. */
  MCP_CHECK_FAILED: "mcp_check_failed",
  /** `clerk logs get` found no log group with that ID in the targeted instance. */
  LOG_GROUP_NOT_FOUND: "log_group_not_found",
  /** The Backend API has no `GET /v1/logs/types` yet, so `clerk logs schema` can't list event types. */
  LOG_TYPES_UNAVAILABLE: "log_types_unavailable",
  /** BAPI returned a response the CLI could not use. */
  BAPI_UNEXPECTED_RESPONSE: "bapi_unexpected_response",
  /** The command needs a TTY that isn't available. */
  NO_INTERACTIVE_TERMINAL: "no_interactive_terminal",
  /** `$VISUAL`, `$EDITOR`, or the default editor could not be run. */
  EDITOR_FAILED: "editor_failed",
  /** An `agents mcp` step failed with no more specific code. */
  AGENTS_MCP_FAILED: "agents_mcp_failed",
  /** A `migrate` step failed with no more specific code. */
  MIGRATE_FAILED: "migrate_failed",
  /** A Backend API request got no answer in time. */
  BAPI_TIMEOUT: "bapi_timeout",
  /** Clerk or a migration source kept rate limiting after every retry. */
  RATE_LIMITED: "rate_limited",
  /** The webhook relay could not be reached. */
  RELAY_UNREACHABLE: "relay_unreachable",
  /** Named environment isn't configured. */
  INVALID_ENVIRONMENT: "invalid_environment",

  /** The browser sign-in wait expired before a callback arrived. */
  AUTH_TIMEOUT: "auth_timeout",
  /** The authorization server redirected back with an `error` parameter. */
  OAUTH_PROVIDER_ERROR: "oauth_provider_error",
  /** Callback `state` did not match what this process generated. */
  OAUTH_STATE_MISMATCH: "oauth_state_mismatch",
  /** Callback arrived without an authorization code. */
  OAUTH_NO_CODE: "oauth_no_code",
  /** The loopback callback server could not bind a local port. */
  CALLBACK_BIND_FAILED: "callback_bind_failed",

  /** The inspected iOS project has a known condition that prevents safe automatic setup. */
  IOS_SETUP_BLOCKED: "ios_setup_blocked",
  /** The iOS project or Clerk application changed after the approved setup was planned. */
  IOS_SETUP_STALE: "ios_setup_stale",
  /** An internally inconsistent or incomplete iOS setup plan reached the apply boundary. */
  IOS_SETUP_PLAN_INVALID: "ios_setup_plan_invalid",
  /** An approved Clerk native configuration change could not be applied or confirmed. */
  IOS_REMOTE_APPLY_FAILED: "ios_remote_apply_failed",
  /** Clerk native configuration was readable after apply but did not match the approved state. */
  IOS_REMOTE_VERIFY_FAILED: "ios_remote_verify_failed",
  /** The inspected Android project has a known condition that prevents safe automatic setup. */
  ANDROID_SETUP_BLOCKED: "android_setup_blocked",
  /** The Android project or Clerk application changed after the approved setup was planned. */
  ANDROID_SETUP_STALE: "android_setup_stale",
  /** Clerk's Android registration was readable after apply but did not match the approved state. */
  ANDROID_REMOTE_VERIFY_FAILED: "android_remote_verify_failed",
  /** Platform API returned a successful response with missing or contradictory data. */
  PLAPI_UNEXPECTED_RESPONSE: "plapi_unexpected_response",
} as const;

export type ErrorCode = (typeof ERROR_CODE)[keyof typeof ERROR_CODE];
export const AUTH_ERROR_REASON = {
  NOT_LOGGED_IN: "not_logged_in",
  SESSION_EXPIRED: "session_expired",
} as const;

export type AuthErrorReason = (typeof AUTH_ERROR_REASON)[keyof typeof AUTH_ERROR_REASON];

/**
 * Why a billing/usage guardrail rejected a request.
 *
 * - `plan_not_enabled` — the feature isn't included in the app's subscription
 *   plan (typically surfaced as HTTP 402).
 * - `quota_exceeded` — the usage quota for the current billing period is
 *   exhausted (typically surfaced as HTTP 422).
 */
export const BILLING_ERROR_REASON = {
  PLAN_NOT_ENABLED: "plan_not_enabled",
  QUOTA_EXCEEDED: "quota_exceeded",
} as const;

export type BillingErrorReason = (typeof BILLING_ERROR_REASON)[keyof typeof BILLING_ERROR_REASON];

interface CliErrorOptions {
  /** Machine-readable error code for programmatic consumption. */
  code?: ErrorCode;
  /** Process exit code. Defaults to {@link EXIT_CODE.GENERAL}. */
  exitCode?: ExitCode;
  /** URL to relevant documentation, printed after the error message. */
  docsUrl?: string;
  /**
   * Usage examples to print beneath the error, showing "the right way" to run
   * the command. Rendered only in human mode (suppressed for agent/JSON output).
   */
  examples?: Example[];
}

/**
 * General-purpose CLI error for user-facing messages.
 *
 * Throw this when a command encounters a known failure (e.g. missing
 * configuration, invalid input, resource not found). The global error handler
 * in `cli.ts` prints the message in red and exits with `exitCode`. Any Clerk
 * URLs in `docsUrl` will automatically have ".md" appended in agent mode to
 * link to the raw markdown version.
 *
 * For usage/validation errors, **prefer {@link throwUsageError}** over constructing
 * a `CliError` with `EXIT_CODE.USAGE` directly.
 *
 * @example
 * ```ts
 * throw new CliError("No Clerk project linked.", {
 *   code: ERROR_CODE.NOT_LINKED,
 * });
 * ```
 */
export class CliError extends Error {
  public code?: ErrorCode;
  public exitCode: ExitCode;
  public docsUrl?: string;
  public examples?: Example[];

  constructor(message: string, options?: CliErrorOptions) {
    super(message);
    this.name = "CliError";
    this.code = options?.code;
    this.exitCode = options?.exitCode ?? EXIT_CODE.GENERAL;
    this.examples = options?.examples;

    if (options?.docsUrl) this.docsUrl = docsUrlForMode(options.docsUrl);
  }
}

/**
 * `url`, pointing at the raw markdown page when an agent is reading: a Clerk
 * docs link without a `.md` extension gains one in agent mode.
 */
export function docsUrlForMode(url: string): string {
  return isAgent() && url.startsWith("https://clerk.com/docs/") && !url.endsWith(".md")
    ? `${url}.md`
    : url;
}

/**
 * Signals that the user cancelled an interactive prompt or confirmation.
 *
 * The global error handler treats this as a clean exit (`EXIT_CODE.SUCCESS`)
 * with no error message.
 *
 * **Do not construct directly** — use {@link throwUserAbort} instead.
 */
export class UserAbortError extends Error {
  constructor() {
    super("User aborted");
    this.name = "UserAbortError";
  }
}

interface ClerkErrorEntry {
  code?: string;
  message?: string;
  long_message?: string;
  meta?: Record<string, unknown>;
}

interface ClerkErrorEnvelope {
  errors?: ClerkErrorEntry[];
  clerk_trace_id?: string;
}

interface ParsedApiBody {
  code: string | null;
  message: string;
  longMessage: string | null;
  meta: Record<string, unknown> | null;
  clerkTraceId: string | null;
}

const MAX_BODY_PREVIEW = 200;

function truncateBody(body: string): string {
  return body.length > MAX_BODY_PREVIEW ? body.slice(0, MAX_BODY_PREVIEW) + "..." : body;
}

/**
 * The first entry of a Clerk API error body (`{ errors: [...] }`), with a
 * fallback message when the body is empty or isn't that envelope.
 */
export function parseApiBody(status: number, body: string): ParsedApiBody {
  const fallback = (msg: string): ParsedApiBody => ({
    code: null,
    message: msg,
    longMessage: null,
    meta: null,
    clerkTraceId: null,
  });

  if (body.length === 0) {
    return fallback(`API error (${status})`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return fallback(truncateBody(body));
  }

  if (parsed === null || typeof parsed !== "object") {
    return fallback(truncateBody(body));
  }

  const envelope = parsed as ClerkErrorEnvelope;
  const first = envelope.errors?.[0];
  if (!first) {
    return fallback(truncateBody(body));
  }

  return {
    code: first.code ?? null,
    message: first.message ?? `API error (${status})`,
    longMessage: first.long_message ?? null,
    meta: first.meta ?? null,
    clerkTraceId: envelope.clerk_trace_id ?? null,
  };
}

/**
 * Throw a usage error indicating the user provided invalid arguments or options.
 *
 * Exits with `EXIT_CODE.USAGE` (2). Use this for validation failures in
 * command option parsing, missing required values, or malformed input. Any
 * Clerk URL's will automatically have ".md" appended in agent mode to link to
 * the raw markdown version.
 *
 * @param message - Error message describing the usage problem
 * @param docsUrl - Optional URL to relevant documentation
 * @param code - Optional machine-readable code (defaults to `USAGE_ERROR`)
 * @param examples - Optional usage examples printed beneath the error in human mode
 *
 * @example
 * ```ts
 * if (!secretKey) {
 *   usageError("No secret key found. Set CLERK_SECRET_KEY or use --secret-key.");
 * }
 * ```
 */
export function throwUsageError(
  message: string,
  docsUrl?: string,
  code?: ErrorCode,
  examples?: Example[],
): never {
  throw new CliError(message, {
    code: code ?? ERROR_CODE.USAGE_ERROR,
    exitCode: EXIT_CODE.USAGE,
    docsUrl,
    examples,
  });
}

/**
 * Signal that the user cancelled an interactive prompt.
 *
 * Call this when the user declines a confirmation dialog or exits a picker.
 * The global error handler exits cleanly with no error output.
 *
 * @example
 * ```ts
 * const confirmed = await confirm({ message: "Proceed?" });
 * if (!confirmed) userAbort();
 * ```
 */
export function throwUserAbort(): never {
  throw new UserAbortError();
}

/** Normalize an unknown thrown value to a string message. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
