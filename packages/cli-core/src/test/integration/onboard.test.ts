/**
 * Onboard a project to Clerk
 * Tests the link -> env pull flow with framework-specific env var detection.
 */

import { test, expect } from "bun:test";
import { join } from "node:path";
import {
  useIntegrationTestHarness,
  http,
  readConfig,
  parseEnvFile,
  clerk,
  getInstance,
  MOCK_APP,
  MOCK_APP_B,
} from "./lib/harness.ts";

const h = useIntegrationTestHarness();
const MODES = ["human", "agent"] as const;

interface FrameworkCase {
  framework: string;
  deps: Record<string, string>;
  devDeps?: Record<string, string>;
  expectedKey: string;
  expectedSecretKey?: string;
  envFile: string;
}

const FRAMEWORK_CASES: FrameworkCase[] = [
  {
    framework: "Next.js",
    deps: { next: "15.0.0" },
    expectedKey: "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
    envFile: ".env.local",
  },
  {
    framework: "React/Vite",
    deps: { react: "19.0.0" },
    devDeps: { vite: "6.0.0" },
    expectedKey: "VITE_CLERK_PUBLISHABLE_KEY",
    envFile: ".env.local",
  },
  {
    framework: "Express",
    deps: { express: "4.21.0" },
    expectedKey: "CLERK_PUBLISHABLE_KEY",
    envFile: ".env.local",
  },
  {
    framework: "Astro",
    deps: { astro: "5.0.0" },
    expectedKey: "PUBLIC_CLERK_PUBLISHABLE_KEY",
    envFile: ".env",
  },
  {
    framework: "Expo",
    deps: { expo: "52.0.0" },
    expectedKey: "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
    envFile: ".env.local",
  },
  {
    framework: "Nuxt",
    deps: { nuxt: "3.0.0" },
    expectedKey: "NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
    expectedSecretKey: "NUXT_CLERK_SECRET_KEY",
    envFile: ".env",
  },
  {
    framework: "TanStack Start",
    deps: { "@tanstack/react-start": "1.0.0", react: "19.0.0" },
    expectedKey: "VITE_CLERK_PUBLISHABLE_KEY",
    envFile: ".env.local",
  },
  {
    framework: "React Router",
    deps: { "react-router": "7.0.0", react: "19.0.0" },
    expectedKey: "VITE_CLERK_PUBLISHABLE_KEY",
    envFile: ".env.local",
  },
  {
    framework: "Vue",
    deps: { vue: "3.0.0" },
    expectedKey: "VITE_CLERK_PUBLISHABLE_KEY",
    envFile: ".env.local",
  },
  {
    framework: "Fastify",
    deps: { fastify: "5.0.0" },
    expectedKey: "CLERK_PUBLISHABLE_KEY",
    envFile: ".env.local",
  },
  {
    framework: "No framework (fallback)",
    deps: { lodash: "4.0.0" },
    expectedKey: "CLERK_PUBLISHABLE_KEY",
    envFile: ".env.local",
  },
];

const ONBOARD_CASES = MODES.flatMap((mode) => FRAMEWORK_CASES.map((c) => ({ ...c, mode })));

test.each(ONBOARD_CASES)(
  "$framework ($mode)",
  async ({ mode, deps, devDeps, expectedKey, expectedSecretKey, envFile }) => {
    const pkg = {
      name: "test-project",
      dependencies: deps,
      ...(devDeps ? { devDependencies: devDeps } : {}),
    };
    await Bun.write(join(h.tempDir, "package.json"), JSON.stringify(pkg));

    const devInstance = getInstance(MOCK_APP, "development");

    http.mock({
      [`/applications/${MOCK_APP.application_id}`]: MOCK_APP,
    });

    await clerk("--mode", mode, "link", "--app", MOCK_APP.application_id);

    const config = await readConfig();
    expect(config.profiles["github.com/test/project"]).toBeDefined();
    expect(config.profiles["github.com/test/project"]!.appId).toBe(MOCK_APP.application_id);

    await clerk("--mode", mode, "env", "pull");

    const envContent = await Bun.file(join(h.tempDir, envFile)).text();
    const env = parseEnvFile(envContent, envFile);
    const secretKey = expectedSecretKey ?? "CLERK_SECRET_KEY";
    expect(env.get(expectedKey)).toBe(devInstance.publishable_key);
    expect(env.get(secretKey)).toBe(devInstance.secret_key);

    const plapiCalls = http.requests.filter((r) => r.url.includes("/applications/"));
    expect(plapiCalls.length).toBeGreaterThan(0);
  },
);

