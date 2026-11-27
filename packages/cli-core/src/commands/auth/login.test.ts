import { test, expect, describe, afterEach, beforeEach, mock, spyOn } from "bun:test";
import { AuthError, CliError, ERROR_CODE, PlapiError, UserAbortError } from "../../lib/errors.ts";
import { useCaptureLog, credentialStoreStubs, configStubs } from "../../test/lib/stubs.ts";
import type { AutoclaimResult } from "../../lib/autoclaim.ts";
import type { Application } from "../../lib/plapi.ts";

const actualConstants = await import("../../startup/constants.ts");
const actualEnvironment = await import("../../lib/environment.ts");
const { parseCallback } = await import("../../lib/auth-server.ts");

const mockGetValidToken = mock();
const mockStoreToken = mock();
const mockCreateOAuthSession = mock();
const mockGetAuth = mock();
const mockSetAuth = mock();
const mockResolveProfile = mock();
const mockExchangeCodeForToken = mock();
const mockFetchUserInfo = mock();
const mockRevokeToken = mock();
const mockGetStoredSession = mock();
const mockStartAuthServer = mock();
const mockIsHuman = mock();
const mockConfirm = mock();
const mockText = mock();
const mockOpenBrowser = mock();
const mockEnsureFirstApplication = mock<() => Promise<void>>(() => Promise.resolve());

mock.module("../../lib/credential-store.ts", () => ({
  ...credentialStoreStubs,
  getValidToken: (...args: unknown[]) => mockGetValidToken(...args),
  storeToken: (...args: unknown[]) => mockStoreToken(...args),
  createOAuthSession: (...args: unknown[]) => mockCreateOAuthSession(...args),
  getStoredSession: (...args: unknown[]) => mockGetStoredSession(...args),
}));

mock.module("../../lib/config.ts", () => ({
  ...configStubs,
  getAuth: (...args: unknown[]) => mockGetAuth(...args),
  setAuth: (...args: unknown[]) => mockSetAuth(...args),
  resolveProfile: (...args: unknown[]) => mockResolveProfile(...args),
}));

mock.module("../../lib/token-exchange.ts", () => ({
  exchangeCodeForToken: (...args: unknown[]) => mockExchangeCodeForToken(...args),
  fetchUserInfo: (...args: unknown[]) => mockFetchUserInfo(...args),
  revokeToken: (...args: unknown[]) => mockRevokeToken(...args),
}));

mock.module("../../lib/environment.ts", () => ({
  ...actualEnvironment,
  getOAuthConfig: () => ({
    clientId: "test-client-id",
    scopes: "profile email",
    authorizeUrl: "https://test.example.com/oauth/authorize",
    tokenUrl: "https://test.example.com/oauth/token",
    userinfoUrl: "https://test.example.com/oauth/userinfo",
  }),
}));

mock.module("../../startup/constants.ts", () => ({
  ...actualConstants,
  CALLBACK_PATH: "/callback",
  AUTH_TIMEOUT_MS: 120000,
  CLERK_CLIENT_CLI: "cli",
}));

mock.module("../../lib/pkce.ts", () => ({
  generateCodeVerifier: () => "test-code-verifier",
  generateCodeChallenge: () => "test-code-challenge",
  generateState: () => "test-state-value",
}));

mock.module("../../lib/auth-server.ts", () => ({
  startAuthServer: (...args: unknown[]) => mockStartAuthServer(...args),
  parseCallback,
}));

mock.module("../../startup/mode.ts", () => ({
  isHuman: (...args: unknown[]) => mockIsHuman(...args),
  isAgent: () => !mockIsHuman(),
  getMode: () => (mockIsHuman() ? "human" : "agent"),
  setMode: () => {},
}));

mock.module("../../lib/prompts.ts", () => ({
  confirm: (...args: unknown[]) => mockConfirm(...args),
  text: (...args: unknown[]) => mockText(...args),
  password: async () => "",
  editor: async () => "",
}));

mock.module("../../lib/open.ts", () => ({
  openBrowser: (...args: unknown[]) => mockOpenBrowser(...args),
}));

mock.module("../../lib/first-application.ts", () => ({
  ensureFirstApplication: () => mockEnsureFirstApplication(),
}));

const mockAttemptAutoclaim = mock(
  async (_cwd: string, _options: { checkKeys: boolean }): Promise<AutoclaimResult> => ({
    status: "not_keyless",
  }),
);

// The real warning texts, so these tests pin what `clerk auth login` prints.
const actualAutoclaim = await import("../../lib/autoclaim.ts");
mock.module("../../lib/autoclaim.ts", () => ({
  ...actualAutoclaim,
  attemptAutoclaim: (cwd: string, options: { checkKeys: boolean }) =>
    mockAttemptAutoclaim(cwd, options),
}));

const { setLogLevel } = await import("../../lib/log.ts");
const telemetryMod = await import("../../lib/telemetry.ts");
const { login } = await import("./login.ts");

