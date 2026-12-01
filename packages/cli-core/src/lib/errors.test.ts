import { describe, expect, it, test } from "@effect/vitest";
import { Effect, PlatformError } from "effect";
import { BILLING_ERROR_REASON, CliError, ERROR_CODE, EXIT_CODE } from "../startup/errors.ts";
import {
  AuthCallbackError,
  AuthRequiredError,
  BapiRequestError,
  BillingError,
  CredentialStoreError,
  ClaimRequiredError,
  DeployPausedError,
  DeployRequestError,
  DoctorFailedError,
  ImpersonationError,
  InitError,
  InitStepError,
  InputFileError,
  InvalidInputFileError,
  IOSIdentityRequiredError,
  IOSPublishableKeyMismatchError,
  IOSSelectionRequiredError,
  IOSSetupError,
  MissingInputFileError,
  RateLimitExceededError,
  InstanceNotFoundError,
  InvalidEnvironmentError,
  InvalidKeyFormatError,
  KeyPairMismatchError,
  McpConfigFileError,
  McpError,
  NoInteractiveTerminalError,
  NotLinkedError,
  PlapiRequestError,
  PlapiResponseError,
  ProjectFileError,
  RelayUnreachableError,
  TokenExchangeError,
  UsageError,
  UserAbortError,
  UserInfoError,
  WebhookSignatureError,
  XcodeCommandError,
  failureMessage,
  isAuthFailure,
  toFailure,
  withApiContext,
  withBapiContext,
} from "./errors.ts";

