import { test, expect, describe, afterEach, beforeEach, mock } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetUserAgentCache, loggedFetch, markMigrateRequests } from "./fetch.ts";
import { _resetInterruptState, abortInFlight, beginInterrupt, interruptSignal } from "./signals.ts";
import { _setConfigDir, markTelemetryNoticeShown, readConfig, writeConfig } from "./config.ts";

const originalFetch = globalThis.fetch;

describe("loggedFetch", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("sets a Clerk-CLI User-Agent on outbound requests", async () => {
    globalThis.fetch = mock(
      async () => new Response("ok", { status: 200 }),
    ) as unknown as typeof fetch;
    await loggedFetch("https://example.test/x", { tag: "test" });
    const [, init] = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]!;
    expect(init.headers.get("User-Agent")).toMatch(/^Clerk-CLI\//);
  });

  test("preserves a caller-provided User-Agent", async () => {
    globalThis.fetch = mock(
      async () => new Response("ok", { status: 200 }),
    ) as unknown as typeof fetch;
    await loggedFetch("https://example.test/x", {
      tag: "test",
      headers: { "User-Agent": "Custom/1.0" },
    });
    const [, init] = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]!;
    expect(init.headers.get("User-Agent")).toBe("Custom/1.0");
  });

  test("preserves other caller-provided headers", async () => {
    globalThis.fetch = mock(
      async () => new Response("ok", { status: 200 }),
    ) as unknown as typeof fetch;
    await loggedFetch("https://example.test/x", {
      tag: "test",
      headers: { Authorization: "Bearer abc" },
    });
    const [, init] = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]!;
    expect(init.headers.get("Authorization")).toBe("Bearer abc");
    expect(init.headers.get("User-Agent")).toMatch(/^Clerk-CLI\//);
  });
});

describe("AIAgent and migrate segments honor the telemetry opt-out", () => {
  let configDir: string;
  let originalClaudecode: string | undefined;
  let originalCi: string | undefined;

  async function sentUserAgent(tag = "bapi"): Promise<string> {
    globalThis.fetch = mock(
      async () => new Response("ok", { status: 200 }),
    ) as unknown as typeof fetch;
    await loggedFetch("https://example.test/x", { tag });
    const [, init] = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]!;
    return init.headers.get("User-Agent")!;
  }

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), "clerk-fetch-test-"));
    _setConfigDir(configDir);
    _resetUserAgentCache();
    originalClaudecode = process.env.CLAUDECODE;
    originalCi = process.env.CI;
    process.env.CLAUDECODE = "1";
    delete process.env.CI;
    delete process.env.CLERK_TELEMETRY_DISABLED;
    delete process.env.DO_NOT_TRACK;
    // These run as a dev build; this variable lifts the guard, as for telemetry itself.
    process.env.CLERK_TELEMETRY_URL = "https://telemetry.example.test";
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    _setConfigDir(undefined);
    _resetUserAgentCache();
    if (originalClaudecode === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = originalClaudecode;
    if (originalCi === undefined) delete process.env.CI;
    else process.env.CI = originalCi;
    delete process.env.CLERK_TELEMETRY_DISABLED;
    delete process.env.DO_NOT_TRACK;
    delete process.env.CLERK_TELEMETRY_URL;
    await rm(configDir, { recursive: true, force: true });
  });

  test("segment present once the disclosure notice has been shown", async () => {
    await markTelemetryNoticeShown();
    expect(await sentUserAgent()).toContain("AIAgent/claude_code");
  });

  test("segment omitted before the disclosure notice has been shown", async () => {
    expect(await sentUserAgent()).not.toContain("AIAgent/");
  });

  test("segment present in CI even before the notice (CI is exempt from the grace)", async () => {
    process.env.CI = "1";
    expect(await sentUserAgent()).toContain("AIAgent/claude_code");
  });

  test("segment omitted under an env opt-out", async () => {
    await markTelemetryNoticeShown();
    process.env.DO_NOT_TRACK = "yes";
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
    process.env.CI = "1";
    delete process.env.CLERK_TELEMETRY_URL;
    markMigrateRequests();
    const userAgent = await sentUserAgent();
    expect(userAgent).not.toContain("AIAgent/");
    expect(userAgent).not.toContain("migrate");
  });
});

describe("loggedFetch interrupt signal", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    // These cases abort the shared controller. Without a reset the signal stays
    // aborted for the rest of the file and every later request gets a
    // pre-cancelled one, which fails in confusing, order-dependent ways.
    _resetInterruptState();
  });

  /** The signal `loggedFetch` actually handed to fetch. */
  async function signalPassedTo(options: Parameters<typeof loggedFetch>[1]): Promise<AbortSignal> {
    globalThis.fetch = mock(
      async () => new Response("ok", { status: 200 }),
    ) as unknown as typeof fetch;
    await loggedFetch("https://example.test/x", options);
    const [, init] = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0]!;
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
