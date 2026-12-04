import { test, expect, describe } from "bun:test";
import { lookupFramework, isNpmFramework, FRAMEWORK_NAMES } from "./framework.ts";

describe("native framework lookup", () => {
  test.each(["ios", "android"])("lookupFramework resolves %s", (name) => {
    expect(lookupFramework(name)!.dep).toBe(name);
  });

  test.each(["ios", "android"])("FRAMEWORK_NAMES includes %s", (name) => {
    expect(FRAMEWORK_NAMES).toContain(name);
  });

  test("isNpmFramework distinguishes ecosystems", () => {
    expect(isNpmFramework(lookupFramework("next")!)).toBe(true);
    expect(isNpmFramework(lookupFramework("ios")!)).toBe(false);
    expect(isNpmFramework(lookupFramework("android")!)).toBe(false);
  });
});