describe("toFailure", () => {
  test("PlapiRequestError becomes a PlapiError carrying status, body, url and context", () => {
    const error = toFailure(
      new PlapiRequestError({
        status: 500,
        body: '{"errors":[{"message":"boom","code":"internal"}]}',
        url: "https://api.clerk.com/v1/platform/applications",
        context: "Failed to list applications",
      }),
    );

    expect(error).toMatchObject({ kind: "api" });
    expect(error).toMatchObject({
      status: 500,
      message: "boom",
      code: "internal",
      url: "https://api.clerk.com/v1/platform/applications",
      context: "Failed to list applications",
    });
  });

  test("PlapiRequestError without context leaves the context unset", () => {
    const error = toFailure(new PlapiRequestError({ status: 401, body: "", url: "https://x" }));

    expect(error).toMatchObject({ kind: "api" });
    expect(error).not.toHaveProperty("context");
  });

  test("AuthRequiredError is a failure with the auth_required code", () => {
    const error = toFailure(
      new AuthRequiredError({
        reason: "not_logged_in",
        message: "Not authenticated. Run `clerk auth login` or set CLERK_PLATFORM_API_KEY",
        docsUrl: "https://clerk.com/docs/guides/development/clerk-environment-variables",
      }),
    );

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({
      code: ERROR_CODE.AUTH_REQUIRED,
      message: "Not authenticated. Run `clerk auth login` or set CLERK_PLATFORM_API_KEY",
      docsUrl: expect.stringMatching(
        /^https:\/\/clerk\.com\/docs\/guides\/development\/clerk-environment-variables/,
      ),
    });
  });

  test("AuthRequiredError without a message falls back to the reason text", () => {
    const error = toFailure(
      new AuthRequiredError({ reason: "session_expired", message: undefined }),
    );

    expect(error.message).toBe("Session expired. Run `clerk auth login` to re-authenticate");
  });

  test("InvalidKeyFormatError becomes a CliError with the invalid_key_format code", () => {
    const error = toFailure(new InvalidKeyFormatError({ message: "Expected a Platform key" }));

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({
      code: ERROR_CODE.INVALID_KEY_FORMAT,
      message: "Expected a Platform key",
    });
  });

  test("CredentialStoreError surfaces the system error the file read failed with", () => {
    const system = Object.assign(new Error("EACCES: permission denied, open '/x/credentials'"), {
      code: "EACCES",
    });
    const failure = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "readFileString",
      pathOrDescriptor: "/x/credentials",
      cause: system,
    });

    expect(toFailure(new CredentialStoreError({ path: "/x/credentials", cause: failure }))).toEqual(
      { kind: "unexpected", message: system.message },
    );
  });

  test("CredentialStoreError wrapping a non-Error keeps its message", () => {
    const error = toFailure(new CredentialStoreError({ path: "/x/credentials", cause: "nope" }));

    expect(error.message).toBe("nope");
  });

  // A code-less known failure renders as plain text even in agent mode; a
  // malformed body has always reported the `unexpected_error` JSON envelope.
  test("PlapiResponseError is an unexpected failure naming the context", () => {
    const error = toFailure(
      new PlapiResponseError({
        url: "https://x",
        detail: "Expected Application",
        context: "Failed to list applications",
      }),
    );

    expect(error).toMatchObject({ kind: "unexpected" });
    expect(error.message).toBe(
      "Failed to list applications: unexpected response from the Platform API (Expected Application)",
    );
  });

  test("a refused TokenExchangeError is an API failure with the refresh context", () => {
    const error = toFailure(
      new TokenExchangeError({
        operation: "refresh",
        reason: { _tag: "Refused", status: 503, body: '{"errors":[{"message":"down"}]}' },
      }),
    );

    expect(error).toMatchObject({ kind: "api" });
    expect(error).not.toHaveProperty("url");
    expect(error).toMatchObject({ status: 503, message: "down", context: "Token refresh failed" });
  });

  test("a TokenExchangeError without a refresh token asks to log in again", () => {
    const error = toFailure(
      new TokenExchangeError({ operation: "refresh", reason: { _tag: "MissingRefreshToken" } }),
    );

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({
      code: ERROR_CODE.AUTH_REQUIRED,
      message:
        "Authentication response did not include a refresh token. Run `clerk auth login` to re-authenticate",
    });
  });

  test("a failed TokenExchangeError surfaces the underlying error", () => {
    const cause = new TypeError("fetch failed");
    const transport = new Error("Transport error", { cause });

    expect(
      toFailure(
        new TokenExchangeError({
          operation: "refresh",
          reason: { _tag: "Failed", cause: transport },
        }),
      ),
    ).toEqual({ kind: "unexpected", message: cause.message });
  });

  test("a refused code exchange is an API failure with the exchange context", () => {
    const error = toFailure(
      new TokenExchangeError({
        operation: "exchange",
        reason: { _tag: "Refused", status: 400, body: '{"errors":[{"message":"bad code"}]}' },
      }),
    );

    expect(error).toMatchObject({ kind: "api" });
    expect(error).toMatchObject({
      status: 400,
      message: "bad code",
      context: "Token exchange failed",
    });
  });

  test("a refused UserInfoError is an API failure with the user info context", () => {
    const error = toFailure(
      new UserInfoError({
        reason: { _tag: "Refused", status: 401, body: '{"errors":[{"message":"expired"}]}' },
      }),
    );

    expect(error).toMatchObject({ kind: "api" });
    expect(error).not.toHaveProperty("url");
    expect(error).toMatchObject({
      status: 401,
      message: "expired",
      context: "Failed to fetch user info",
    });
  });

  test("a failed UserInfoError surfaces the underlying error", () => {
    const cause = new TypeError("fetch failed");

    expect(
      toFailure(
        new UserInfoError({
          reason: { _tag: "Failed", cause: new Error("Transport error", { cause }) },
        }),
      ),
    ).toEqual({ kind: "unexpected", message: cause.message });
  });

  test.each([
    [
      "Timeout",
      { _tag: "Timeout" } as const,
      ERROR_CODE.AUTH_TIMEOUT,
      "Authentication timed out. Run `clerk auth login` to try again — if your browser did not open, open the printed URL in any browser, and if that browser is on another device, paste the URL it lands on back into the terminal.",
    ],
    [
      "Denied",
      { _tag: "Denied", description: "access_denied" } as const,
      ERROR_CODE.OAUTH_PROVIDER_ERROR,
      "OAuth error: access_denied",
    ],
    [
      "StateMismatch",
      { _tag: "StateMismatch" } as const,
      ERROR_CODE.OAUTH_STATE_MISMATCH,
      "Invalid state parameter. Possible CSRF attack.",
    ],
    [
      "MissingCode",
      { _tag: "MissingCode" } as const,
      ERROR_CODE.OAUTH_NO_CODE,
      "No authorization code received.",
    ],
    [
      "ListenFailed",
      { _tag: "ListenFailed", cause: new Error("EPERM: operation not permitted") } as const,
      ERROR_CODE.CALLBACK_BIND_FAILED,
      "Could not start the local sign-in callback server: EPERM: operation not permitted",
    ],
  ])("AuthCallbackError %s is a failure with its code", (_, reason, code, message) => {
    const error = toFailure(new AuthCallbackError({ reason }));

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({ code, message });
  });

  test("BapiRequestError is an API failure carrying status, body and context", () => {
    const error = toFailure(
      new BapiRequestError({
        status: 401,
        body: '{"errors":[{"message":"Unauthorized","code":"authentication_invalid"}]}',
        url: "https://api.clerk.com/v1/domains",
        context: "Failed to verify the accountless secret key",
      }),
    );

    expect(error).toMatchObject({ kind: "api" });
    expect(error).toMatchObject({
      status: 401,
      message: "Unauthorized",
      code: "authentication_invalid",
      context: "Failed to verify the accountless secret key",
    });
  });

  test("BapiRequestError never shows its URL, unlike Platform and Frontend API failures", () => {
    const error = toFailure(
      new BapiRequestError({ status: 429, body: "", url: "https://api.clerk.com/v1/users" }),
    );

    expect(error).not.toHaveProperty("url");
  });

  test.each([
    ["NotLinkedError", new NotLinkedError({ message: "No Clerk project linked" }), "not_linked"],
    [
      "InstanceNotFoundError",
      new InstanceNotFoundError({ message: "No production instance" }),
      "instance_not_found",
    ],
    [
      "KeyPairMismatchError",
      new KeyPairMismatchError({ message: "Mismatched pair" }),
      "key_pair_mismatch",
    ],
    [
      "ClaimRequiredError",
      new ClaimRequiredError({ message: "Claim the application first" }),
      "auth_required",
    ],
    [
      "NoInteractiveTerminalError",
      new NoInteractiveTerminalError({ message: "No interactive terminal available" }),
      "no_interactive_terminal",
    ],
    [
      "InvalidEnvironmentError",
      new InvalidEnvironmentError({ message: 'Unknown environment "dev"' }),
      "invalid_environment",
    ],
    [
      "WebhookSignatureError",
      new WebhookSignatureError({ message: "Signature verification failed" }),
      "invalid_webhook_signature",
    ],
    [
      "InitError",
      new InitError({ message: "Could not detect a framework.", code: "framework_undetected" }),
      "framework_undetected",
    ],
    [
      "InvalidInputFileError",
      new InvalidInputFileError({ message: "users.json is not valid JSON" }),
      "invalid_json",
    ],
    [
      "DeployRequestError",
      new DeployRequestError({ message: "Run `clerk link`", code: "not_linked" }),
      "not_linked",
    ],
    [
      "DeployRequestError",
      new DeployRequestError({
        message: "Production instance was created but Clerk did not return a domain.",
        code: "deploy_domain_missing",
      }),
      "deploy_domain_missing",
    ],
  ])("%s is a failure with its code", (_, tagged, code) => {
    const error = toFailure(tagged);

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({ code, message: tagged.message });
  });

  test("DeployRequestError keeps its docs URL", () => {
    expect(
      toFailure(
        new DeployRequestError({
          message: "Upgrade your plan",
          code: "plan_insufficient",
          docsUrl: "https://clerk.com/pricing",
        }),
      ),
    ).toMatchObject({ docsUrl: "https://clerk.com/pricing" });
  });

  test.each([
    [ERROR_CODE.DEPLOY_PAUSED, EXIT_CODE.GENERAL],
    [ERROR_CODE.DEPLOY_CANCELLED, EXIT_CODE.SIGINT],
    [ERROR_CODE.DEPLOY_FINALIZING, EXIT_CODE.GENERAL],
  ] as const)("DeployPausedError with %s exits %d", (code, exitCode) => {
    const error = toFailure(
      new DeployPausedError({ message: "Deploy paused at: DNS verification", code, exitCode }),
    );

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({
      code,
      exitCode,
      message: "Deploy paused at: DNS verification",
    });
  });

  test("InstanceNotFoundError keeps its docs URL", () => {
    expect(
      toFailure(new InstanceNotFoundError({ message: "missing", docsUrl: "https://docs" })),
    ).toMatchObject({ docsUrl: "https://docs" });
  });

  test("UsageError is the usage failure throwUsageError throws", () => {
    const error = toFailure(new UsageError({ message: "--instance is not supported" }));

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({
      code: ERROR_CODE.USAGE_ERROR,
      exitCode: EXIT_CODE.USAGE,
      message: "--instance is not supported",
    });
  });

  test("UsageError keeps the examples shown beneath it", () => {
    const examples = [{ command: "clerk webhooks listen --forward-to <url>", description: "x" }];

    expect(toFailure(new UsageError({ message: "missing", examples }))).toMatchObject({
      code: ERROR_CODE.USAGE_ERROR,
      examples,
    });
  });

  test("RelayUnreachableError is an unexpected failure", () => {
    const error = toFailure(new RelayUnreachableError());

    expect(error).toMatchObject({ kind: "unexpected" });
    expect(error.message).toBe("Cannot reach the Svix relay — check your network and try again.");
  });

  test("UsageError keeps its code, as throwUsageError's code argument does", () => {
    const error = toFailure(
      new UsageError({ message: "Invalid JSON input.", code: ERROR_CODE.INVALID_JSON }),
    );

    expect(error).toMatchObject({
      code: ERROR_CODE.INVALID_JSON,
      exitCode: EXIT_CODE.USAGE,
      message: "Invalid JSON input.",
    });
  });

  test("UsageError keeps its docs URL and examples, as throwUsageError's arguments do", () => {
    const examples = [{ command: "clerk migrate import users.json --yes", description: "Import" }];
    const error = toFailure(
      new UsageError({ message: "Pass --yes.", docsUrl: "https://docs", examples }),
    );

    expect(error).toMatchObject({ docsUrl: "https://docs", examples });
  });

  test("MissingInputFileError is a file_not_found failure naming the file", () => {
    const error = toFailure(new MissingInputFileError({ file: "users.json" }));

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({
      code: ERROR_CODE.FILE_NOT_FOUND,
      exitCode: EXIT_CODE.GENERAL,
      message: "File not found: users.json",
    });
  });

  test("AuthRequiredError keeps its examples", () => {
    const examples = [{ command: "clerk auth login", description: "Sign in" }];
    const error = toFailure(
      new AuthRequiredError({ reason: "not_logged_in", message: "Not logged in.", examples }),
    );

    expect(error).toMatchObject({ code: ERROR_CODE.AUTH_REQUIRED, examples });
  });

  test("McpError is a failure with its code and docs URL", () => {
    const error = toFailure(
      new McpError({
        message: "`claude` CLI not found on PATH",
        code: ERROR_CODE.MCP_CLIENT_CLI_NOT_FOUND,
        docsUrl: "https://docs",
      }),
    );

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({
      code: ERROR_CODE.MCP_CLIENT_CLI_NOT_FOUND,
      docsUrl: "https://docs",
      exitCode: EXIT_CODE.GENERAL,
      message: "`claude` CLI not found on PATH",
    });
  });

  test("BillingError is a failure with its code and docs URL", () => {
    const error = toFailure(
      new BillingError({
        message: "Impersonation is available as an add-on.",
        reason: BILLING_ERROR_REASON.PLAN_NOT_ENABLED,
        code: ERROR_CODE.IMPERSONATION_NOT_ENABLED,
        docsUrl: "https://dashboard.clerk.com/settings/billing",
      }),
    );

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({
      code: ERROR_CODE.IMPERSONATION_NOT_ENABLED,
      docsUrl: "https://dashboard.clerk.com/settings/billing",
      exitCode: EXIT_CODE.GENERAL,
      message: "Impersonation is available as an add-on.",
    });
  });

  test("ImpersonationError is a failure with its code and examples", () => {
    const examples = [{ command: "clerk imp revoke act_1 --user <user_id>", description: "x" }];
    const error = toFailure(
      new ImpersonationError({
        message: "Actor token act_1 was already accepted",
        code: ERROR_CODE.ACTOR_TOKEN_ALREADY_ACCEPTED,
        examples,
      }),
    );

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({
      code: ERROR_CODE.ACTOR_TOKEN_ALREADY_ACCEPTED,
      exitCode: EXIT_CODE.GENERAL,
      message: "Actor token act_1 was already accepted",
      examples,
    });
  });

  test("McpConfigFileError surfaces the system error the write failed with", () => {
    const system = new Error("EACCES: permission denied, rename");
    const failure = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "rename",
      pathOrDescriptor: "/h/.cursor/mcp.json",
      cause: system,
    });

    expect(
      toFailure(new McpConfigFileError({ path: "/h/.cursor/mcp.json", cause: failure })),
    ).toEqual({ kind: "unexpected", message: system.message });
  });

  test("RateLimitExceededError is an unexpected failure", () => {
    const error = toFailure(new RateLimitExceededError({ attempts: 5 }));

    expect(error).toMatchObject({ kind: "unexpected" });
    expect(error.message).toBe("Rate limit exceeded after 5 retries");
  });

  test.each([
    [false, ERROR_CODE.DOCTOR_FAILED],
    [true, ERROR_CODE.DOCTOR_CHECK_CRASHED],
  ])("DoctorFailedError (crashed: %j) is a failure with code %s", (crashed, code) => {
    const error = toFailure(new DoctorFailedError({ message: "Doctor found issues", crashed }));

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({ message: "Doctor found issues", code });
  });

  test.each([
    ERROR_CODE.IOS_SETUP_BLOCKED,
    ERROR_CODE.IOS_SETUP_STALE,
    ERROR_CODE.IOS_SETUP_PLAN_INVALID,
    ERROR_CODE.IOS_REMOTE_APPLY_FAILED,
    ERROR_CODE.IOS_REMOTE_VERIFY_FAILED,
    ERROR_CODE.PLAPI_UNEXPECTED_RESPONSE,
  ])("IOSSetupError is a failure with code %s", (code) => {
    const error = toFailure(new IOSSetupError({ message: "Review a fresh plan.", code }));

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({ message: "Review a fresh plan.", code });
  });

  test("XcodeCommandError keeps the end of Xcode's output, with credentials masked", () => {
    const stderr = [
      ...Array.from({ length: 13 }, (_, i) => `line ${i}`),
      "https://me:tok@host/x",
    ].join("\n");
    const error = toFailure(
      XcodeCommandError.fromOutput("`xcodebuild` exited with code 65.", stderr),
    );

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({ code: ERROR_CODE.IOS_SETUP_BLOCKED });
    expect(error.message).toBe(
      [
        "`xcodebuild` exited with code 65.",
        "",
        "Xcode reported:",
        ...Array.from({ length: 11 }, (_, i) => `line ${i + 2}`),
        "https://***@host/x",
      ].join("\n"),
    );
  });

  test("XcodeCommandError without output is just its message", () => {
    expect(toFailure(XcodeCommandError.fromOutput("Xcode could not start.")).message).toBe(
      "Xcode could not start.",
    );
  });

  test.each([
    [
      "IOSSelectionRequiredError",
      new IOSSelectionRequiredError({ message: "Choose", choices: [] }),
    ],
    [
      "IOSIdentityRequiredError",
      new IOSIdentityRequiredError({ message: "Confirm", identity: {} }),
    ],
    [
      "IOSPublishableKeyMismatchError",
      new IOSPublishableKeyMismatchError({ message: "Relink", keys: [], unverified: [] }),
    ],
  ])("%s is a usage error", (_, tagged) => {
    const error = toFailure(tagged);

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({
      message: tagged.message,
      code: ERROR_CODE.USAGE_ERROR,
      exitCode: EXIT_CODE.USAGE,
    });
  });

  test("InitStepError surfaces exactly what the step threw", () => {
    const thrown = new CliError("Native setup is incomplete.", {
      code: ERROR_CODE.IOS_SETUP_BLOCKED,
    });

    expect(toFailure(new InitStepError({ cause: thrown }))).toEqual({
      kind: "cli",
      message: "Native setup is incomplete.",
      code: ERROR_CODE.IOS_SETUP_BLOCKED,
      exitCode: EXIT_CODE.GENERAL,
    });
  });

  test("UserAbortError is a cancelled run", () => {
    expect(toFailure(new UserAbortError())).toMatchObject({ kind: "abort" });
  });

  test("ProjectFileError surfaces the system error the file write failed with", () => {
    const system = new Error("EACCES: permission denied, open '/p/.env.local'");
    const failure = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "writeFileString",
      pathOrDescriptor: "/p/.env.local",
      cause: system,
    });

    expect(toFailure(new ProjectFileError({ path: "/p/.env.local", cause: failure }))).toEqual({
      kind: "unexpected",
      message: system.message,
    });
  });

  test("InputFileError names the file and the system error the read failed with", () => {
    const failure = PlatformError.systemError({
      _tag: "NotFound",
      module: "FileSystem",
      method: "readFile",
      pathOrDescriptor: "/w/body.json",
      cause: new Error("ENOENT: no such file or directory, open '/w/body.json'"),
    });

    const error = toFailure(new InputFileError({ path: "/w/body.json", cause: failure }));

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({
      code: ERROR_CODE.FILE_NOT_FOUND,
      exitCode: EXIT_CODE.GENERAL,
      message:
        "Could not read /w/body.json: ENOENT: no such file or directory, open '/w/body.json'",
    });
  });

  test("an Error with an Error cause unwraps to the cause", () => {
    const cause = new TypeError("fetch failed");
    const wrapper = new Error("Transport error", { cause });

    expect(toFailure(wrapper)).toEqual({ kind: "unexpected", message: cause.message });
  });

  test("any other Error is an unexpected failure with its message", () => {
    expect(toFailure(new Error("plain"))).toEqual({ kind: "unexpected", message: "plain" });
  });

  test("a non-Error is an unexpected failure with its text", () => {
    expect(toFailure("plain")).toEqual({ kind: "unexpected", message: "plain" });
  });
});

