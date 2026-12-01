/**
 * One failure per way a command program can fail, for pinning what the global
 * handler prints, which exit code it picks, and what telemetry records.
 */

import { Effect } from "effect";
import {
  AgentsMcpError,
  AndroidGoogleCredentialsRequiredError,
  AndroidIdentityRequiredError,
  AndroidSelectionRequiredError,
  AndroidSetupError,
  AndroidUnsupportedLayoutError,
  ApiCatalogError,
  AuthCallbackError,
  AuthRequiredError,
  BapiRequestError,
  BapiResponseError,
  BapiTimeoutError,
  EditorError,
  BillingError,
  ClaimRequiredError,
  ConfigError,
  CredentialStoreError,
  DeployPausedError,
  DeployRequestError,
  DoctorFailedError,
  FapiRequestError,
  FapiResponseError,
  ImpersonationError,
  InitError,
  InitStepError,
  InputFileError,
  InstanceNotFoundError,
  InvalidEnvironmentError,
  InvalidInputFileError,
  InvalidKeyFormatError,
  IOSIdentityRequiredError,
  IOSPublishableKeyMismatchError,
  IOSSelectionRequiredError,
  IOSSetupError,
  KeyPairMismatchError,
  LogsError,
  McpConfigFileError,
  McpError,
  MigrateError,
  MissingInputFileError,
  NativeStarterInputError,
  NoInteractiveTerminalError,
  NoSecretKeyError,
  NotLinkedError,
  PlanInsufficientError,
  PlapiRequestError,
  PlapiResponseError,
  PlapiUnexpectedResponseError,
  ProjectFileError,
  RateLimitExceededError,
  RelayUnreachableError,
  TokenExchangeError,
  UpdateCheckError,
  UpdateInstallError,
  UsageError,
  UserAbortError,
  UserInfoError,
  WebhookSignatureError,
  XcodeCommandError,
} from "../../lib/errors.ts";
import { CliError, ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";

const CODED_BODY = JSON.stringify({
  errors: [
    {
      code: "form_param_missing",
      message: "Missing param",
      long_message: "The email parameter is required.",
      meta: { param_name: "email" },
    },
  ],
  clerk_trace_id: "trace_123",
});

const DOCS = "https://clerk.com/docs/guides/link";
const EXAMPLES = [{ command: "clerk link", description: "Link this directory" }];
const systemError = () => new Error("EACCES: permission denied, open '/x/file'");

/**
 * `[name, program]` pairs; each program fails (or dies) the way its name says.
 */
export const FAILURE_FIXTURES: [string, () => Effect.Effect<never, never>][] = (
  [
    [
      "PlapiRequestError with a Clerk error body and context",
      new PlapiRequestError({
        status: 422,
        body: CODED_BODY,
        url: "https://api.clerk.com/v1/platform/applications",
        context: "Failed to fetch applications",
      }),
    ],
    [
      "PlapiRequestError with a non-JSON body",
      new PlapiRequestError({
        status: 502,
        body: "upstream exploded",
        url: "https://api.clerk.com/x",
      }),
    ],
    [
      "PlapiRequestError with an empty body",
      new PlapiRequestError({ status: 401, body: "", url: "https://api.clerk.com/x" }),
    ],
    [
      "PlapiResponseError",
      new PlapiResponseError({
        url: "https://api.clerk.com/x",
        detail: "missing id",
        context: "Ctx",
      }),
    ],
    ["PlapiUnexpectedResponseError", new PlapiUnexpectedResponseError({ resource: "domain" })],
    [
      "AuthRequiredError with the reason text, docs, and examples",
      new AuthRequiredError({
        reason: "not_logged_in",
        message: undefined,
        docsUrl: DOCS,
        examples: EXAMPLES,
      }),
    ],
    [
      "AuthRequiredError with its own message",
      new AuthRequiredError({ reason: "session_expired", message: "Log in again." }),
    ],
    ["InvalidKeyFormatError", new InvalidKeyFormatError({ message: "Expected an ak_ key" })],
    ["CredentialStoreError", new CredentialStoreError({ path: "/x", cause: systemError() })],
    [
      "CredentialStoreError with a non-Error cause",
      new CredentialStoreError({ path: "/x", cause: "boom" }),
    ],
    ["ConfigError", new ConfigError({ path: "/x/config.json", cause: systemError() })],
    [
      "TokenExchangeError refused",
      new TokenExchangeError({
        operation: "refresh",
        reason: { _tag: "Refused", status: 400, body: CODED_BODY },
      }),
    ],
    [
      "TokenExchangeError refused with 401",
      new TokenExchangeError({
        operation: "exchange",
        reason: { _tag: "Refused", status: 401, body: "" },
      }),
    ],
    [
      "TokenExchangeError without a refresh token",
      new TokenExchangeError({ operation: "exchange", reason: { _tag: "MissingRefreshToken" } }),
    ],
    [
      "TokenExchangeError failed",
      new TokenExchangeError({
        operation: "refresh",
        reason: { _tag: "Failed", cause: new TypeError("fetch failed") },
      }),
    ],
    [
      "UserInfoError refused",
      new UserInfoError({ reason: { _tag: "Refused", status: 403, body: CODED_BODY } }),
    ],
    [
      "UserInfoError failed",
      new UserInfoError({ reason: { _tag: "Failed", cause: new TypeError("fetch failed") } }),
    ],
    ["AuthCallbackError timeout", new AuthCallbackError({ reason: { _tag: "Timeout" } })],
    [
      "AuthCallbackError denied",
      new AuthCallbackError({ reason: { _tag: "Denied", description: "access_denied" } }),
    ],
    [
      "AuthCallbackError state mismatch",
      new AuthCallbackError({ reason: { _tag: "StateMismatch" } }),
    ],
    ["AuthCallbackError missing code", new AuthCallbackError({ reason: { _tag: "MissingCode" } })],
    [
      "AuthCallbackError listen failed",
      new AuthCallbackError({ reason: { _tag: "ListenFailed", cause: systemError() } }),
    ],
    [
      "BapiRequestError with a Clerk error body and context",
      new BapiRequestError({
        status: 422,
        body: CODED_BODY,
        url: "https://api.clerk.com/v1/users",
        context: "Failed to list users",
        headers: { "retry-after": "3" },
      }),
    ],
    [
      "BapiRequestError with a 403",
      new BapiRequestError({ status: 403, body: "", url: "https://api.clerk.com/v1/users" }),
    ],
    ["BapiResponseError", new BapiResponseError({ message: "BAPI answered without an id" })],
    ["BapiTimeoutError", new BapiTimeoutError({ url: "https://api.clerk.com/v1/x", seconds: 30 })],
    [
      "FapiRequestError",
      new FapiRequestError({
        status: 400,
        body: CODED_BODY,
        url: "https://x.clerk.accounts.dev/v1/client",
        headers: {},
        context: "Failed to load settings",
      }),
    ],
    ["FapiResponseError", new FapiResponseError({ message: "FAPI answered nonsense" })],
    ["NotLinkedError", new NotLinkedError({ message: "No Clerk project linked." })],
    [
      "NoSecretKeyError as a usage error",
      new NoSecretKeyError({ message: "No secret key.", docsUrl: DOCS, usage: true }),
    ],
    ["NoSecretKeyError", new NoSecretKeyError({ message: "No secret key.", usage: false })],
    [
      "InstanceNotFoundError",
      new InstanceNotFoundError({ message: "No such instance.", docsUrl: "https://example.com/d" }),
    ],
    ["KeyPairMismatchError", new KeyPairMismatchError({ message: "Keys disagree." })],
    ["ClaimRequiredError", new ClaimRequiredError({ message: "Claim the app first." })],
    [
      "DeployRequestError",
      new DeployRequestError({
        message: "Upgrade.",
        code: ERROR_CODE.PLAN_INSUFFICIENT,
        docsUrl: DOCS,
      }),
    ],
    [
      "DeployPausedError cancelled",
      new DeployPausedError({
        message: "Run it again.",
        code: ERROR_CODE.DEPLOY_CANCELLED,
        exitCode: EXIT_CODE.SIGINT,
      }),
    ],
    [
      "DeployPausedError paused",
      new DeployPausedError({
        message: "Paused.",
        code: ERROR_CODE.DEPLOY_PAUSED,
        exitCode: EXIT_CODE.GENERAL,
      }),
    ],
    ["UsageError", new UsageError({ message: "--instance is not supported" })],
    [
      "UsageError with code, docs, and examples",
      new UsageError({
        message: "File missing.",
        code: ERROR_CODE.FILE_NOT_FOUND,
        docsUrl: DOCS,
        examples: EXAMPLES,
      }),
    ],
    ["ProjectFileError", new ProjectFileError({ path: "/p/.env", cause: systemError() })],
    ["McpConfigFileError", new McpConfigFileError({ path: "/h/mcp.json", cause: systemError() })],
    ["InputFileError", new InputFileError({ path: "/w/body.json", cause: systemError() })],
    ["MissingInputFileError", new MissingInputFileError({ file: "users.json" })],
    ["InvalidInputFileError", new InvalidInputFileError({ message: "users.json is not JSON" })],
    [
      "BillingError",
      new BillingError({
        message: "Add-on required.",
        reason: "plan_not_enabled",
        code: ERROR_CODE.IMPERSONATION_NOT_ENABLED,
        docsUrl: "https://dashboard.clerk.com/billing",
      }),
    ],
    [
      "ImpersonationError",
      new ImpersonationError({
        message: "Already accepted.",
        code: ERROR_CODE.ACTOR_TOKEN_ALREADY_ACCEPTED,
        examples: EXAMPLES,
      }),
    ],
    [
      "McpError",
      new McpError({
        message: "No client.",
        code: ERROR_CODE.MCP_NO_CLIENT_DETECTED,
        docsUrl: DOCS,
      }),
    ],
    [
      "AgentsMcpError",
      new AgentsMcpError({
        message: "The MCP server checks failed.",
        code: ERROR_CODE.MCP_CHECK_FAILED,
      }),
    ],
    ["AgentsMcpError without a code", new AgentsMcpError({ message: "Registration failed." })],
    ["UpdateCheckError unreachable", new UpdateCheckError({ reason: { _tag: "Unreachable" } })],
    ["UpdateCheckError status", new UpdateCheckError({ reason: { _tag: "Status", status: 503 } })],
    ["UpdateCheckError malformed", new UpdateCheckError({ reason: { _tag: "Malformed" } })],
    [
      "UpdateInstallError permission denied",
      new UpdateInstallError({ reason: { _tag: "PermissionDenied", hint: "npm i -g clerk" } }),
    ],
    [
      "UpdateInstallError installer not found",
      new UpdateInstallError({ reason: { _tag: "InstallerNotFound", installer: "brew" } }),
    ],
    [
      "UpdateInstallError failed",
      new UpdateInstallError({ reason: { _tag: "Failed", stderr: "" } }),
    ],
    [
      "UpdateInstallError stale tap",
      new UpdateInstallError({
        reason: {
          _tag: "StaleTap",
          installed: "1.0.0",
          expected: "1.1.0",
          packageSpec: "clerk@1.1.0",
        },
      }),
    ],
    ["RateLimitExceededError", new RateLimitExceededError({ attempts: 5 })],
    ["WebhookSignatureError", new WebhookSignatureError({ message: "Bad signature." })],
    ["RelayUnreachableError", new RelayUnreachableError()],
    ["ApiCatalogError", new ApiCatalogError({ url: "https://x/openapi", detail: "HTTP 500" })],
    ["UserAbortError", new UserAbortError()],
    ["NoInteractiveTerminalError", new NoInteractiveTerminalError({ message: "Needs a TTY." })],
    ["InvalidEnvironmentError", new InvalidEnvironmentError({ message: "No such env." })],
    ["EditorError", new EditorError({ command: "vim", cause: new Error("not found") })],
    [
      "DoctorFailedError",
      new DoctorFailedError({ message: "Doctor found issues", crashed: false }),
    ],
    [
      "DoctorFailedError crashed",
      new DoctorFailedError({ message: "Doctor found issues", crashed: true }),
    ],
    [
      "InitError",
      new InitError({ message: "No framework.", code: ERROR_CODE.FRAMEWORK_UNDETECTED }),
    ],
    [
      "InitStepError wrapping a CliError",
      new InitStepError({
        cause: new CliError("Step said no.", { code: ERROR_CODE.IOS_SETUP_BLOCKED }),
      }),
    ],
    [
      "InitStepError wrapping an Error",
      new InitStepError({ cause: new Error("generator crashed") }),
    ],
    ["InitStepError wrapping a string", new InitStepError({ cause: "exit 1" })],
    [
      "IOSSetupError",
      new IOSSetupError({ message: "Review a fresh plan.", code: ERROR_CODE.IOS_SETUP_STALE }),
    ],
    [
      "AndroidSetupError",
      new AndroidSetupError({
        message: "Review a fresh plan.",
        code: ERROR_CODE.ANDROID_SETUP_STALE,
      }),
    ],
    [
      "AndroidUnsupportedLayoutError",
      new AndroidUnsupportedLayoutError({
        message: "Gradle Groovy DSL needs manual setup. No Android project files were changed.",
        reason: "Gradle Groovy DSL needs manual setup.",
      }),
    ],
    [
      "AndroidSelectionRequiredError",
      new AndroidSelectionRequiredError({
        message: "Choose an Android application module with --android-module: app, wear.",
        choices: [
          { module: "app", buildPath: "app/build.gradle.kts" },
          { module: "wear", buildPath: "wear/build.gradle.kts" },
        ],
      }),
    ],
    [
      "AndroidIdentityRequiredError",
      new AndroidIdentityRequiredError({
        message:
          "No signing certificate fingerprint is known for com.example.app, and Clerk serves assetlinks.json for passkeys from the registered fingerprints.",
        identity: { applicationId: "com.example.app", fingerprints: [] },
      }),
    ],
    [
      "AndroidGoogleCredentialsRequiredError",
      new AndroidGoogleCredentialsRequiredError({
        message:
          "Native Sign in with Google needs the Google Web client ID and secret: pass --google-client-id and --google-client-secret-file (a path, or - for standard input), or rerun clerk init at a terminal to be asked for them.",
        plan: {},
        identity: {},
        steps: ["Create a Web client in Google Cloud Console."],
        frontendHost: "example.clerk.accounts.dev",
      }),
    ],
    [
      "NativeStarterInputError (usage)",
      new NativeStarterInputError({
        message: "--name is required for a new app with --json.",
        field: "name",
        suggestion: "my-app",
        code: ERROR_CODE.USAGE_ERROR,
      }),
    ],
    [
      "NativeStarterInputError (folder exists)",
      new NativeStarterInputError({
        message: "A folder named my-app already exists.",
        field: "name",
        code: ERROR_CODE.PROJECT_DIR_EXISTS,
      }),
    ],
    [
      "LogsError",
      new LogsError({
        message: "No log group.",
        code: ERROR_CODE.LOG_GROUP_NOT_FOUND,
        examples: [{ command: "clerk logs list", description: "List log groups" }],
      }),
    ],
    [
      "MigrateError",
      new MigrateError({
        message: "Auth0 rejected the export job.",
        docsUrl: "https://clerk.com/docs/guides/development/migrating/auth0",
      }),
    ],
    [
      "PlanInsufficientError",
      new PlanInsufficientError({
        message: "passkeys needs a plan that includes app:passkey.",
        docsUrl: "https://clerk.com/pricing",
        examples: [
          {
            command: "clerk security fix user-lockout",
            description: "Apply the rest without the plan-gated checks",
          },
        ],
      }),
    ],
    [
      "XcodeCommandError",
      XcodeCommandError.fromOutput("Xcode failed.", "error: https://u:t@host/x"),
    ],
    [
      "IOSSelectionRequiredError",
      new IOSSelectionRequiredError({ message: "Pick a target.", choices: [] }),
    ],
    [
      "IOSIdentityRequiredError",
      new IOSIdentityRequiredError({ message: "Pick a bundle id.", identity: null }),
    ],
    [
      "IOSPublishableKeyMismatchError",
      new IOSPublishableKeyMismatchError({
        message: "The app's publishable key belongs to another application.",
        keys: [],
        unverified: [],
      }),
    ],
    [
      "a foreign Error wrapping an Error cause",
      new Error("wrapper", { cause: new TypeError("socket hang up") }),
    ],
    ["a foreign Error", new Error("socket hang up")],
  ] as [string, unknown][]
).map(([name, error]): [string, () => Effect.Effect<never, never>] => [
  name,
  () => Effect.fail(error) as Effect.Effect<never, never>,
]);

FAILURE_FIXTURES.push(
  [
    "a defect thrown as a CliError",
    () =>
      Effect.die(
        new CliError("Selected application not found", { code: ERROR_CODE.APP_NOT_FOUND }),
      ),
  ],
  ["a defect thrown as an Error", () => Effect.die(new Error("kaboom"))],
);
