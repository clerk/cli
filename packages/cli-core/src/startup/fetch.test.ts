import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetUserAgentCache, loggedFetch, markMigrateRequests } from "./fetch.ts";
import { _resetInterruptState, abortInFlight, beginInterrupt, interruptSignal } from "./signals.ts";
import { markTelemetryNoticeShown, readConfig, writeConfig } from "./config.ts";

/**
 * Answers every request with 200 and returns a reader for the init the first
 * one was sent with. `loggedFetch` calls the global `fetch`, so the stub goes
 * there; the config undoes it after each test.
 */
function stubFetch(): () => RequestInit & { headers: Headers } {
  const fetch = vi.fn(
    async (_url: URL | string, _init?: RequestInit) => new Response("ok", { status: 200 }),
  );
  vi.stubGlobal("fetch", fetch);
  return () => fetch.mock.calls[0]![1] as RequestInit & { headers: Headers };
}

describe("loggedFetch", () => {
  test("sets a Clerk-CLI User-Agent on outbound requests", async () => {
    const sent = stubFetch();
    await loggedFetch("https://example.test/x", { tag: "test" });
    const init = sent();
    expect(init.headers.get("User-Agent")).toMatch(/^Clerk-CLI\//);
  });

  test("preserves a caller-provided User-Agent", async () => {
    const sent = stubFetch();
    await loggedFetch("https://example.test/x", {
      tag: "test",
      headers: { "User-Agent": "Custom/1.0" },
    });
    const init = sent();
    expect(init.headers.get("User-Agent")).toBe("Custom/1.0");
  });

  test("preserves other caller-provided headers", async () => {
    const sent = stubFetch();
    await loggedFetch("https://example.test/x", {
      tag: "test",
      headers: { Authorization: "Bearer abc" },
    });
    const init = sent();
    expect(init.headers.get("Authorization")).toBe("Bearer abc");
    expect(init.headers.get("User-Agent")).toMatch(/^Clerk-CLI\//);
  });
});

describe("AIAgent and migrate segments honor the telemetry opt-out", () => {
  async function sentUserAgent(tag = "bapi"): Promise<string> {
    const sent = stubFetch();
    await loggedFetch("https://example.test/x", { tag });
    const init = sent();
    return init.headers.get("User-Agent")!;
  }

  beforeEach(async () => {
    vi.stubEnv("CLERK_CONFIG_DIR", await mkdtemp(join(tmpdir(), "clerk-fetch-test-")));
    _resetUserAgentCache();
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CI", undefined);
    vi.stubEnv("CLERK_TELEMETRY_DISABLED", undefined);
    vi.stubEnv("DO_NOT_TRACK", undefined);
    // These run as a dev build; this variable lifts the guard, as for telemetry itself.
    vi.stubEnv("CLERK_TELEMETRY_URL", "https://telemetry.example.test");
  });

  test("segment present once the disclosure notice has been shown", async () => {
    await markTelemetryNoticeShown();
    expect(await sentUserAgent()).toContain("AIAgent/claude_code");
  });

  test("segment omitted before the disclosure notice has been shown", async () => {
    expect(await sentUserAgent()).not.toContain("AIAgent/");
  });

  test("segment present in CI even before the notice (CI is exempt from the grace)", async () => {
    vi.stubEnv("CI", "1");
    expect(await sentUserAgent()).toContain("AIAgent/claude_code");
  });

  test("segment omitted under an env opt-out", async () => {
    await markTelemetryNoticeShown();
    vi.stubEnv("DO_NOT_TRACK", "yes");
    expect(await sentUserAgent()).not.toContain("AIAgent/");
  });

  test("segment omitted after clerk telemetry disable", async () => {
    await markTelemetryNoticeShown();
    await writeConfig({ ...(await readConfig()), telemetryDisabled: true });
    expect(await sentUserAgent()).not.toContain("AIAgent/");
  });

  // Marks `clerk migrate`'s Backend API requests, under the same opt-outs.
  test("migrate segment present once clerk migrate marks its requests", async () => {
    await markTelemetryNoticeShown();
    markMigrateRequests();
    expect(await sentUserAgent()).toContain("; migrate)");
  });

  // Only Clerk's Backend API logs count migrations; other hosts never learn of one.
  test("migrate segment omitted from a request that isn't to the Backend API", async () => {
    await markTelemetryNoticeShown();
    markMigrateRequests();
    expect(await sentUserAgent("update-check")).not.toContain("migrate");
  });

  test("migrate segment omitted when nothing marks the requests", async () => {
    await markTelemetryNoticeShown();
    expect(await sentUserAgent()).not.toContain("migrate");
  });

  test("migrate segment omitted under an opt-out", async () => {
    await markTelemetryNoticeShown();
    await writeConfig({ ...(await readConfig()), telemetryDisabled: true });
    markMigrateRequests();
    expect(await sentUserAgent()).not.toContain("migrate");
  });

  test("migrate segment omitted before the disclosure notice has been shown", async () => {
    markMigrateRequests();
    expect(await sentUserAgent()).not.toContain("migrate");
  });

  // Our own testing with dev builds must not count as usage, as with the events.
  test("both segments omitted from a dev build, even in CI", async () => {
    await markTelemetryNoticeShown();
    vi.stubEnv("CI", "1");
    vi.stubEnv("CLERK_TELEMETRY_URL", undefined);
    markMigrateRequests();
    const userAgent = await sentUserAgent();
    expect(userAgent).not.toContain("AIAgent/");
    expect(userAgent).not.toContain("migrate");
  });
});

describe("loggedFetch interrupt signal", () => {
  afterEach(() => {
    // These cases abort the shared controller. Without a reset the signal stays
    // aborted for the rest of the file and every later request gets a
    // pre-cancelled one, which fails in confusing, order-dependent ways.
    _resetInterruptState();
  });

  /** The signal `loggedFetch` actually handed to fetch. */
  async function signalPassedTo(options: Parameters<typeof loggedFetch>[1]): Promise<AbortSignal> {
    const sent = stubFetch();
    await loggedFetch("https://example.test/x", options);
    const init = sent();
    return init.signal as AbortSignal;
  }

  test("requests carry the interrupt signal itself, not just some signal", async () => {
    // Identity, not shape: asserting `instanceof AbortSignal` would still pass
    // if the wiring were swapped for an unrelated controller, silently ending
    // Ctrl-C cancellation of in-flight HTTP.
    expect(await signalPassedTo({ tag: "test" })).toBe(interruptSignal());
  });

  test("an interrupt aborts the request", async () => {
    const signal = await signalPassedTo({ tag: "test" });
    expect(signal.aborted).toBe(false);
    beginInterrupt();
    abortInFlight();
    expect(signal.aborted).toBe(true);
  });

  test("a caller's own signal still aborts the request", async () => {
    const own = new AbortController();
    const signal = await signalPassedTo({ tag: "test", signal: own.signal });
    own.abort();
    // Composed with the interrupt signal rather than replaced by it, so a
    // caller's timeout keeps working.
    expect(signal.aborted).toBe(true);
  });

  test("an interrupt aborts a request that brought its own signal", async () => {
    const own = new AbortController();
    const signal = await signalPassedTo({ tag: "test", signal: own.signal });
    expect(signal.aborted).toBe(false);
    beginInterrupt();
    abortInFlight();
    expect(signal.aborted).toBe(true);
  });

  test("ignoreInterrupt keeps the caller's signal untouched", async () => {
    const own = new AbortController();
    const signal = await signalPassedTo({
      tag: "test",
      signal: own.signal,
      ignoreInterrupt: true,
    });
    expect(signal).toBe(own.signal);
  });

  test("ignoreInterrupt with no caller signal sends none at all", async () => {
    // This is the shutdown telemetry flush: it runs after Ctrl-C has aborted
    // everything and must still be able to report that interrupt.
    const signal = await signalPassedTo({ tag: "test", ignoreInterrupt: true });
    expect(signal).toBeUndefined();
  });
});