describe("withApiContext", () => {
  const failWith = <E>(error: E) =>
    Effect.flip(Effect.fail(error).pipe(withApiContext("Failed to list applications")));

  it.effect("sets the context on a PlapiRequestError", () =>
    Effect.gen(function* () {
      const error = yield* failWith(
        new PlapiRequestError({ status: 500, body: "", url: "https://x" }),
      );

      expect(error).toMatchObject({
        _tag: "PlapiRequestError",
        status: 500,
        context: "Failed to list applications",
      });
    }),
  );

  it.effect("sets the context on a PlapiResponseError", () =>
    Effect.gen(function* () {
      const error = yield* failWith(new PlapiResponseError({ url: "https://x", detail: "bad" }));

      expect(error).toMatchObject({
        _tag: "PlapiResponseError",
        context: "Failed to list applications",
      });
    }),
  );

  it.effect("leaves other errors alone", () =>
    Effect.gen(function* () {
      const original = new InvalidKeyFormatError({ message: "wrong key" });

      expect(yield* failWith(original)).toBe(original);
    }),
  );
});

describe("withBapiContext", () => {
  const failWith = <E>(error: E) =>
    Effect.flip(Effect.fail(error).pipe(withBapiContext("Failed to verify")));

  it.effect("sets the context on a BapiRequestError", () =>
    Effect.gen(function* () {
      const error = yield* failWith(
        new BapiRequestError({ status: 500, body: "", url: "https://x" }),
      );

      expect(error).toMatchObject({ _tag: "BapiRequestError", context: "Failed to verify" });
    }),
  );

  it.effect("leaves other errors alone", () =>
    Effect.gen(function* () {
      const original = new UsageError({ message: "bad flag" });

      expect(yield* failWith(original)).toBe(original);
    }),
  );
});

