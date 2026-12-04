import { test, expect, describe } from "bun:test";
import { parseClaimToken } from "./keyless.ts";

describe("parseClaimToken", () => {
  test("extracts token from relative claim URL", () => {
    expect(parseClaimToken("/apps/claim?token=abc123&framework=nextjs")).toBe("abc123");
  });

  test("extracts token from full URL", () => {
    expect(parseClaimToken("https://dashboard.clerk.com/apps/claim?token=xyz789")).toBe("xyz789");
  });

  test("throws when no token param exists", () => {
    expect(() => parseClaimToken("/apps/claim?framework=nextjs")).toThrow("No token parameter");
  });

  test("throws on empty string", () => {
    expect(() => parseClaimToken("")).toThrow();
  });
});
