import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import { forceMode } from "../test/lib/effect.ts";
import {
  inferChannelFromVersion,
  getUpdateChannel,
  compareSemver,
  shouldCheckForUpdates,
  fetchLatestVersion,
} from "./update-check.ts";
import { ERROR_CODE, EXIT_CODE } from "./errors.ts";

// ── inferChannelFromVersion ───────────────────────────────────────────────────

describe("inferChannelFromVersion", () => {
  it("extracts canary channel from canary version", () => {
    expect(inferChannelFromVersion("0.0.2-canary.v20260409211526")).toBe("canary");
  });

  it("returns latest for stable version with no pre-release", () => {
    expect(inferChannelFromVersion("0.8.3")).toBe("latest");
  });

  it("returns dev for dev version", () => {
    expect(inferChannelFromVersion("0.0.0-dev")).toBe("dev");
  });

  it("extracts alpha channel", () => {
    expect(inferChannelFromVersion("1.0.0-alpha.1")).toBe("alpha");
  });

  it("extracts bare pre-release label without dot metadata", () => {
    expect(inferChannelFromVersion("1.0.0-beta")).toBe("beta");
  });

  it("extracts rc channel", () => {
    expect(inferChannelFromVersion("2.0.0-rc.3")).toBe("rc");
  });

  it("returns latest for empty string", () => {
    expect(inferChannelFromVersion("")).toBe("latest");
  });
});

// ── getUpdateChannel ──────────────────────────────────────────────────────────

describe("getUpdateChannel", () => {
  it("returns env var when set to canary", () => {
    vi.stubEnv("CLERK_UPDATE_CHANNEL", "canary");
    expect(getUpdateChannel()).toBe("canary");
  });

  it("returns env var when set to latest", () => {
    vi.stubEnv("CLERK_UPDATE_CHANNEL", "latest");
    expect(getUpdateChannel()).toBe("latest");
  });

  it("returns env var when set to arbitrary channel", () => {
    vi.stubEnv("CLERK_UPDATE_CHANNEL", "beta");
    expect(getUpdateChannel()).toBe("beta");
  });

  it("falls through to version inference when env var is empty string", () => {
    vi.stubEnv("CLERK_UPDATE_CHANNEL", "");
    // CLI_VERSION is undefined in tests, so CURRENT_VERSION is a
    // checkout-derived dev version ("<base>-dev[.<date>.<sha>]"), whose first
    // prerelease identifier — and therefore inferred channel — is "dev"
    expect(getUpdateChannel()).toBe("dev");
  });

  it("falls through to version inference when env var is unset", () => {
    vi.stubEnv("CLERK_UPDATE_CHANNEL", undefined);
    // CLI_VERSION is undefined in tests → "<base>-dev.…" → "dev"
    expect(getUpdateChannel()).toBe("dev");
  });
});

// ── compareSemver ─────────────────────────────────────────────────────────────

describe("compareSemver", () => {
  it("stable 0.8.3 > canary 0.0.2-canary (different minor)", () => {
    expect(compareSemver("0.8.3", "0.0.2-canary.v20260409211526")).toBeGreaterThan(0);
  });

  it("canary 0.0.2-canary < stable 0.8.3", () => {
    expect(compareSemver("0.0.2-canary.v20260409211526", "0.8.3")).toBeLessThan(0);
  });

  it("newer canary timestamp > older canary timestamp", () => {
    expect(
      compareSemver("0.0.2-canary.v20260410000000", "0.0.2-canary.v20260409211526"),
    ).toBeGreaterThan(0);
  });

  it("same canary version equals itself", () => {
    expect(compareSemver("0.0.2-canary.v20260409211526", "0.0.2-canary.v20260409211526")).toBe(0);
  });

  it("canary pre-release < its own stable base version", () => {
    expect(compareSemver("0.0.2-canary.v20260409211526", "0.0.2")).toBeLessThan(0);
  });

  it("stable > pre-release at same base", () => {
    expect(compareSemver("1.0.0", "1.0.0-alpha")).toBeGreaterThan(0);
  });

  it("pre-release < stable at same base", () => {
    expect(compareSemver("1.0.0-alpha", "1.0.0")).toBeLessThan(0);
  });

  it("higher patch wins", () => {
    expect(compareSemver("1.2.4", "1.2.3")).toBeGreaterThan(0);
  });

  it("higher major wins", () => {
    expect(compareSemver("2.0.0", "1.9.9")).toBeGreaterThan(0);
  });

  it("equal versions return 0", () => {
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
  });
});