/**
 * A folder a signed-out `clerk init` set up: its claim token, and the app the token claims.
 */
const CLAIM_TOKEN_FILE = JSON.stringify({
  claimToken: "tok_init",
  createdAt: "2026-11-02T00:00:00.000Z",
});
const CLAIM_ROUTE = "/v1/platform/accountless_applications/claim";

async function writeClaimToken(content = CLAIM_TOKEN_FILE): Promise<void> {
  await Bun.write(join(h.tempDir, ".clerk", "keyless.json"), content);
}

test("the clerk link command itself claims the app a signed-out clerk init created", async () => {
  await writeClaimToken();
  http.mock({
    [CLAIM_ROUTE]: MOCK_APP,
    [`/applications/${MOCK_APP.application_id}`]: MOCK_APP,
  });

  const { stderr } = await clerk("--mode", "agent", "link");

  expect(stderr).toContain(`Claimed and linked application: \`${MOCK_APP.name}\``);
  const claim = http.requests.find((request) => request.url.includes(CLAIM_ROUTE));
  expect(JSON.parse(claim?.body ?? "{}")).toMatchObject({ token: "tok_init" });
  const config = await readConfig();
  expect(config.profiles["github.com/test/project"]?.appId).toBe(MOCK_APP.application_id);
  const env = parseEnvFile(await Bun.file(join(h.tempDir, ".env.local")).text(), ".env.local");
  expect(env.get("CLERK_SECRET_KEY")).toBe(getInstance(MOCK_APP, "development").secret_key);
  expect(await Bun.file(join(h.tempDir, ".clerk", "keyless.json")).exists()).toBe(false);
});

test.each([
  ["no token file", null],
  ["a malformed token file", JSON.stringify({ unexpected: true })],
])("the clerk link command with %s doesn't claim and follows today's flow", async (_, content) => {
  if (content !== null) await writeClaimToken(content);
  await Bun.write(
    join(h.tempDir, ".env"),
    `CLERK_PUBLISHABLE_KEY=${getInstance(MOCK_APP_B, "development").publishable_key}\n`,
  );
  // Autolink lists the account's applications; none holds the folder's key.
  http.mock({ "/v1/platform/applications": [MOCK_APP] });

  const result = await clerk.raw("--mode", "agent", "link");

  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain("Cannot select an application in agent mode");
  expect(http.requests.some((request) => request.url.includes(CLAIM_ROUTE))).toBe(false);
});

// Only these commands check the folder's keys after a claim; `clerk init`, `clerk migrate`
// and `clerk doctor` sign in without the check.
test.each([[["auth", "login"]], [["login"]], [["auth", "signin"]]])(
  "`clerk %p` signs in with the claim key check on",
  async (args) => {
    await writeClaimToken();
    await Bun.write(join(h.tempDir, ".env.local"), "CLERK_PUBLISHABLE_KEY=pk_test_other\n");
    http.mock({
      "/oauth/token": {
        access_token: "fresh_token",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "fresh_refresh",
      },
      "/oauth/userinfo": { sub: "user_123", email: "test@example.com" },
      [CLAIM_ROUTE]: MOCK_APP,
      "/v1/platform/applications": [MOCK_APP],
    });

    const { stderr } = await clerk(...args);

    expect(stderr).toContain(
      "but .env.local holds a publishable key for a different application, so this folder wasn't linked",
    );
    expect((await readConfig()).profiles).toStrictEqual({});
  },
);
