import { test, expect, describe, beforeEach, afterAll, mock, setDefaultTimeout } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ApiError, AuthError } from "./errors.ts";

// Keyring initialization can be slow on first access (macOS Keychain, etc.)
setDefaultTimeout(5_000);

const tempDir = await mkdtemp(join(tmpdir(), "clerk-cred-test-"));
process.env.CLERK_CONFIG_DIR = tempDir;

const mockRefreshAccessToken = mock();
const mockRevokeToken = mock();

mock.module("@napi-rs/keyring", () => ({
  Entry: class {
    constructor() {
      throw new Error("keyring unavailable");
    }
  },
}));

mock.module("../startup/version.ts", () => ({
  CURRENT_VERSION: "0.0.0-dev",
  IS_DEV_BUILD: true,
}));

mock.module("./token-exchange.ts", () => ({
  refreshAccessToken: (...args: unknown[]) => mockRefreshAccessToken(...args),
  revokeToken: (...args: unknown[]) => mockRevokeToken(...args),
}));

const {
  createOAuthSession,
  deleteToken,
  getStoredSession,
  getToken,
  getValidToken,
  revokeAndDeleteToken,
  storeToken,
} = await import("./credential-store.ts");

async function writeLegacyToken(value: string): Promise<void> {
  await writeFile(join(tempDir, "credentials"), value, { mode: 0o600 });
}

afterAll(async () => {
  delete process.env.CLERK_CONFIG_DIR;
  await rm(tempDir, { recursive: true, force: true });
});