// ── shouldCheckForUpdates ─────────────────────────────────────────────────────

describe("shouldCheckForUpdates", () => {
  /** A human run outside CI that has not opted out of the check. */
  const unguarded = Effect.gen(function* () {
    yield* forceMode("human");
    vi.stubEnv("CI", undefined);
    vi.stubEnv("NO_UPDATE_NOTIFIER", undefined);
    vi.stubEnv("CLERK_NO_UPDATE_CHECK", undefined);
  });

  it.effect("returns false in agent mode", () =>
    Effect.gen(function* () {
      yield* unguarded;
      yield* forceMode("agent");
      expect(shouldCheckForUpdates(false)).toBe(false);
    }),
  );

  it.effect("returns false for a dev build", () =>
    Effect.gen(function* () {
      yield* unguarded;
      expect(shouldCheckForUpdates(true)).toBe(false);
    }),
  );

  it.effect.each(["CI", "NO_UPDATE_NOTIFIER", "CLERK_NO_UPDATE_CHECK"])(
    "returns false when %s is set",
    (key) =>
      Effect.gen(function* () {
        yield* unguarded;
        vi.stubEnv(key, "1");
        expect(shouldCheckForUpdates(false)).toBe(false);
      }),
  );

  // The channel no longer feeds this guard; a stable and a canary build get
  // the same answer.
  it.effect.each(["stable", "canary"])("returns true for %s version with no guards", () =>
    Effect.gen(function* () {
      yield* unguarded;
      expect(shouldCheckForUpdates(false)).toBe(true);
    }),
  );
});

// ── fetchLatestVersion ────────────────────────────────────────────────────────

describe("fetchLatestVersion", () => {
  /** The npm registry answering every request with `body`. The config undoes the stub after each test. */
  function mockRegistry(body: unknown, status = 200) {
    vi.stubGlobal("fetch", async () => Response.json(body, { status }));
  }

  it("returns the version published under the requested channel", async () => {
    mockRegistry({ "dist-tags": { latest: "3.2.0", canary: "3.3.0-canary.1" } });

    await expect(fetchLatestVersion("canary")).resolves.toBe("3.3.0-canary.1");
  });

  // A channel that does not exist is bad input, not a broken network — telling
  // the two apart is what stops an agent retrying a permanent failure.
  it("a missing dist-tag is a usage error, not an unreachable registry", async () => {
    mockRegistry({ "dist-tags": { latest: "3.2.0" } });

    await expect(fetchLatestVersion("typo")).rejects.toMatchObject({
      code: ERROR_CODE.USAGE_ERROR,
      exitCode: EXIT_CODE.USAGE,
    });
  });

  // The shape guard only checks that dist-tags is an object — a tag whose
  // value is not a version string must not escape as one.
  it("a non-string dist-tag value is an update failure, not a version", async () => {
    mockRegistry({ "dist-tags": { latest: 42 } });

    await expect(fetchLatestVersion("latest")).rejects.toMatchObject({
      code: ERROR_CODE.UPDATE_FAILED,
    });
  });

  it("a malformed registry response is an update failure", async () => {
    mockRegistry({ nope: true });

    await expect(fetchLatestVersion("latest")).rejects.toMatchObject({
      code: ERROR_CODE.UPDATE_FAILED,
    });
  });

  it("a non-ok registry response is an update failure", async () => {
    mockRegistry({}, 503);

    await expect(fetchLatestVersion("latest")).rejects.toMatchObject({
      code: ERROR_CODE.UPDATE_FAILED,
    });
  });

  // Transport failures stay untyped so the caller can label them unreachable.
  it("a transport failure carries no error code", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("ECONNREFUSED");
    });

    const error = await fetchLatestVersion("latest").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBeUndefined();
  });
});
