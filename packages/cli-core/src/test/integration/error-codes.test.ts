/**
 * Structured error codes in agent mode
 * Agents receive JSON errors on stderr with machine-readable codes.
 */

import { expect, test, vi } from "vitest";
import { useIntegrationTestHarness, clerk, mockState } from "./lib/harness.ts";

useIntegrationTestHarness();

function parseJsonError(stderr: string): { code: string; message: string; docsUrl?: string } {
  const parsed = JSON.parse(stderr);
  return parsed.error;
}

test("not_linked error includes code in agent mode", async () => {
  const result = await clerk.raw("--mode", "agent", "env", "pull");
  expect(result.exitCode).toBe(1);
  const error = parseJsonError(result.stderr);
  expect(error.code).toBe("not_linked");
  expect(error.message).toContain("No Clerk project linked");
});

test("auth_required error includes code in agent mode", async () => {
  vi.stubEnv("CLERK_PLATFORM_API_KEY", undefined);
  mockState.storedToken = null;
  const result = await clerk.raw("--mode", "agent", "env", "pull", "--app", "app_test");
  expect(result.exitCode).toBe(1);
  const error = parseJsonError(result.stderr);
  expect(error.code).toBe("auth_required");
  expect(error.docsUrl).toBeDefined();
});

test("invalid_key_format error includes code in agent mode", async () => {
  vi.stubEnv("CLERK_PLATFORM_API_KEY", "sk_wrong_prefix");
  const result = await clerk.raw("--mode", "agent", "env", "pull", "--app", "app_test");
  expect(result.exitCode).toBe(1);
  const error = parseJsonError(result.stderr);
  expect(error.code).toBe("invalid_key_format");
  expect(error.message).toContain("Expected a Platform API key");
});

test("usage_error code for invalid mode flag", async () => {
  // The invalid flag is rejected before it could apply, so agent mode comes from the env.
  vi.stubEnv("CLERK_MODE", "agent");
  const result = await clerk.raw("--mode", "banana", "env", "pull");
  expect(result.exitCode).toBe(2);
  const error = parseJsonError(result.stderr);
  expect(error.code).toBe("usage_error");
});

test.each([
  [["--file", "--verbose"], "option '--file <path>' argument missing"],
  [["--file", "--verbose", "--instance", "dev"], "too many arguments for 'pull'"],
])("a root flag right after --file is not taken as its value: %j", async (args, message) => {
  const result = await clerk.raw("env", "pull", ...args);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(message);
});

test("human mode still shows plain text errors (no JSON)", async () => {
  const result = await clerk.raw("--mode", "human", "env", "pull");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("error:");
  expect(result.stderr).not.toContain('"code"');
});
