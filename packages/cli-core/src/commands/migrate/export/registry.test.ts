import { describe, expect, it } from "vitest";
import { sourceKeys } from "../sources/registry.ts";
import { programs } from "./picker.ts";
import { exportPlatformKeys, exportPlatforms, getExportPlatform } from "./registry.ts";

describe("export registry", () => {
  it("registers every source platform", () => {
    expect(exportPlatformKeys()).toEqual([
      "clerk",
      "auth0",
      "supabase",
      "authjs",
      "firebase",
      "betterauth",
      "workos",
    ]);
  });

  it.each([...exportPlatforms])("$key carries a label and description", (entry) => {
    expect(entry.label.length).toBeGreaterThan(0);
    expect(entry.description.length).toBeGreaterThan(0);
  });

  // The picker, the docs and the "what next" line all read this, so a typo
  // would send someone to a transformer that does not exist.
  it.each([...exportPlatforms])("$key names a real transformer", (entry) => {
    expect(sourceKeys()).toContain(entry.sourceKey);
  });

  it.each([...exportPlatforms])("$key has something to run", (entry) => {
    expect(typeof programs[entry.key as keyof typeof programs]).toBe("function");
  });

  it("looks a platform up by key", () => {
    expect(getExportPlatform("auth0")?.label).toBe("Auth0");
  });

  it("returns nothing for a platform that is not registered", () => {
    expect(getExportPlatform("okta")).toBeUndefined();
  });
});