describe("failureMessage", () => {
  test("is the message the handler prints", () => {
    expect(
      failureMessage(
        new PlapiRequestError({
          status: 422,
          body: '{"errors":[{"message":"bad","code":"x"}]}',
          url: "https://x",
        }),
      ),
    ).toBe("bad");
  });

  test("names a cancelled run", () => {
    expect(failureMessage(new UserAbortError())).toBe("User aborted");
  });
});

describe("isAuthFailure", () => {
  test.each([
    ["AuthRequiredError", new AuthRequiredError({ reason: "not_logged_in", message: undefined })],
    ["ClaimRequiredError", new ClaimRequiredError({ message: "Claim it" })],
    ["a 401", new PlapiRequestError({ status: 401, body: "", url: "https://x" })],
    ["a 403", new BapiRequestError({ status: 403, body: "", url: "https://x" })],
    [
      "a refused token refresh",
      new TokenExchangeError({
        operation: "refresh",
        reason: { _tag: "Refused", status: 401, body: "" },
      }),
    ],
  ])("is true for %s", (_, error) => {
    expect(isAuthFailure(error)).toBe(true);
  });

  test.each([
    ["a 404", new PlapiRequestError({ status: 404, body: "", url: "https://x" })],
    ["a usage error", new UsageError({ message: "bad flag" })],
    ["a network error", new Error("fetch failed")],
  ])("is false for %s", (_, error) => {
    expect(isAuthFailure(error)).toBe(false);
  });
});
