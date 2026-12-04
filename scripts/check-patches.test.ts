// This file contains two categories of tests:
// 1. Real-repo test: runs checkPatches against the actual repo state.
// 2. Isolated fixture tests: spin up temp directories to exercise specific
//    failure modes without touching the real repo.

import { describe, expect, test } from "vitest";
import { resolve } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { checkPatches } from "./check-patches.ts";

const repoRoot = resolve(import.meta.dirname, "..");

// Real-repo happy path: verifies the current repo state end-to-end.
test("checkPatches: real repo state has zero failures", async () => {
  const result = await checkPatches({ repoRoot });
  expect(result.failures).toEqual([]);
  expect(result.patchesChecked).toBeGreaterThan(0);
});

// Isolated fixture tests: construct a temp repoRoot with fake package.json,
// patches/, and node_modules/ trees, then assert specific failure modes.
describe("isolated fixture tests", () => {
  // The unit setup gives each file its own TMPDIR and removes it afterwards.
  function makeTempRepo(): string {
    return mkdtempSync(resolve(tmpdir(), "check-patches-"));
  }

  /** Declares fake-pkg@1.0.0 as patched by patches/fake-pkg@1.0.0.patch, holding `patch`. */
  function declareFakePkgPatch(root: string, patch: string): void {
    writeFileSync(
      resolve(root, "package.json"),
      JSON.stringify({
        name: "fixture",
        patchedDependencies: {
          "fake-pkg@1.0.0": "patches/fake-pkg@1.0.0.patch",
        },
      }),
    );
    mkdirSync(resolve(root, "patches"));
    writeFileSync(resolve(root, "patches", "fake-pkg@1.0.0.patch"), patch);
  }

  /** Installs fake-pkg at `version` under node_modules and returns its directory. */
  function installFakePkg(root: string, version: string): string {
    const dir = resolve(root, "node_modules", "fake-pkg");
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, "package.json"), JSON.stringify({ name: "fake-pkg", version }));
    return dir;
  }

  test("reports drift when declared version mismatches installed version", async () => {
    const root = makeTempRepo();

    declareFakePkgPatch(root, "");
    installFakePkg(root, "1.0.1");

    const result = await checkPatches({ repoRoot: root });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain("fake-pkg");
    expect(result.failures[0]).toContain("1.0.0");
    expect(result.failures[0]).toContain("1.0.1");
    // A failed check does not count as a verified patch, so patchesChecked is 0.
    expect(result.patchesChecked).toBe(0);
  });

  test("reports orphan when patches/*.patch is not referenced", async () => {
    const root = makeTempRepo();

    // No patchedDependencies declared
    writeFileSync(
      resolve(root, "package.json"),
      JSON.stringify({ name: "fixture", patchedDependencies: {} }),
    );

    // Stale orphan patch file on disk
    mkdirSync(resolve(root, "patches"));
    writeFileSync(resolve(root, "patches", "stale.patch"), "");

    const result = await checkPatches({ repoRoot: root });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain("stale.patch");
    expect(result.failures[0]).toContain("orphaned");
    expect(result.patchesChecked).toBe(0);
  });

  test("reports failure when patch hunks are not currently applied", async () => {
    const root = makeTempRepo();

    // A minimal real unified diff: one hunk, one file, single-line change.
    // The patch transforms "old line\n" into "new line\n".
    // We will populate node_modules/fake-pkg/foo.txt with "old line\n",
    // which means the patch is NOT currently applied. Check 4 should fire.
    const patchContents = [
      "diff --git a/foo.txt b/foo.txt",
      "--- a/foo.txt",
      "+++ b/foo.txt",
      "@@ -1 +1 @@",
      "-old line",
      "+new line",
      "",
    ].join("\n");

    declareFakePkgPatch(root, patchContents);
    const pkgDir = installFakePkg(root, "1.0.0");
    // foo.txt is in the unpatched state, so the patch is not currently applied.
    writeFileSync(resolve(pkgDir, "foo.txt"), "old line\n");

    const result = await checkPatches({ repoRoot: root });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain("fake-pkg");
    expect(result.failures[0]).toContain("not currently applied");
    expect(result.patchesChecked).toBe(0);
  });
});