describe("login", () => {
  let consoleSpy: ReturnType<typeof spyOn>;
  let consoleErrorSpy: ReturnType<typeof spyOn>;
  const captured = useCaptureLog();
  const origSpawn = Bun.spawn;
  const origStdinIsTTY = process.stdin.isTTY;

  // The claim's failure advice depends on it; a developer's own must not decide these tests.
  const originalApiKey = process.env.CLERK_PLATFORM_API_KEY;

  beforeEach(() => {
    delete process.env.CLERK_PLATFORM_API_KEY;
    consoleSpy = spyOn(console, "log").mockImplementation(() => {});
    // The paste-back prompt only appears on an interactive stdin. Pin it off
    // so the suite doesn't change behaviour when run from a terminal.
    process.stdin.isTTY = false;
    // Also set after each test; here too, so the first test doesn't run without it.
    mockOpenBrowser.mockResolvedValue({ ok: true, launcher: "test" });
  });

  afterEach(() => {
    if (originalApiKey === undefined) delete process.env.CLERK_PLATFORM_API_KEY;
    else process.env.CLERK_PLATFORM_API_KEY = originalApiKey;
    mockGetValidToken.mockReset();
    mockStoreToken.mockReset();
    mockCreateOAuthSession.mockReset();
    mockGetAuth.mockReset();
    mockSetAuth.mockReset();
    mockResolveProfile.mockReset();
    mockExchangeCodeForToken.mockReset();
    mockFetchUserInfo.mockReset();
    mockRevokeToken.mockReset();
    mockGetStoredSession.mockReset();
    mockStartAuthServer.mockReset();
    mockIsHuman.mockReset();
    mockConfirm.mockReset();
    mockText.mockReset();
    process.stdin.isTTY = origStdinIsTTY;
    mockOpenBrowser.mockReset();
    mockEnsureFirstApplication.mockReset();
    mockEnsureFirstApplication.mockResolvedValue(undefined);
    mockAttemptAutoclaim.mockReset();
    mockAttemptAutoclaim.mockResolvedValue({ status: "not_keyless" });
    mockIsHuman.mockReturnValue(false);
    mockOpenBrowser.mockResolvedValue({ ok: true, launcher: "test" });
    mockRevokeToken.mockResolvedValue("revoked");
    mockGetStoredSession.mockResolvedValue(null);
    setLogLevel("info");
    consoleSpy?.mockRestore();
    consoleErrorSpy?.mockRestore();
    try {
      (Bun as any).spawn = origSpawn;
    } catch {
      // Bun.spawn may not be writable
    }
  });

  function runLogin(options?: Parameters<typeof login>[0]) {
    return login(options);
  }

  function mockBunSpawn() {
    try {
      (Bun as any).spawn = mock(() => ({ exited: Promise.resolve(0) }));
    } catch {
      // Bun.spawn may not be writable on some runtimes
    }
  }

  interface OAuthFlowOverrides {
    code?: string;
    tokens?: { accessToken: string; refreshToken: string; expiresAt: number };
    /** Pass null when the test wires mockFetchUserInfo itself (e.g. resolveOnce chains). */
    user?: { userId: string; email: string } | null;
  }

  /** Arrange every mock a successful OAuth flow needs; returns the auth server stub. */
  function mockOAuthSuccess(overrides: OAuthFlowOverrides = {}) {
    const {
      code = "fresh-auth-code",
      tokens = {
        accessToken: "new-access-token",
        refreshToken: "new-refresh-token",
        expiresAt: 123,
      },
      user = { userId: "user_new", email: "new@example.com" },
    } = overrides;

    mockBunSpawn();
    const server = {
      port: 54321,
      waitForCallback: mock().mockResolvedValue({ code }),
      stop: mock(),
    };
    mockStartAuthServer.mockReturnValue(server);
    mockExchangeCodeForToken.mockResolvedValue({
      access_token: tokens.accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: tokens.refreshToken,
    });
    mockCreateOAuthSession.mockReturnValue({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      tokenType: "Bearer",
    });
    mockStoreToken.mockResolvedValue(undefined);
    mockSetAuth.mockResolvedValue(undefined);
    if (user) mockFetchUserInfo.mockResolvedValue(user);
    return server;
  }

  test("returns early when already authenticated with valid token", async () => {
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo.mockResolvedValue({
      userId: "user_123",
      email: "existing@example.com",
    });

    const result = await runLogin();

    expect(result).toEqual({ userId: "user_123", email: "existing@example.com" });
    expect(captured.err).toContain("Logged in as existing@example.com");
    expect(mockStartAuthServer).not.toHaveBeenCalled();
  });

  test("performs fresh login when no token exists", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();

    const result = await runLogin();

    expect(result).toEqual({ userId: "user_new", email: "new@example.com" });
    expect(mockStartAuthServer).toHaveBeenCalledWith("test-state-value");
    expect(mockExchangeCodeForToken).toHaveBeenCalledWith({
      code: "fresh-auth-code",
      codeVerifier: "test-code-verifier",
      redirectUri: "http://127.0.0.1:54321/callback",
    });
    expect(mockCreateOAuthSession).toHaveBeenCalledWith({
      access_token: "new-access-token",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "new-refresh-token",
    });
    expect(mockStoreToken).toHaveBeenCalledWith({
      accessToken: "new-access-token",
      refreshToken: "new-refresh-token",
      expiresAt: 123,
      tokenType: "Bearer",
    });
    expect(mockSetAuth).toHaveBeenCalledWith({ userId: "user_new" });
    expect(captured.err).toContain("Logged in as new@example.com");
  });

  test("re-authenticates when existing token is expired", async () => {
    mockGetValidToken.mockRejectedValue(new AuthError({ reason: "session_expired" }));
    mockGetAuth.mockResolvedValue({ userId: "user_old" });
    mockFetchUserInfo.mockResolvedValueOnce({
      userId: "user_refreshed",
      email: "refreshed@example.com",
    });
    mockOAuthSuccess({
      code: "refresh-code",
      tokens: {
        accessToken: "refreshed-token",
        refreshToken: "refreshed-refresh-token",
        expiresAt: 456,
      },
      user: null,
    });

    const result = await runLogin();

    expect(result).toEqual({ userId: "user_refreshed", email: "refreshed@example.com" });
    expect(mockStartAuthServer).toHaveBeenCalled();
    expect(mockStoreToken).toHaveBeenCalledWith({
      accessToken: "refreshed-token",
      refreshToken: "refreshed-refresh-token",
      expiresAt: 456,
      tokenType: "Bearer",
    });
  });

  test("stops auth server and throws when callback fails", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockBunSpawn();

    const mockServer = {
      port: 54321,
      waitForCallback: mock().mockRejectedValue(
        new Error("Authentication timed out. Please try again."),
      ),
      stop: mock(),
    };
    mockStartAuthServer.mockReturnValue(mockServer);

    await expect(runLogin()).rejects.toThrow("Authentication timed out");
    expect(mockServer.stop).toHaveBeenCalled();
  });

  describe("paste-back sign-in", () => {
    const PASTED_URL = "http://127.0.0.1:54321/callback?code=pasted-code&state=test-state-value";

    /** A prompt nobody types into: it stays open until its signal aborts. */
    function idlePrompt(config: { signal: AbortSignal }) {
      return new Promise<string>((_resolve, reject) => {
        config.signal.addEventListener("abort", () => reject(new UserAbortError()), {
          once: true,
        });
      });
    }

    /** The validator login hands the paste prompt, captured from the first call. */
    async function captureValidator() {
      mockText.mockImplementation(idlePrompt);
      await runLogin();
      return mockText.mock.calls[0]![0].validate as (value: string) => string | undefined;
    }

    beforeEach(() => {
      mockIsHuman.mockReturnValue(true);
      process.stdin.isTTY = true;
      mockGetValidToken.mockResolvedValue(null);
    });

    test("signs in with a pasted redirect URL when the loopback never fires", async () => {
      const server = mockOAuthSuccess();
      server.waitForCallback.mockReturnValue(new Promise(() => {}));
      mockText.mockResolvedValue(PASTED_URL);

      const result = await runLogin();

      expect(result).toEqual({ userId: "user_new", email: "new@example.com" });
      // The token exchange must quote the loopback redirect URI the authorize
      // request used, even though the code arrived by paste.
      expect(mockExchangeCodeForToken).toHaveBeenCalledWith({
        code: "pasted-code",
        codeVerifier: "test-code-verifier",
        redirectUri: "http://127.0.0.1:54321/callback",
      });
      expect(server.stop).toHaveBeenCalled();
    });

    test("closes the paste prompt when the loopback redirect wins", async () => {
      mockOAuthSuccess();
      mockText.mockImplementation(idlePrompt);

      await runLogin();

      const { signal } = mockText.mock.calls[0]![0] as { signal: AbortSignal };
      expect(signal.aborted).toBe(true);
      expect(mockExchangeCodeForToken).toHaveBeenCalledWith(
        expect.objectContaining({ code: "fresh-auth-code" }),
      );
    });

    test("fails the login when the pasted URL carries an OAuth error", async () => {
      const server = mockOAuthSuccess();
      server.waitForCallback.mockReturnValue(new Promise(() => {}));
      mockText.mockResolvedValue(
        "http://127.0.0.1:54321/callback?error=access_denied&error_description=User+denied+access",
      );

      await expect(runLogin()).rejects.toMatchObject({
        code: ERROR_CODE.OAUTH_PROVIDER_ERROR,
      });
      expect(mockExchangeCodeForToken).not.toHaveBeenCalled();
      expect(server.stop).toHaveBeenCalled();
    });

    test("does not offer the paste prompt when stdin is not a terminal", async () => {
      process.stdin.isTTY = false;
      mockOAuthSuccess();

      await runLogin();

      expect(mockText).not.toHaveBeenCalled();
    });

    test("does not offer the paste prompt in agent mode", async () => {
      mockIsHuman.mockReturnValue(false);
      mockOAuthSuccess();

      await runLogin();

      expect(mockText).not.toHaveBeenCalled();
    });

    test("accepts a matching redirect URL", async () => {
      mockOAuthSuccess();
      const validate = await captureValidator();

      expect(validate(PASTED_URL)).toBeUndefined();
    });

    // A denied consent is a real answer, not a typo: let it through so the
    // login fails the same way it does on the loopback path.
    test("lets a redirect carrying an OAuth error through to end the login", async () => {
      mockOAuthSuccess();
      const validate = await captureValidator();

      expect(validate("http://127.0.0.1:54321/callback?error=access_denied")).toBeUndefined();
    });

    test.each([
      ["not a URL", "pasted-code", "full URL"],
      [
        "a redirect from another sign-in attempt",
        "http://127.0.0.1:54321/callback?code=other-code&state=other-state",
        "different sign-in attempt",
      ],
      [
        "a URL without a code",
        "http://127.0.0.1:54321/callback?state=test-state-value",
        "no authorization code",
      ],
    ])("re-prompts on %s", async (_label, input, message) => {
      mockOAuthSuccess();
      const validate = await captureValidator();

      expect(validate(input)).toContain(message);
    });
  });

  test("proceeds with login when token exists but no auth config", async () => {
    mockGetValidToken.mockResolvedValue("orphan-token");
    mockGetAuth.mockResolvedValue(undefined);
    mockOAuthSuccess({ user: { userId: "user_brand_new", email: "brandnew@example.com" } });

    const result = await runLogin();

    expect(result).toEqual({ userId: "user_brand_new", email: "brandnew@example.com" });
    expect(mockStartAuthServer).toHaveBeenCalled();
  });

  test("in agent mode, returns early without prompting when already authenticated", async () => {
    mockIsHuman.mockReturnValue(false);
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo.mockResolvedValue({
      userId: "user_123",
      email: "agent@example.com",
    });

    const result = await runLogin();

    expect(result).toEqual({ userId: "user_123", email: "agent@example.com" });
    expect(captured.err).toContain("Logged in as agent@example.com");
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockStartAuthServer).not.toHaveBeenCalled();
  });

  test("in human mode, prompts and runs OAuth when user accepts re-auth", async () => {
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo
      .mockResolvedValueOnce({ userId: "user_123", email: "old@example.com" })
      .mockResolvedValueOnce({ userId: "user_new", email: "new@example.com" });
    mockConfirm.mockResolvedValue(true);
    mockOAuthSuccess({ code: "reauth-code", user: null });

    const result = await runLogin();

    expect(mockConfirm).toHaveBeenCalledWith({
      message: "You're already logged in as old@example.com. Re-authenticate?",
      default: false,
    });
    expect(result).toEqual({ userId: "user_new", email: "new@example.com" });
    expect(mockStartAuthServer).toHaveBeenCalled();
  });

  test("in human mode, skips prompt and runs OAuth when yes is true", async () => {
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo
      .mockResolvedValueOnce({ userId: "user_123", email: "old@example.com" })
      .mockResolvedValueOnce({ userId: "user_new", email: "new@example.com" });
    mockOAuthSuccess({ code: "reauth-code", user: null });

    const result = await runLogin({ yes: true });

    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockStartAuthServer).toHaveBeenCalled();
    expect(result).toEqual({ userId: "user_new", email: "new@example.com" });
  });

  /**
   * Wires getStoredSession/storeToken as a single stateful store, so that
   * storing the new session changes what a subsequent read returns. A stateless
   * mock cannot distinguish "captured the outgoing session" from "captured the
   * one we just created", which is the refactor these tests exist to catch.
   */
  function useStatefulCredentialStore(initial: Record<string, unknown> | null) {
    let stored = initial;
    mockGetStoredSession.mockImplementation(async () => stored);
    mockStoreToken.mockImplementation(async (session: unknown) => {
      stored = session as Record<string, unknown>;
    });
    return {
      current: () => stored,
    };
  }

  const OLD_SESSION = {
    accessToken: "old-access-token",
    refreshToken: "old-refresh-token",
    expiresAt: Date.now() + 60_000,
    tokenType: "Bearer",
  };

  test("revokes the superseded grant after re-authenticating", async () => {
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    useStatefulCredentialStore(OLD_SESSION);
    mockFetchUserInfo
      .mockResolvedValueOnce({ userId: "user_123", email: "old@example.com" })
      .mockResolvedValueOnce({ userId: "user_new", email: "new@example.com" });
    mockConfirm.mockResolvedValue(true);
    mockOAuthSuccess({ code: "reauth-code", user: null });

    await runLogin();

    // The OLD refresh token, not the newly minted one. With a stateful store
    // this fails if the capture moves below the token exchange.
    expect(mockRevokeToken).toHaveBeenCalledWith("old-refresh-token", "refresh_token");
    // The replacement must be stored before the old grant is torn down.
    expect(mockStoreToken.mock.invocationCallOrder[0]!).toBeLessThan(
      mockRevokeToken.mock.invocationCallOrder[0]!,
    );
    // …and the capture must happen before the store, or it reads the new one.
    expect(mockGetStoredSession.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      mockStoreToken.mock.invocationCallOrder[0]!,
    );
  });

  test("revokes the outgoing grant even when the session pre-check fails", async () => {
    mockIsHuman.mockReturnValue(true);
    // A live session exists in the store, but the pre-flight probe blows up.
    // getExistingSession swallows it, so `existingSession` is null — the old
    // grant must still be revoked rather than orphaned.
    mockGetValidToken.mockRejectedValue(new Error("network unreachable"));
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    useStatefulCredentialStore(OLD_SESSION);
    mockFetchUserInfo.mockResolvedValue({ userId: "user_new", email: "new@example.com" });
    mockOAuthSuccess({ code: "reauth-code", user: null });

    await runLogin();

    expect(mockRevokeToken).toHaveBeenCalledWith("old-refresh-token", "refresh_token");
  });

  test("warns when the superseded grant could not be revoked", async () => {
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    useStatefulCredentialStore(OLD_SESSION);
    mockFetchUserInfo
      .mockResolvedValueOnce({ userId: "user_123", email: "old@example.com" })
      .mockResolvedValueOnce({ userId: "user_new", email: "new@example.com" });
    mockConfirm.mockResolvedValue(true);
    mockRevokeToken.mockResolvedValue("failed");
    mockOAuthSuccess({ code: "reauth-code", user: null });

    await runLogin();

    expect(captured.err).toContain("could not be revoked");
  });

  test("does not revoke anything when logging in without an existing session", async () => {
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue(null);
    mockGetAuth.mockResolvedValue(null);
    useStatefulCredentialStore(null);
    mockFetchUserInfo.mockResolvedValue({ userId: "user_123", email: "new@example.com" });
    mockOAuthSuccess({ code: "fresh-code", user: null });

    await runLogin();

    expect(mockRevokeToken).not.toHaveBeenCalled();
  });

  test("leaves the existing session intact when the browser flow fails", async () => {
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockGetStoredSession.mockResolvedValue({
      accessToken: "old-access-token",
      refreshToken: "old-refresh-token",
      expiresAt: Date.now() + 60_000,
      tokenType: "Bearer",
    });
    mockFetchUserInfo.mockResolvedValueOnce({ userId: "user_123", email: "old@example.com" });
    mockConfirm.mockResolvedValue(true);
    mockStartAuthServer.mockReturnValue({
      port: 3000,
      waitForCallback: () => Promise.reject(new Error("Authentication timed out.")),
      stop: () => {},
    });

    await expect(runLogin()).rejects.toThrow("Authentication timed out.");
    expect(mockRevokeToken).not.toHaveBeenCalled();
  });

  test("in human mode, throws UserAbortError when user declines re-auth", async () => {
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo.mockResolvedValue({
      userId: "user_123",
      email: "current@example.com",
    });
    mockConfirm.mockResolvedValue(false);

    await expect(runLogin()).rejects.toThrow("User aborted");
    expect(mockConfirm).toHaveBeenCalled();
    expect(mockStartAuthServer).not.toHaveBeenCalled();
  });

  test("shows linked app with name and id in next steps when linked", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue({
      path: "/some/path",
      profile: {
        workspaceId: "ws_123",
        appId: "app_abc123",
        appName: "My App",
        instances: { development: "ins_dev" },
      },
      resolvedVia: "remote",
    });

    await runLogin();

    expect(captured.err).toContain("Linked to `My App` (app_abc123)");
  });

  test("shows linked app with only id when appName is missing", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue({
      path: "/some/path",
      profile: {
        workspaceId: "ws_123",
        appId: "app_abc123",
        instances: { development: "ins_dev" },
      },
      resolvedVia: "remote",
    });

    await runLogin();

    expect(captured.err).toContain("Linked to `app_abc123`");
  });

  test("prints where the claimed app now lives in the Dashboard", async () => {
    // First time this app has a home in an account; nothing else in the flow
    // says where it is, so the claim line has to.
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);
    mockAttemptAutoclaim.mockResolvedValue({
      status: "claimed",
      linked: true,
      envPulled: true,
      app: {
        application_id: "app_claimed",
        name: "bad-agent",
        instances: [
          {
            instance_id: "ins_dev_claimed",
            environment_type: "development",
            publishable_key: "pk_test_claimed",
          },
        ],
      },
    });

    await runLogin();

    expect(captured.err).toContain("Claimed and linked application: `bad-agent`");
    // The URL sits on its own indented line so the sentence fits the frame.
    expect(captured.err).toMatch(
      /Your app now lives in your Clerk account:\n[^\n]*? {2}https:\/\/dashboard\.clerk\.com\/apps\/app_claimed\/instances\/ins_dev_claimed/,
    );
  });

  test("warns, links nothing, and exits 0 when the folder's key belongs to another app", async () => {
    // Human mode: only it prints the next steps.
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);
    const exitCodeBefore = process.exitCode;
    mockAttemptAutoclaim.mockResolvedValue({
      status: "keys_mismatch",
      sources: [".env.local"],
      app: {
        application_id: "app_claimed",
        name: "bad-agent",
        instances: [
          {
            instance_id: "ins_dev_claimed",
            environment_type: "development",
            publishable_key: "pk_test_claimed",
          },
        ],
      } as Application,
    });

    await runLogin();

    expect(captured.err).toContain(
      "Claimed application `bad-agent` (app_claimed) into your account, but .env.local holds a publishable key for a different application, " +
        "so this folder wasn't linked and its keys weren't changed. " +
        "Run `clerk link --app <app_id>` with the application this folder should use.",
    );
    expect(captured.err).not.toContain("Claimed and linked application");
    // The next step repeats the warning's advice: if a person ran a bare `clerk link`, picked the
    // claimed app in the picker and then ran `clerk env pull`, its keys would overwrite the other app's.
    const advice = "Run `clerk link --app <app_id>` with the application this folder should use";
    expect(captured.err.split(advice).length - 1).toBe(2);
    expect(captured.err).not.toContain("Run `clerk link` to connect your Clerk application");
    expect(captured.err).not.toContain("clerk env pull");
    expect(process.exitCode).toBe(exitCodeBefore);
  });

  test("clerk init's sign-in call claims without the key check", async () => {
    // `clerk init` calls exactly this (pinned in commands/init/index.test.ts and strategy.test.ts).
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo.mockResolvedValue({ userId: "user_123", email: "existing@example.com" });

    await runLogin({ showNextSteps: false });

    expect(mockAttemptAutoclaim).toHaveBeenCalledWith(process.cwd(), { checkKeys: false });
  });

  test("checkClaimKeys turns the key check on, as the clerk auth login command does", async () => {
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo.mockResolvedValue({ userId: "user_123", email: "existing@example.com" });

    await runLogin({ checkClaimKeys: true });

    expect(mockAttemptAutoclaim).toHaveBeenCalledWith(process.cwd(), { checkKeys: true });
  });

  test("a claim that didn't link the folder says so and points at clerk link", async () => {
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);
    mockAttemptAutoclaim.mockResolvedValue({
      status: "claimed",
      linked: false,
      linkError: "the application has no development instance",
      envPulled: false,
      app: { application_id: "app_claimed", name: "bad-agent", instances: [] },
    });

    await runLogin();

    expect(captured.err).toContain("Claimed application: `bad-agent`");
    expect(captured.err).not.toContain("Claimed and linked application");
    expect(captured.err).toContain(
      "This folder wasn't linked: the application has no development instance. Run `clerk link` to finish setup.",
    );
    expect(captured.err).toContain("Run `clerk link` to connect your Clerk application");
  });

  test("claim: false signs in without claiming, for clerk link to claim itself", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();

    await runLogin({ showNextSteps: false, claim: false });

    expect(mockAttemptAutoclaim).not.toHaveBeenCalled();
    expect(captured.err).not.toContain("Claimed and linked application");
  });

  test("claim: false also skips the claim when an agent reuses a session", async () => {
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo.mockResolvedValue({ userId: "user_123", email: "existing@example.com" });

    await runLogin({ claim: false });

    expect(mockAttemptAutoclaim).not.toHaveBeenCalled();
  });

  test("links to the development instance even when production is listed first", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);
    mockAttemptAutoclaim.mockResolvedValue({
      status: "claimed",
      linked: true,
      envPulled: true,
      app: {
        application_id: "app_claimed",
        name: "bad-agent",
        instances: [
          {
            instance_id: "ins_prod_claimed",
            environment_type: "production",
            publishable_key: "pk_live_claimed",
          },
          {
            instance_id: "ins_dev_claimed",
            environment_type: "development",
            publishable_key: "pk_test_claimed",
          },
        ],
      },
    });

    await runLogin();

    expect(captured.err).toContain(
      "https://dashboard.clerk.com/apps/app_claimed/instances/ins_dev_claimed",
    );
    expect(captured.err).not.toContain("ins_prod_claimed");
  });

  test("a claim response without instances still reports the claim and does not throw", async () => {
    // The Dashboard line is a nice-to-have; a missing array in API JSON must
    // not turn a claim that already succeeded server-side into a failed login.
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);
    mockAttemptAutoclaim.mockResolvedValue({
      status: "claimed",
      linked: true,
      envPulled: true,
      // Deliberately shaped like API JSON that dropped the array.
      app: { application_id: "app_claimed", name: "bad-agent" } as Application,
    });

    await runLogin();

    expect(captured.err).toContain("Claimed and linked application: `bad-agent`");
    expect(captured.err).not.toContain("Your app now lives");
  });

  test("shows default next steps when not linked", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);

    await runLogin();

    expect(captured.err).not.toContain("Linked to");
  });

  test("authorize URL includes clerk_client=cli so dashboard recognizes CLI sign-up", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();

    await runLogin({ showNextSteps: false });

    expect(mockOpenBrowser).toHaveBeenCalledTimes(1);
    const urlString = mockOpenBrowser.mock.calls[0]?.[0] as string;
    const parsed = new URL(urlString);
    expect(parsed.searchParams.get("clerk_client")).toBe("cli");
  });

  test("always prints the authorize URL as a manual fallback, even when the browser opens", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockOpenBrowser.mockResolvedValue({ ok: true, launcher: "open" });

    await runLogin({ showNextSteps: false });

    expect(captured.err).toContain("https://test.example.com/oauth/authorize");
    expect(captured.err).toContain("If it doesn't open, use this URL");
  });

  test("warns when the browser cannot be opened, pointing at the printed URL", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockOpenBrowser.mockResolvedValue({ ok: false, reason: "no-launcher" });

    await runLogin({ showNextSteps: false });

    expect(captured.err).toContain("https://test.example.com/oauth/authorize");
    expect(captured.err).toContain("Could not open your browser automatically");
  });

  test("does not emit the PKCE code verifier through debug logging", async () => {
    setLogLevel("debug");
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();

    await runLogin({ showNextSteps: false });

    // The authorize URL (containing state + code_challenge) is printed on
    // purpose as the manual fallback. The code verifier is the secret that
    // makes possession of that URL useless to an attacker — it must never
    // appear in any output.
    expect(captured.err).not.toContain("test-code-verifier");
  });

  test("calls ensureFirstApplication after a successful OAuth flow", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();

    await runLogin({ showNextSteps: false });

    expect(mockEnsureFirstApplication).toHaveBeenCalledTimes(1);
  });

  test("explains a managed-workspace claim rejection with the provider named by the API", async () => {
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo.mockResolvedValue({ userId: "user_123", email: "existing@example.com" });
    mockAttemptAutoclaim.mockResolvedValue({
      status: "managed_workspace",
      error: new PlapiError(403, "{}"),
      longMessage:
        "The target application cannot be claimed into the current workspace. Select a different workspace and try again.",
    });

    await runLogin();

    expect(captured.err).toContain(
      "Unable to claim - The target application cannot be claimed into the current workspace. Select a different workspace and try again.",
    );
    expect(captured.err).not.toContain("claim the application there");
    expect(captured.err).not.toContain("does not have an active organization");
  });

  test("a temporary claim failure gives the same advice as clerk link, and the --app next step", async () => {
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);
    mockAttemptAutoclaim.mockResolvedValue({
      status: "failed",
      error: new PlapiError(503, "Service Unavailable"),
    });

    await runLogin();

    expect(captured.err).toContain(
      "Couldn't claim the application `clerk init` created because of a temporary error. " +
        "Rerun `clerk link` to retry, or run `clerk link --app <app_id>` to link a different application.",
    );
    expect(captured.err).not.toContain("retried on your next `clerk auth login`");
    expect(captured.err).toContain("Run `clerk auth login` again to retry auto-claim");
    expect(captured.err).toContain(
      "Run `clerk link --app <app_id>` to link a different application",
    );
    expect(captured.err).not.toContain("Run `clerk link` to connect your application manually");
  });

  test("a 4xx claim failure says Clerk rejected the claim, and the next steps offer no retry", async () => {
    // Human mode: only it prints the next steps.
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);
    mockAttemptAutoclaim.mockResolvedValue({
      status: "failed",
      error: new PlapiError(
        400,
        JSON.stringify({
          errors: [{ code: "form_param_invalid", message: "Invalid claim token" }],
        }),
      ),
    });

    await runLogin();

    expect(captured.err).toContain(
      "Clerk rejected the claim of the application `clerk init` created. " +
        "Run `clerk link --app <app_id>` with the application this folder should use. " +
        "Clerk's reason (400): Invalid claim token",
    );
    expect(captured.err).not.toContain("temporary error");
    // The next step; the warning above words the --app advice differently.
    expect(captured.err).toContain(
      "Run `clerk link --app <app_id>` to link a different application",
    );
    expect(captured.err).not.toContain("Run `clerk auth login` again to retry auto-claim");
  });

  test("a 401 claim failure says to sign in again, with no --app advice in the warning or next steps", async () => {
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);
    mockAttemptAutoclaim.mockResolvedValue({
      status: "failed",
      error: new PlapiError(401, "Unauthorized"),
    });

    await runLogin();

    expect(captured.err).toContain(
      "Clerk rejected the saved sign-in while claiming the application `clerk init` created. " +
        "Run `clerk auth login` to sign in again, then rerun `clerk link`.",
    );
    expect(captured.err).toContain("Run `clerk auth login` to sign in again");
    expect(captured.err).not.toContain("--app");
  });

  test("a 401 with CLERK_PLATFORM_API_KEY set says to fix or unset the key, not to sign in", async () => {
    const original = process.env.CLERK_PLATFORM_API_KEY;
    process.env.CLERK_PLATFORM_API_KEY = "ak_test";
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);
    mockAttemptAutoclaim.mockResolvedValue({
      status: "failed",
      error: new PlapiError(401, "Unauthorized"),
    });

    try {
      await runLogin();
    } finally {
      if (original === undefined) delete process.env.CLERK_PLATFORM_API_KEY;
      else process.env.CLERK_PLATFORM_API_KEY = original;
    }

    expect(captured.err).toContain(
      "Clerk rejected `CLERK_PLATFORM_API_KEY` while claiming the application `clerk init` created. " +
        "Fix or unset it, then rerun `clerk link`.",
    );
    expect(captured.err).toContain(
      "Fix or unset `CLERK_PLATFORM_API_KEY`, then run `clerk link` to claim the application",
    );
    expect(captured.err).not.toContain("sign in again");
  });

  test("a CLI error with CLERK_PLATFORM_API_KEY set warns with its own message, and the next step is the key", async () => {
    process.env.CLERK_PLATFORM_API_KEY = "sk_test_wrong_kind";
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);
    mockAttemptAutoclaim.mockResolvedValue({
      status: "failed",
      error: new CliError("Expected a Platform API key (ak_...), found a secret key (sk_...).", {
        code: ERROR_CODE.INVALID_KEY_FORMAT,
      }),
    });

    await runLogin();

    expect(captured.err).toContain(
      "Expected a Platform API key (ak_...), found a secret key (sk_...).",
    );
    expect(captured.err).not.toContain("temporary error");
    expect(captured.err).not.toContain("Run `clerk auth login` again to retry auto-claim");
    expect(captured.err).toContain(
      "Fix or unset `CLERK_PLATFORM_API_KEY`, then run `clerk link` to claim the application",
    );
    expect(captured.err).not.toContain("clerk link --app");
  });

  test("a CLI error without CLERK_PLATFORM_API_KEY set shows no next steps beyond its message", async () => {
    mockIsHuman.mockReturnValue(true);
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    mockResolveProfile.mockResolvedValue(undefined);
    mockAttemptAutoclaim.mockResolvedValue({
      status: "failed",
      error: new CliError(
        "Expected a secret key starting with `sk_` in .env, found something else.",
        {
          code: ERROR_CODE.INVALID_KEY_FORMAT,
        },
      ),
    });

    await runLogin();

    expect(captured.err).toContain("found something else.");
    expect(captured.err).not.toContain("Next steps");
    expect(captured.err).not.toContain("clerk link --app");
  });

  test("an expired session during the claim gives the sign-in advice", async () => {
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo.mockResolvedValue({ userId: "user_123", email: "existing@example.com" });
    mockAttemptAutoclaim.mockResolvedValue({
      status: "failed",
      error: new AuthError({ reason: "session_expired" }),
    });

    await runLogin();

    expect(captured.err).toContain(
      "Run `clerk auth login` to sign in again, then rerun `clerk link`.",
    );
    expect(captured.err).not.toContain("temporary error");
  });

  test("falls back to a generic provider when the managed-workspace rejection has no long message", async () => {
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo.mockResolvedValue({ userId: "user_123", email: "existing@example.com" });
    mockAttemptAutoclaim.mockResolvedValue({
      status: "managed_workspace",
      longMessage: null,
      error: new PlapiError(403, "{}"),
    });

    await runLogin();

    expect(captured.err).toContain(
      "Unable to claim - this workspace is managed by an integration provider.",
    );
  });

  test("does not call ensureFirstApplication when existing session is reused", async () => {
    mockGetValidToken.mockResolvedValue("existing-token");
    mockGetAuth.mockResolvedValue({ userId: "user_123" });
    mockFetchUserInfo.mockResolvedValue({
      userId: "user_123",
      email: "existing@example.com",
    });

    await runLogin();

    expect(mockEnsureFirstApplication).not.toHaveBeenCalled();
  });

  test("suppresses auth next-steps when requested", async () => {
    mockGetValidToken.mockResolvedValue(null);
    mockOAuthSuccess();
    consoleErrorSpy = spyOn(console, "error").mockImplementation(() => {});

    await runLogin({ showNextSteps: false });

    expect(captured.err).not.toContain("Next steps:");
  });

  describe("telemetry stages", () => {
    let stageSpy: ReturnType<typeof spyOn> | undefined;
    let callerStageSpy: ReturnType<typeof spyOn> | undefined;

    afterEach(() => {
      stageSpy?.mockRestore();
      callerStageSpy?.mockRestore();
      stageSpy = undefined;
      callerStageSpy = undefined;
    });

    function trackStages() {
      const spy = spyOn(telemetryMod, "setTelemetryStage");
      stageSpy = spy;
      return { calls: () => spy.mock.calls.map((call) => call[0]) };
    }

    test("a completed login reports the terminal stage", async () => {
      mockGetValidToken.mockResolvedValue(null);
      mockOAuthSuccess();
      const stages = trackStages();

      await runLogin();

      expect(stages.calls().at(-1)).toBe("done");
    });

    // The browser wait is where the flow is known to lose people; a run that
    // stops there must be attributable to that step and no other.
    test("a login abandoned during the browser wait stops at awaiting_callback", async () => {
      mockGetValidToken.mockResolvedValue(null);
      mockBunSpawn();
      mockStartAuthServer.mockReturnValue({
        port: 54321,
        waitForCallback: mock().mockRejectedValue(new Error("Authentication timed out.")),
        stop: mock(),
      });
      const stages = trackStages();

      await expect(runLogin()).rejects.toThrow("Authentication timed out");

      expect(stages.calls().at(-1)).toBe("awaiting_callback");
    });

    // `init` and `link` invoke login mid-flow; a clean return must hand the
    // caller's stage back instead of leaving the outer command at "done".
    test("a nested login hands the caller's stage back on success", async () => {
      mockGetValidToken.mockResolvedValue(null);
      mockOAuthSuccess();
      callerStageSpy = spyOn(telemetryMod, "currentTelemetryStage").mockReturnValue("link");
      const stages = trackStages();

      await runLogin({ showNextSteps: false });

      expect(stages.calls().at(-1)).toBe("link");
    });

    test("a failure persisting the token stops at store", async () => {
      mockGetValidToken.mockResolvedValue(null);
      mockOAuthSuccess();
      mockStoreToken.mockRejectedValue(new Error("keychain unavailable"));
      const stages = trackStages();

      await expect(runLogin()).rejects.toThrow("keychain unavailable");

      expect(stages.calls().at(-1)).toBe("store");
    });

    test("a failure exchanging the code stops at token_exchange", async () => {
      mockGetValidToken.mockResolvedValue(null);
      mockOAuthSuccess();
      mockExchangeCodeForToken.mockRejectedValue(new Error("exchange failed"));
      const stages = trackStages();

      await expect(runLogin()).rejects.toThrow("exchange failed");

      expect(stages.calls().at(-1)).toBe("token_exchange");
    });
  });
});