describe("credential-store", () => {
  beforeEach(async () => {
    mockRefreshAccessToken.mockReset();
    mockRevokeToken.mockReset();
    await deleteToken();
  });

  test("revokeAndDeleteToken revokes the stored refresh token before deleting it", async () => {
    await storeToken({
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() + 60_000,
      tokenType: "Bearer",
    });
    // Observed from inside the mock: by the time revokeToken is called the
    // session must still be readable, which is what "before deleting" means.
    // Asserting only the final state would pass for delete-then-revoke too.
    let sessionVisibleDuringRevoke: unknown = "not-called";
    mockRevokeToken.mockImplementation(async () => {
      sessionVisibleDuringRevoke = await getStoredSession();
      return "revoked";
    });

    const outcome = await revokeAndDeleteToken();

    expect(mockRevokeToken).toHaveBeenCalledWith("refresh-token", "refresh_token");
    expect(sessionVisibleDuringRevoke).not.toBeNull();
    expect(sessionVisibleDuringRevoke).not.toBe("not-called");
    expect(outcome).toBe("revoked");
    expect(await getStoredSession()).toBeNull();
  });

  test("revokeAndDeleteToken reports nothing_to_revoke when nothing is stored", async () => {
    const outcome = await revokeAndDeleteToken();

    expect(mockRevokeToken).not.toHaveBeenCalled();
    expect(outcome).toBe("nothing_to_revoke");
  });

  test("revokeAndDeleteToken propagates a failed revocation", async () => {
    await storeToken({
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() + 60_000,
      tokenType: "Bearer",
    });
    mockRevokeToken.mockResolvedValue("failed");

    expect(await revokeAndDeleteToken()).toBe("failed");
    expect(await getStoredSession()).toBeNull();
  });

  test("revokeAndDeleteToken reports failure for unrevocable legacy credentials", async () => {
    await writeLegacyToken("raw-access-token-with-no-refresh-token");

    const outcome = await revokeAndDeleteToken();

    // Nothing to present to the revocation endpoint, but credentials existed —
    // that is a failure to revoke, not an absence of anything to revoke.
    expect(mockRevokeToken).not.toHaveBeenCalled();
    expect(outcome).toBe("failed");
    expect(await getToken()).toBeNull();
  });

  test("revokeAndDeleteToken deletes local credentials even if revocation throws", async () => {
    await storeToken({
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() + 60_000,
      tokenType: "Bearer",
    });
    mockRevokeToken.mockRejectedValue(new Error("network unreachable"));

    await expect(revokeAndDeleteToken()).rejects.toThrow("network unreachable");
    expect(await getStoredSession()).toBeNull();
  });

  test("getToken returns null when no token is stored", async () => {
    expect(await getToken()).toBeNull();
  });

  test("getToken reads legacy token strings without a stored session", async () => {
    await writeLegacyToken("my-access-token");

    expect(await getToken()).toBe("my-access-token");
    expect(await getStoredSession()).toBeNull();
  });

  test("storeToken and getStoredSession roundtrip for OAuth sessions", async () => {
    const session = {
      accessToken: "session-access-token",
      refreshToken: "session-refresh-token",
      expiresAt: Date.now() + 60_000,
      tokenType: "Bearer",
    };

    await storeToken(session);

    expect(await getToken()).toBe(session.accessToken);
    expect(await getStoredSession()).toEqual(session);
  });

  test("getValidToken uses stored expiresAt before attempting refresh", async () => {
    const session = {
      accessToken: "opaque-access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() + 60_000,
      tokenType: "Bearer",
    };

    await storeToken(session);

    expect(await getValidToken()).toBe("opaque-access-token");
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
  });

  test("getValidToken refreshes expired sessions and persists the new access token", async () => {
    const session = {
      accessToken: "expired-access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() - 60_000,
      tokenType: "Bearer",
    };
    await storeToken(session);

    mockRefreshAccessToken.mockResolvedValue({
      access_token: "refreshed-access-token",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "rotated-refresh-token",
    });

    expect(await getValidToken()).toBe("refreshed-access-token");
    expect(mockRefreshAccessToken).toHaveBeenCalledWith("refresh-token");
    expect(await getStoredSession()).toEqual({
      accessToken: "refreshed-access-token",
      refreshToken: "rotated-refresh-token",
      expiresAt: expect.any(Number),
      tokenType: "Bearer",
    });
  });

  test("getValidToken coalesces concurrent refreshes in one process", async () => {
    await storeToken({
      accessToken: "expired-access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() - 60_000,
      tokenType: "Bearer",
    });
    const refresh = Promise.withResolvers<{
      access_token: string;
      token_type: string;
      expires_in: number;
      refresh_token: string;
    }>();
    mockRefreshAccessToken.mockImplementation(() => refresh.promise);

    const tokens = Promise.all([getValidToken(), getValidToken()]);
    refresh.resolve({
      access_token: "refreshed-access-token",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "rotated-refresh-token",
    });

    expect(await tokens).toEqual(["refreshed-access-token", "refreshed-access-token"]);
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
  });

  test("getValidToken retries after a shared refresh fails", async () => {
    await storeToken({
      accessToken: "expired-access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() - 60_000,
      tokenType: "Bearer",
    });
    mockRefreshAccessToken.mockRejectedValueOnce(new Error("network down"));

    await expect(getValidToken()).rejects.toThrow();
    mockRefreshAccessToken.mockResolvedValueOnce({
      access_token: "refreshed-access-token",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "rotated-refresh-token",
    });

    expect(await getValidToken()).toBe("refreshed-access-token");
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(2);
  });

  test("concurrent callers share invalid_grant recovery from another process", async () => {
    const session = {
      accessToken: "expired-access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() - 60_000,
      tokenType: "Bearer",
    };
    const refreshedSession = {
      accessToken: "other-process-access-token",
      refreshToken: "other-process-refresh-token",
      expiresAt: Date.now() + 60_000,
      tokenType: "Bearer",
    };
    await storeToken(session);

    mockRefreshAccessToken.mockImplementation(async () => {
      await storeToken(refreshedSession);
      throw new ApiError(400, "invalid_grant");
    });

    expect(await Promise.all([getValidToken(), getValidToken()])).toEqual([
      "other-process-access-token",
      "other-process-access-token",
    ]);
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
    expect(await getStoredSession()).toEqual(refreshedSession);
  });

  test("getValidToken recovers from a concurrent refresh race when another process completes the refresh first (invalid_grant)", async () => {
    const session = {
      accessToken: "expired-access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() - 60_000,
      tokenType: "Bearer",
    };
    const refreshedSession = {
      accessToken: "other-process-access-token",
      refreshToken: "other-process-refresh-token",
      expiresAt: Date.now() + 60_000,
      tokenType: "Bearer",
    };
    await storeToken(session);

    mockRefreshAccessToken.mockImplementation(async () => {
      setTimeout(() => {
        void storeToken(refreshedSession);
      }, 5);
      throw new ApiError(400, "invalid_grant");
    });

    expect(await getValidToken()).toBe("other-process-access-token");
    expect(await getStoredSession()).toEqual(refreshedSession);
  });

  test("getValidToken deletes stored credentials when refresh returns invalid_grant", async () => {
    const session = {
      accessToken: "expired-access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() - 60_000,
      tokenType: "Bearer",
    };
    await storeToken(session);

    mockRefreshAccessToken.mockRejectedValue(new ApiError(400, "invalid_grant"));

    await expect(getValidToken()).rejects.toBeInstanceOf(AuthError);
    expect(await getToken()).toBeNull();
    expect(await getStoredSession()).toBeNull();
  });

  test("getValidToken treats a 429 refresh failure as transient, not an expired session", async () => {
    const session = {
      accessToken: "expired-access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() - 60_000,
      tokenType: "Bearer",
    };
    await storeToken(session);

    mockRefreshAccessToken.mockRejectedValue(new ApiError(429, "rate_limited"));

    await expect(getValidToken()).rejects.toBeInstanceOf(ApiError);
    expect(await getStoredSession()).toEqual(session);
  });

  test("getValidToken reads a non-429 4xx refusal as an expired session but keeps the credentials", async () => {
    const session = {
      accessToken: "expired-access-token",
      refreshToken: "refresh-token",
      expiresAt: Date.now() - 60_000,
      tokenType: "Bearer",
    };
    await storeToken(session);

    mockRefreshAccessToken.mockRejectedValue(new ApiError(401, '{"error":"invalid_client"}'));

    // Unlike the invalid_grant branch above, the credentials stay in place:
    // the refusal names this client/request, not the refresh token itself, so
    // deleting the session would destroy state a config fix could still save.
    await expect(getValidToken()).rejects.toBeInstanceOf(AuthError);
    expect(await getStoredSession()).toEqual(session);
  });

  test("createOAuthSession requires a refresh token in the auth response", () => {
    expect(() =>
      createOAuthSession({
        access_token: "new-access-token",
        token_type: "Bearer",
        expires_in: 3600,
      } as never),
    ).toThrow("Authentication response did not include a refresh token");
  });
});
