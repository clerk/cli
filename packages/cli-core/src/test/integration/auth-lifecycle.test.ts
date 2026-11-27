/**
 * Authentication session lifecycle
 * Manage auth state across operations.
 *
 * `clerk auth login`, `clerk auth logout`, and `clerk whoami` run on the
 * Effect service graph, over the harness's integration platform rather than
 * its credential-store mock; their detailed cases are covered at the platform
 * seam in `commands/auth/login.test.ts`, `logout.test.ts`, and
 * `commands/whoami/whoami.test.ts`.
 */

import { test, expect } from "bun:test";
import { useIntegrationTestHarness, mockState, clerk, http } from "./lib/harness.ts";
import { BROWSER_AUTHORIZATION_CODE } from "./lib/platform.ts";

useIntegrationTestHarness();

test("auth login signs in through the browser callback", async () => {
  mockState.storedToken = null;
  http.mock({
    "/oauth/token": {
      access_token: "fresh_token",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "fresh_refresh",
    },
    "/oauth/userinfo": { sub: "user_123", email: "test@example.com" },
    "/v1/platform/applications": [{ application_id: "app_1", name: "App", instances: [] }],
  });

  const { stderr } = await clerk("auth", "login");

  expect(stderr).toContain("Logged in as test@example.com");
  const exchange = http.requests.find((request) => request.url.endsWith("/oauth/token"));
  expect(new URLSearchParams(exchange?.body ?? "").get("code")).toBe(BROWSER_AUTHORIZATION_CODE);
});

test.each([{ mode: "human" }, { mode: "agent" }])(
  "whoami -> sign in -> whoami -> sign out -> whoami cycle ($mode mode)",
  async ({ mode }) => {
    // Not logged in — exits non-zero, error on stderr
    mockState.storedToken = null;
    const notLoggedIn = await clerk.raw("--mode", mode, "whoami");
    expect(notLoggedIn.exitCode).not.toBe(0);
    expect(notLoggedIn.stderr).toContain("Not logged in");

    // Set token and verify whoami shows email
    mockState.storedToken = "valid_token";
    http.mock({ "/oauth/userinfo": { sub: "user_123", email: "test@example.com" } });
    const { stdout: loggedIn } = await clerk("--mode", mode, "whoami");
    expect(loggedIn).toContain("test@example.com");

    // Session removed -> not logged in
    mockState.storedToken = null;
    const afterLogout = await clerk.raw("--mode", mode, "whoami");
    expect(afterLogout.exitCode).not.toBe(0);
    expect(afterLogout.stderr).toContain("Not logged in");
  },
);
