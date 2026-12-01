import { describe, expect, test, vi } from "vitest";
import { requireEnvOrFlag, getDarwinTargets, isTransientTimestampError } from "./sign-macos.ts";

describe("isTransientTimestampError", () => {
  test("matches codesign's missing-timestamp failure", () => {
    expect(
      isTransientTimestampError(
        "dist/artifacts/darwin-arm64/clerk: A timestamp was expected but was not found.",
      ),
    ).toBe(true);
  });

  test("matches the timestamp-service-unavailable failure", () => {
    expect(isTransientTimestampError("clerk: The timestamp service is not available.")).toBe(true);
  });

  test("does not match unrelated signing failures", () => {
    expect(
      isTransientTimestampError(
        "Developer ID Application: Clerk: no identity found\nclerk: errSecInternalComponent",
      ),
    ).toBe(false);
  });
});

describe("requireEnvOrFlag", () => {
  test("returns flag value when provided", () => {
    expect(requireEnvOrFlag("flag-value", "__TEST_SIGN_VAR", "test-flag", {})).toBe("flag-value");
  });

  test("falls back to env var when flag is undefined", () => {
    const env = { __TEST_SIGN_VAR: "env-value" };
    expect(requireEnvOrFlag(undefined, "__TEST_SIGN_VAR", "test-flag", env)).toBe("env-value");
  });

  test("reads process.env when no env is passed", () => {
    vi.stubEnv("__TEST_SIGN_VAR", "process-env-value");
    expect(requireEnvOrFlag(undefined, "__TEST_SIGN_VAR", "test-flag")).toBe("process-env-value");
  });

  test("prefers flag value over env var", () => {
    const env = { __TEST_SIGN_VAR: "env-value" };
    expect(requireEnvOrFlag("flag-value", "__TEST_SIGN_VAR", "test-flag", env)).toBe("flag-value");
  });

  test("throws when neither flag nor env var is provided", () => {
    expect(() => requireEnvOrFlag(undefined, "__TEST_SIGN_VAR", "test-flag", {})).toThrow(
      "Missing test-flag: pass --test-flag or set __TEST_SIGN_VAR",
    );
  });
});

describe("getDarwinTargets", () => {
  test("returns all darwin targets when no filter is provided", () => {
    const result = getDarwinTargets();
    expect(result.length).toBe(2);
    expect(result.map((t) => t.name)).toEqual(["darwin-arm64", "darwin-x64"]);
  });

  test("filters to darwin-arm64 when specified", () => {
    const result = getDarwinTargets("darwin-arm64");
    expect(result.length).toBe(1);
    expect(result[0]!.name).toBe("darwin-arm64");
  });

  test("filters to darwin-x64 when specified", () => {
    const result = getDarwinTargets("darwin-x64");
    expect(result.length).toBe(1);
    expect(result[0]!.name).toBe("darwin-x64");
  });

  test("throws for an invalid target", () => {
    expect(() => getDarwinTargets("linux-x64")).toThrow("Unknown darwin target: linux-x64");
  });

  test("throws for a completely unknown target", () => {
    expect(() => getDarwinTargets("freebsd-arm64")).toThrow("Unknown darwin target: freebsd-arm64");
  });
});
