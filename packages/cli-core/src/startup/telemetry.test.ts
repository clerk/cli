import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { afterEach, beforeEach, test, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getTelemetryDisabled,
  getTelemetryNoticeShown,
  markTelemetryNoticeShown,
  readConfig,
  setProfile,
  writeConfig,
} from "./config.ts";
import {
  declareSoftExitError,
  declareSoftExitOutcome,
  finalizeAndSendTelemetry,
  getTelemetryStatus,
  showTelemetryNoticeOnce,
  setTelemetryPauseStep,
  setTelemetryDomainComponents,
  setTelemetryMigrateSource,
  setTelemetryOAuthComplete,
  setTelemetryStage,
  setTelemetryTarget,
  startCommandTelemetry,
  telemetryEnabled,
  telemetryResultForError,
  telemetryResultForSoftExit,
  type TelemetryCommand,
  type TelemetryResult,
} from "./telemetry.ts";
import { CliError, ERROR_CODE, EXIT_CODE, UserAbortError } from "./errors.ts";
import { apiFailure, CommandFailure, failureOfThrown } from "./failure.ts";
import { abortInFlight, beginInterrupt, _resetInterruptState } from "./signals.ts";
import { captureLog, captureTelemetry, forceMode, withLogLevel } from "../test/lib/effect.ts";
import { fakeTelemetryCommand } from "../test/lib/stubs.ts";

// Counts the config reads two tests pin, passing every call through to the
// real module: `vi.spyOn` cannot patch an ESM namespace export.
vi.mock(import("./config.ts"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getTelemetryDisabled: vi.fn(actual.getTelemetryDisabled),
    getTelemetryNoticeShown: vi.fn(actual.getTelemetryNoticeShown),
  };
});

// A fresh config dir per test (machine uuid, notice flag), inside the file's
// sandbox temp dir. The config undoes every `vi.stubEnv` and `vi.stubGlobal`
// after each test.
beforeEach(async () => {
  vi.stubEnv("CLERK_CONFIG_DIR", await mkdtemp(join(tmpdir(), "clerk-telemetry-test-")));
});

/**
 * Clears the telemetry env, so a pre-set CLERK_TELEMETRY_DISABLED, DO_NOT_TRACK
 * or CLERK_TELEMETRY_URL in the shell can't decide whether telemetry is on.
 */
function clearTelemetryEnv(): void {
  vi.stubEnv("CLERK_TELEMETRY_URL", undefined);
  vi.stubEnv("CLERK_TELEMETRY_DISABLED", undefined);
  vi.stubEnv("DO_NOT_TRACK", undefined);
}

describe("telemetryEnabled", () => {
  const RELEASE_BUILD = false;

  test("enabled for release builds by default", () => {
    expect(telemetryEnabled({}, RELEASE_BUILD)).toBe(true);
  });

  // Any non-empty value except an explicit "0"/"false" opts out.
  test.each([
    [{ CLERK_TELEMETRY_DISABLED: "1" }],
    [{ CLERK_TELEMETRY_DISABLED: "true" }],
    [{ CLERK_TELEMETRY_DISABLED: "yes" }],
    [{ CLERK_TELEMETRY_DISABLED: "anything" }],
    [{ DO_NOT_TRACK: "1" }],
    [{ DO_NOT_TRACK: "TRUE" }],
    [{ DO_NOT_TRACK: "on" }],
  ])("opt-out env %o disables", (env) => {
    expect(telemetryEnabled(env, RELEASE_BUILD)).toBe(false);
  });

  test.each([
    [{ CLERK_TELEMETRY_DISABLED: "0" }],
    [{ CLERK_TELEMETRY_DISABLED: "false" }],
    [{ CLERK_TELEMETRY_DISABLED: "FALSE" }],
    [{ CLERK_TELEMETRY_DISABLED: "" }],
    [{ DO_NOT_TRACK: "0" }],
    [{ DO_NOT_TRACK: "false" }],
  ])("explicit-false env %o stays enabled", (env) => {
    expect(telemetryEnabled(env, RELEASE_BUILD)).toBe(true);
  });

  test("dev builds are disabled unless CLERK_TELEMETRY_URL is set", () => {
    expect(telemetryEnabled({}, true)).toBe(false);
    expect(telemetryEnabled({ CLERK_TELEMETRY_URL: "http://localhost:9" }, true)).toBe(true);
  });

  test("opt-out beats the URL escape hatch", () => {
    expect(
      telemetryEnabled(
        { CLERK_TELEMETRY_URL: "http://localhost:9", DO_NOT_TRACK: "1" },
        RELEASE_BUILD,
      ),
    ).toBe(false);
  });
});

describe("getTelemetryStatus", () => {
  const RELEASE_BUILD = false;

  test("reports env opt-out first, naming the winning variable", async () => {
    expect(
      await getTelemetryStatus({ CLERK_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1" }, RELEASE_BUILD),
    ).toEqual({ enabled: false, reason: "env", envVar: "CLERK_TELEMETRY_DISABLED" });
    expect(await getTelemetryStatus({ DO_NOT_TRACK: "yes" }, RELEASE_BUILD)).toEqual({
      enabled: false,
      reason: "env",
      envVar: "DO_NOT_TRACK",
    });
  });

  test("reports the persisted config opt-out", async () => {
    await writeConfig({ ...(await readConfig()), telemetryDisabled: true });
    expect(await getTelemetryStatus({}, RELEASE_BUILD)).toEqual({
      enabled: false,
      reason: "config",
    });
  });

  test("persisted opt-out beats the URL escape hatch", async () => {
    await writeConfig({ ...(await readConfig()), telemetryDisabled: true });
    const status = await getTelemetryStatus(
      { CLERK_TELEMETRY_URL: "http://localhost:9" },
      RELEASE_BUILD,
    );
    expect(status.enabled).toBe(false);
  });

  test("reports dev builds, and enabled otherwise", async () => {
    expect(await getTelemetryStatus({}, true)).toEqual({
      enabled: false,
      reason: "dev-build",
    });
    expect(await getTelemetryStatus({}, RELEASE_BUILD)).toEqual({ enabled: true });
  });
});

describe("telemetryResultForError", () => {
  test("maps user aborts", () => {
    expect(telemetryResultForError(new UserAbortError())).toEqual({
      outcome: "abort",
      exitCode: EXIT_CODE.SUCCESS,
    });
  });

  test("maps CliError with code and exit code", () => {
    const error = new CliError("nope", { code: "not_linked" });
    expect(telemetryResultForError(error)).toEqual({
      outcome: "error",
      exitCode: error.exitCode,
      errorCode: "not_linked",
    });
  });

  test("maps CliError without code", () => {
    expect(telemetryResultForError(new CliError("nope")).errorCode).toBe("cli_error");
  });

  // A cancelled deploy prompt is Ctrl-C, the same keypress the interrupt path
  // records as an abort; the code still says which prompt.
  test("maps a CliError that exits 130 to abort, keeping its code", () => {
    const error = new CliError("paused", {
      code: ERROR_CODE.DEPLOY_CANCELLED,
      exitCode: EXIT_CODE.SIGINT,
    });
    expect(telemetryResultForError(error)).toEqual({
      outcome: "abort",
      exitCode: EXIT_CODE.SIGINT,
      errorCode: "deploy_cancelled",
    });
  });

  test("maps an API failure (code is null for a non-JSON body → api_error fallback)", () => {
    const error = new CommandFailure(apiFailure(500, "boom"));
    expect(telemetryResultForError(error)).toEqual({
      outcome: "error",
      exitCode: EXIT_CODE.GENERAL,
      errorCode: "api_error",
    });
  });

  test("maps unknown errors", () => {
    expect(telemetryResultForError(new Error("x"))).toEqual({
      outcome: "error",
      exitCode: EXIT_CODE.GENERAL,
      errorCode: "unexpected_error",
    });
  });
});

describe("finalizeAndSendTelemetry", () => {
  beforeEach(clearTelemetryEnv);

  function fakeCommand(): TelemetryCommand {
    return fakeTelemetryCommand("list");
  }

  /** Captures the payload of the single event a finalize call sends. */
  const sendAndCapturePayload = (
    run: () => void,
    result: TelemetryResult | (() => TelemetryResult),
  ) =>
    Effect.gen(function* () {
      const telemetry = yield* captureTelemetry("list");
      run();
      return yield* telemetry.payload({
        result: typeof result === "function" ? result() : result,
      });
    });

  test("no-op when telemetry is disabled (no fetch, no throw)", async () => {
    let called = 0;
    vi.stubGlobal("fetch", async () => {
      called += 1;
      return new Response("{}");
    });
    // dev version + no CLERK_TELEMETRY_URL → disabled
    startCommandTelemetry(fakeCommand());
    await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
    expect(called).toBe(0);
  });

  test("swallows network failures", async () => {
    await markTelemetryNoticeShown(); // past the grace run — reach the send path
    vi.stubEnv("CLERK_TELEMETRY_URL", "https://unreachable.invalid/v1/event");
    vi.stubGlobal("fetch", async () => {
      throw new Error("network down");
    });
    startCommandTelemetry(fakeCommand());
    // Must resolve, not reject.
    await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
  });

  test("the deadline bounds the whole telemetry job, not just the fetch", async () => {
    await markTelemetryNoticeShown();
    vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
    vi.stubGlobal("fetch", () => new Promise(() => {})); // hangs forever
    startCommandTelemetry(fakeCommand());
    const started = Date.now();
    await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 }, 100);
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("no send when telemetry is disabled via persisted config", async () => {
    let called = 0;
    vi.stubGlobal("fetch", async () => {
      called += 1;
      return new Response("{}");
    });
    vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
    await writeConfig({ ...(await readConfig()), telemetryDisabled: true });
    startCommandTelemetry(fakeCommand());
    await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
    expect(called).toBe(0);
  });

  // A run gets one event across both flushes: the normal end-of-command one and
  // the shutdown one the SIGINT handler starts.
  describe("interrupted runs", () => {
    afterEach(() => {
      _resetInterruptState();
    });

    /** Lands the abort event; the success event only ever settles by aborting. */
    function fetchThatOnlyLandsAborts(landed: string[]): typeof fetch {
      return (async (_url: string, init?: RequestInit) => {
        const body = String(init?.body ?? "");
        if (body.includes('"outcome":"abort"')) {
          landed.push(body);
          return new Response("{}");
        }
        return new Promise<Response>((_resolve, reject) => {
          const fail = () => reject(new DOMException("The operation was aborted.", "AbortError"));
          const signal = init?.signal;
          if (!signal) return;
          if (signal.aborted) return fail();
          signal.addEventListener("abort", fail, { once: true });
        });
      }) as unknown as typeof fetch;
    }

    test("an aborted normal flush leaves the run for the shutdown flush to report", async () => {
      await markTelemetryNoticeShown();
      vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
      const landed: string[] = [];
      vi.stubGlobal("fetch", fetchThatOnlyLandsAborts(landed));
      startCommandTelemetry(fakeCommand());

      beginInterrupt();
      abortInFlight();
      await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 }, 1000);
      expect(landed).toEqual([]);

      await finalizeAndSendTelemetry({ outcome: "abort", exitCode: EXIT_CODE.SIGINT }, 250, true);

      expect(landed).toHaveLength(1);
      expect(landed[0]).toContain('"outcome":"abort"');
    });

    test("a flush still in flight when the interrupt lands still yields one event", async () => {
      await markTelemetryNoticeShown();
      vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
      const landed: string[] = [];
      vi.stubGlobal("fetch", fetchThatOnlyLandsAborts(landed));
      startCommandTelemetry(fakeCommand());

      const normal = finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 }, 1000);
      beginInterrupt();
      abortInFlight();
      await finalizeAndSendTelemetry({ outcome: "abort", exitCode: EXIT_CODE.SIGINT }, 250, true);
      await normal;

      expect(landed).toHaveLength(1);
      expect(landed[0]).toContain('"outcome":"abort"');
    });

    test("the shutdown flush is not held up by a normal flush that ignores the interrupt", async () => {
      await markTelemetryNoticeShown();
      vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
      const landed: string[] = [];
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
        const body = String(init?.body ?? "");
        if (body.includes('"outcome":"abort"')) {
          landed.push(body);
          return new Response("{}");
        }
        // Stands in for the config, Git, and user-agent reads a normal flush
        // does around its POST: slow, and blind to the interrupt signal.
        return new Promise<Response>(() => {});
      });
      startCommandTelemetry(fakeCommand());

      const normal = finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 }, 300);
      beginInterrupt();
      abortInFlight();
      await finalizeAndSendTelemetry({ outcome: "abort", exitCode: EXIT_CODE.SIGINT }, 250, true);

      // Landed inside the shutdown budget rather than being starved by work
      // the interrupt cannot cancel.
      expect(landed).toHaveLength(1);
      await normal;
    });

    test("a landed normal flush is not reported a second time", async () => {
      await markTelemetryNoticeShown();
      vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
      const bodies: string[] = [];
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
        bodies.push(String(init?.body ?? ""));
        return new Response("{}");
      });
      startCommandTelemetry(fakeCommand());

      await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
      await finalizeAndSendTelemetry({ outcome: "abort", exitCode: EXIT_CODE.SIGINT }, 250, true);

      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain('"outcome":"success"');
    });
  });

  describe("sandbox-looking failures", () => {
    it.live("permission-shaped telemetry failures never trigger the sandbox warning", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        // Agent mode: the mode where the sandbox hint fires.
        yield* forceMode("agent");
        yield* Effect.promise(async () => {
          await markTelemetryNoticeShown();
          vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
          vi.stubGlobal("fetch", async () => {
            throw new Error("EPERM: operation not permitted");
          });
          startCommandTelemetry(fakeCommand());
          await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
          expect(captured.err).not.toContain("Host-only");
        });
      }),
    );
  });

  describe("verbose payload dump", () => {
    it.live("dumps the event payload at debug level before the POST", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* withLogLevel("debug");
        yield* Effect.promise(async () => {
          await markTelemetryNoticeShown();
          vi.stubGlobal("fetch", async () => new Response("{}"));
          vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
          startCommandTelemetry(fakeCommand());
          await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
          expect(captured.err).toContain("telemetry: event {");
          expect(captured.err).toContain('"machine_uuid"');
        });
      }),
    );
  });

  describe("first-run notice (agent mode, non-CI)", () => {
    beforeEach(() => {
      vi.stubEnv("CI", undefined);
      vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
    });

    it.live("agents get the notice and the no-send grace run too", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* forceMode("agent");
        yield* Effect.promise(async () => {
          let called = 0;
          vi.stubGlobal("fetch", async () => {
            called += 1;
            return new Response("{}");
          });

          startCommandTelemetry(fakeCommand());
          await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
          expect(called).toBe(0);
          expect(captured.err).toContain("Nothing has been sent during this run");

          startCommandTelemetry(fakeCommand());
          await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
          expect(called).toBe(1);
        });
      }),
    );

    it.live("CI sends from the first run with no notice", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* forceMode("agent");
        yield* Effect.promise(async () => {
          vi.stubEnv("CI", "true");
          let called = 0;
          vi.stubGlobal("fetch", async () => {
            called += 1;
            return new Response("{}");
          });

          startCommandTelemetry(fakeCommand());
          await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
          expect(called).toBe(1);
          expect(captured.err).not.toContain("usage telemetry");
        });
      }),
    );
  });

  describe("first-run notice (human, non-CI)", () => {
    beforeEach(() => {
      vi.stubEnv("CI", undefined);
      vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
    });

    it.live("the run that shows the notice sends nothing; the next run sends", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* forceMode("human");
        yield* Effect.promise(async () => {
          let called = 0;
          vi.stubGlobal("fetch", async () => {
            called += 1;
            return new Response("{}");
          });

          startCommandTelemetry(fakeCommand());
          await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
          expect(called).toBe(0);
          expect(captured.err).toContain("Nothing has been sent during this run");

          startCommandTelemetry(fakeCommand());
          await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
          expect(called).toBe(1);
        });
      }),
    );

    it.live("no notice and no skip once it has already been shown", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* forceMode("human");
        yield* Effect.promise(async () => {
          await markTelemetryNoticeShown();
          let called = 0;
          vi.stubGlobal("fetch", async () => {
            called += 1;
            return new Response("{}");
          });

          startCommandTelemetry(fakeCommand());
          await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
          expect(called).toBe(1);
          expect(captured.err).not.toContain("usage telemetry");
        });
      }),
    );
  });

  describe("stage", () => {
    it.effect("reports the furthest stage reached on success", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(
          () => {
            setTelemetryStage("detect");
            setTelemetryStage("scaffold");
            setTelemetryStage("done");
          },
          { outcome: "success", exitCode: 0 },
        );
        expect(payload.stage).toBe("done");
      }),
    );

    it.effect("reports where an error stopped the command", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(
          () => {
            setTelemetryStage("detect");
            setTelemetryStage("bootstrap");
          },
          telemetryResultForError(new CliError("boom", { code: ERROR_CODE.GENERATOR_FAILED })),
        );
        expect(payload.stage).toBe("bootstrap");
        expect(payload.error_code).toBe("generator_failed");
      }),
    );

    // The whole point of stage: an abort is a drop-off, and drop-offs are only
    // legible if you can see which step the user backed out of.
    it.effect("reports the stage on abort", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(
          () => setTelemetryStage("scaffold"),
          telemetryResultForError(new UserAbortError()),
        );
        expect(payload.outcome).toBe("abort");
        expect(payload.stage).toBe("scaffold");
      }),
    );

    it.effect("stage is null when the command never sets one", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(() => {}, { outcome: "success", exitCode: 0 });
        expect(payload.stage).toBeNull();
      }),
    );

    test("setting a stage with no active context is a no-op", () => {
      expect(() => setTelemetryStage("flags")).not.toThrow();
    });
  });

  // Four booleans from two reads. Each setter owns its group and must not
  // touch the other: a domain poll that re-sent OAuth would either blank a
  // good observation or repeat a stale one.
  describe("components", () => {
    const success = { outcome: "success" as const, exitCode: 0 };

    it.effect("null until observed", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(() => {}, success);
        expect(payload.components).toEqual({ dns: null, ssl: null, mail: null, oauth: null });
      }),
    );

    it.effect("the domain setter leaves oauth alone", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(
          () => setTelemetryDomainComponents({ dns: true, ssl: false, mail: true }),
          success,
        );
        expect(payload.components).toEqual({ dns: true, ssl: false, mail: true, oauth: null });
      }),
    );

    it.effect("the oauth setter leaves the domain group alone", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(
          () => setTelemetryOAuthComplete(false),
          success,
        );
        expect(payload.components).toEqual({ dns: null, ssl: null, mail: null, oauth: false });
      }),
    );

    it.effect("within a group the last write wins, across groups each keeps its own", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(() => {
          setTelemetryOAuthComplete(true);
          setTelemetryDomainComponents({ dns: false, ssl: false, mail: false });
          setTelemetryDomainComponents({ dns: true, ssl: false, mail: true });
        }, success);
        expect(payload.components).toEqual({ dns: true, ssl: false, mail: true, oauth: true });
      }),
    );

    it.effect("does not leak into the next run", () =>
      Effect.gen(function* () {
        yield* sendAndCapturePayload(() => {
          setTelemetryOAuthComplete(true);
          setTelemetryDomainComponents({ dns: true, ssl: true, mail: true });
        }, success);

        const payload = yield* sendAndCapturePayload(() => {}, success);
        expect(payload.components).toEqual({ dns: null, ssl: null, mail: null, oauth: null });
      }),
    );

    test("setting with no active context is a no-op", () => {
      expect(() =>
        setTelemetryDomainComponents({ dns: true, ssl: true, mail: true }),
      ).not.toThrow();
      expect(() => setTelemetryOAuthComplete(true)).not.toThrow();
    });
  });

  // A deploy read still in flight when the command failed can resolve while
  // the send is awaiting its config reads. The event is built from a copy
  // taken when finalization began, so that late write changes nothing.
  test("a component written after finalization begins does not reach the event", async () => {
    await markTelemetryNoticeShown();
    vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
    const posted: string[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: string }) => {
      posted.push(init?.body ?? "");
      return new Response("{}");
    });
    startCommandTelemetry(fakeCommand());

    const sending = finalizeAndSendTelemetry({ outcome: "error", exitCode: 1 });
    setTelemetryDomainComponents({ dns: true, ssl: true, mail: true });
    await sending;

    expect(posted).toHaveLength(1);
    const payload = JSON.parse(posted[0]!).events[0].payload;
    expect(payload.components).toEqual({ dns: null, ssl: null, mail: null, oauth: null });
  });

  // A command that reports failure through `process.exitCode` never reaches
  // `telemetryResultForError`, so without a declaration the only thing the
  // soft-exit branch can say is "nonzero, therefore error".
  describe("soft-exit declarations", () => {
    it.effect("a declared outcome is recorded when the exit code is nonzero", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(
          () => declareSoftExitOutcome("incomplete"),
          () => telemetryResultForSoftExit(EXIT_CODE.GENERAL),
        );
        expect(payload.outcome).toBe("incomplete");
        expect(payload.exit_code).toBe(EXIT_CODE.GENERAL);
        expect(payload.error_code).toBeNull();
      }),
    );

    // The declaration says what a *failure* meant. A run that ended at 0 did
    // not fail, and honoring a stale declaration would invent one.
    it.effect("a declared outcome is ignored when the run exits 0", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(
          () => declareSoftExitOutcome("incomplete"),
          () => telemetryResultForSoftExit(EXIT_CODE.SUCCESS),
        );
        expect(payload.outcome).toBe("success");
      }),
    );

    it.effect("an undeclared nonzero soft exit is still an error", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(
          () => {},
          () => telemetryResultForSoftExit(EXIT_CODE.GENERAL),
        );
        expect(payload.outcome).toBe("error");
        expect(payload.error_code).toBeNull();
      }),
    );

    // The shape the status-based split below extends: `clerk api` holds a code
    // its own catch swallowed.
    test("a declaration can carry an error code", () => {
      startCommandTelemetry(fakeCommand());
      declareSoftExitOutcome("error", "api_not_found");
      expect(telemetryResultForSoftExit(EXIT_CODE.GENERAL)).toEqual({
        outcome: "error",
        exitCode: EXIT_CODE.GENERAL,
        errorCode: "api_not_found",
      });
    });

    // What the send does with a result it is handed while a declaration is
    // live: it uses the result. Resolved through the callback so the two call
    // sites read alike, and so this keeps holding if `telemetryResultForError`
    // ever starts reading context — it is pure today, so the ordering itself
    // makes no difference.
    it.effect("a thrown error keeps its own code regardless of a declaration", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(
          () => declareSoftExitOutcome("incomplete"),
          () => telemetryResultForError(new CliError("boom", { code: ERROR_CODE.NOT_LINKED })),
        );
        expect(payload.outcome).toBe("error");
        expect(payload.error_code).toBe("not_linked");
      }),
    );

    // Tests share the module, and so would two runs in one process: a stale
    // declaration would relabel the next command's failure.
    test("a declaration does not leak into the next run", () => {
      startCommandTelemetry(fakeCommand());
      declareSoftExitOutcome("incomplete");
      startCommandTelemetry(fakeCommand());
      expect(telemetryResultForSoftExit(EXIT_CODE.GENERAL)).toEqual({
        outcome: "error",
        exitCode: EXIT_CODE.GENERAL,
      });
    });

    test("declaring with no active context is a no-op", () => {
      expect(() => declareSoftExitOutcome("incomplete")).not.toThrow();
    });

    // The three commands that catch their own failure hand the error over
    // here. Everything but an uncoded API failure classifies exactly as a throw
    // would, so `--json` and human mode of the same command record one code.
    describe("a caught error carries the code a throw would", () => {
      function codeFor(error: unknown): string | undefined {
        startCommandTelemetry(fakeCommand());
        declareSoftExitError(failureOfThrown(error), { userSuppliedPath: false });
        return telemetryResultForSoftExit(EXIT_CODE.GENERAL).errorCode;
      }

      const clerkBody = (code: string) => JSON.stringify({ errors: [{ code, message: "" }] });

      test("a Clerk error code in the body is recorded as-is, whatever the status", () => {
        expect(codeFor(new CommandFailure(apiFailure(404, clerkBody("resource_not_found"))))).toBe(
          "resource_not_found",
        );
        expect(codeFor(new CommandFailure(apiFailure(429, clerkBody("too_many_requests"))))).toBe(
          "too_many_requests",
        );
        expect(codeFor(new CommandFailure(apiFailure(422, clerkBody("form_param_missing"))))).toBe(
          "form_param_missing",
        );
      });

      // No code in the body: the status is all that was observed, and each
      // bucket claims exactly that. `too_many_requests` is deliberately not
      // reused for the 429 — that code means Clerk itself said so. A 404 with
      // nobody vouching for the path is the CLI's own route, so the default
      // is the CLI's failure, not the person's.
      test.each([
        [429, "api_rate_limited"],
        [404, "cli_endpoint_not_found"],
        [400, "api_client_error"],
        [401, "api_client_error"],
        [403, "api_client_error"],
        [422, "api_client_error"],
        [500, "api_error"],
        [502, "api_error"],
        [503, "api_error"],
      ])("an uncoded %i records %s", (status, expected) => {
        expect(codeFor(new CommandFailure(apiFailure(status, "not json")))).toBe(expected);
        expect(codeFor(new CommandFailure(apiFailure(status, "")))).toBe(expected);
        expect(codeFor(new CommandFailure(apiFailure(status, '{"error":"bad"}')))).toBe(expected);
      });

      // Only a path the person typed can be the person's mistake.
      test("an uncoded 404 on a path the person supplied is api_not_found", () => {
        startCommandTelemetry(fakeCommand());
        declareSoftExitError(apiFailure(404, "404 page not found"), { userSuppliedPath: true });
        expect(telemetryResultForSoftExit(EXIT_CODE.GENERAL).errorCode).toBe("api_not_found");

        startCommandTelemetry(fakeCommand());
        declareSoftExitError(apiFailure(404, clerkBody("resource_not_found")), {
          userSuppliedPath: true,
        });
        expect(telemetryResultForSoftExit(EXIT_CODE.GENERAL).errorCode).toBe("resource_not_found");
      });

      test("a CliError keeps its named code", () => {
        expect(codeFor(new CliError("boom", { code: ERROR_CODE.MCP_CLIENT_CONFIG_INVALID }))).toBe(
          "mcp_client_config_invalid",
        );
        expect(codeFor(new CliError("boom"))).toBe("cli_error");
      });

      test("anything else is unexpected_error", () => {
        expect(codeFor(new Error("EACCES"))).toBe("unexpected_error");
        expect(codeFor("just a string")).toBe("unexpected_error");
      });

      it.effect("the outcome is error, and only on a nonzero exit", () =>
        Effect.gen(function* () {
          const failed = yield* sendAndCapturePayload(
            () => declareSoftExitError(apiFailure(404, ""), { userSuppliedPath: false }),
            () => telemetryResultForSoftExit(EXIT_CODE.GENERAL),
          );
          expect(failed.outcome).toBe("error");
          expect(failed.error_code).toBe("cli_endpoint_not_found");

          const recovered = yield* sendAndCapturePayload(
            () => declareSoftExitError(apiFailure(404, ""), { userSuppliedPath: false }),
            () => telemetryResultForSoftExit(EXIT_CODE.SUCCESS),
          );
          expect(recovered.outcome).toBe("success");
          expect(recovered.error_code).toBeNull();
        }),
      );
    });
  });

  // The warehouse parses this payload by key. A rename splits a column in two
  // without failing anything here, so the key set itself is the contract.
  describe("payload shape", () => {
    it.effect("carries exactly the agreed keys", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(() => {}, { outcome: "success", exitCode: 0 });
        expect(payload.command).toBe("list");
        expect(Object.keys(payload).sort()).toEqual(
          [
            "ai_agent",
            "app_id",
            "arch",
            "ci",
            "command",
            "components",
            "duration_ms",
            "env",
            "error_code",
            "exit_code",
            "flags",
            "in_screen",
            "in_tmux",
            "install_method",
            "instance_id",
            "machine_uuid",
            "migrate_source",
            "mode",
            "os",
            "outcome",
            "pause_step",
            "stage",
            "terminal_program",
            "workspace_id",
          ].sort(),
        );
      }),
    );

    // The deploy fields are on every event; a command that never observes them
    // sends null. Null means never observed, and the warehouse reads it that
    // way — it must not arrive as `false` or as an absent key.
    it.effect(
      "pause_step and components are present and null on a command that never sets them",
      () =>
        Effect.gen(function* () {
          const payload = yield* sendAndCapturePayload(() => {}, {
            outcome: "success",
            exitCode: 0,
          });
          expect(payload.pause_step).toBeNull();
          expect(payload.components).toEqual({ dns: null, ssl: null, mail: null, oauth: null });
        }),
    );

    it.effect(
      "instance_id and migrate_source are present and null on a command that never sets them",
      () =>
        Effect.gen(function* () {
          const payload = yield* sendAndCapturePayload(() => {}, {
            outcome: "success",
            exitCode: 0,
          });
          expect(payload.instance_id).toBeNull();
          expect(payload.migrate_source).toBeNull();
        }),
    );
  });

  describe("target and migrate source", () => {
    const linked = {
      workspaceId: "ws_linked",
      appId: "app_linked",
      instances: { development: "ins_linked_dev", production: "ins_linked_prod" },
    };
    const ok = { outcome: "success", exitCode: 0 } as const;

    it.effect("a command that sets no target reports the linked profile, as before", () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => setProfile(process.cwd(), linked));
        const payload = yield* sendAndCapturePayload(() => {}, ok);
        expect(payload.app_id).toBe("app_linked");
        expect(payload.workspace_id).toBe("ws_linked");
        expect(payload.instance_id).toBeNull();
      }),
    );

    it.effect("the target's app overrides the linked profile, and drops its workspace", () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => setProfile(process.cwd(), linked));
        const payload = yield* sendAndCapturePayload(
          () => setTelemetryTarget({ appId: "app_other", instanceId: "ins_other" }),
          ok,
        );
        expect(payload.app_id).toBe("app_other");
        expect(payload.instance_id).toBe("ins_other");
        expect(payload.workspace_id).toBeNull();
      }),
    );

    it.effect(
      "a key-only target borrows the profile's app when the profile owns the instance",
      () =>
        Effect.gen(function* () {
          yield* Effect.promise(() => setProfile(process.cwd(), linked));
          const payload = yield* sendAndCapturePayload(
            () => setTelemetryTarget({ instanceId: "ins_linked_prod" }),
            ok,
          );
          expect(payload.app_id).toBe("app_linked");
          expect(payload.workspace_id).toBe("ws_linked");
          expect(payload.instance_id).toBe("ins_linked_prod");
        }),
    );

    it.effect("a key-only target for another instance names no app", () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => setProfile(process.cwd(), linked));
        const payload = yield* sendAndCapturePayload(
          () => setTelemetryTarget({ instanceId: "ins_elsewhere" }),
          ok,
        );
        expect(payload.app_id).toBeNull();
        expect(payload.workspace_id).toBeNull();
        expect(payload.instance_id).toBe("ins_elsewhere");
      }),
    );

    // A `key_` stand-in is a hash of the secret key; an alias or label is not an ID.
    it.effect("drops anything that is not an app_ or ins_ ID", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(
          () => setTelemetryTarget({ appId: "My App", instanceId: "key_0123456789abcdef" }),
          ok,
        );
        expect(payload.app_id).toBeNull();
        expect(payload.instance_id).toBeNull();
        expect(JSON.stringify(payload)).not.toContain("key_0123456789abcdef");
      }),
    );

    // A key whose instance Clerk didn't confirm may be any app's, not the linked one.
    it.effect("a key_ stand-in counts as a target, not the linked profile", () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => setProfile(process.cwd(), linked));
        const payload = yield* sendAndCapturePayload(
          () => setTelemetryTarget({ instanceId: "key_0123456789abcdef" }),
          ok,
        );
        expect(payload.app_id).toBeNull();
        expect(payload.workspace_id).toBeNull();
        expect(payload.instance_id).toBeNull();
      }),
    );

    it.effect("an alias-only hint counts as no target", () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => setProfile(process.cwd(), linked));
        const payload = yield* sendAndCapturePayload(
          () => setTelemetryTarget({ instanceId: "dev" }),
          ok,
        );
        expect(payload.app_id).toBe("app_linked");
        expect(payload.instance_id).toBeNull();
      }),
    );

    it.effect("a later target replaces an earlier one whole", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(() => {
          setTelemetryTarget({ appId: "app_hint", instanceId: "ins_hint" });
          setTelemetryTarget({ instanceId: "ins_resolved" });
        }, ok);
        expect(payload.app_id).toBeNull();
        expect(payload.instance_id).toBe("ins_resolved");
      }),
    );

    it.effect("the last migrate source set is the one sent", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(() => {
          setTelemetryMigrateSource("auth0");
          setTelemetryMigrateSource("custom");
        }, ok);
        expect(payload.migrate_source).toBe("custom");
      }),
    );
  });

  describe("pause step", () => {
    it.effect("the step a run stopped on reaches the payload", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(() => setTelemetryPauseStep("oauth"), {
          outcome: "error",
          exitCode: EXIT_CODE.GENERAL,
        });
        expect(payload.pause_step).toBe("oauth");
      }),
    );

    // A resume enters OAuth setup after the DNS handoff, so both steps can be
    // reached in one run; the one the run actually stopped on is the last set.
    it.effect("the last step set is the one sent", () =>
      Effect.gen(function* () {
        const payload = yield* sendAndCapturePayload(
          () => {
            setTelemetryPauseStep("dns");
            setTelemetryPauseStep("oauth");
          },
          { outcome: "error", exitCode: EXIT_CODE.GENERAL },
        );
        expect(payload.pause_step).toBe("oauth");
      }),
    );
  });
});

// The per-run flush decides the first-run notice from the opt-out it read, so
// it posts without reading it again.
describe("the per-run flush reads the opt-out once", () => {
  beforeEach(() => {
    clearTelemetryEnv();
    vi.stubEnv("CLERK_TELEMETRY_URL", "https://capture.invalid/v1/event");
    vi.stubGlobal("fetch", async () => new Response("{}"));
  });

  test("one read of the persisted opt-out per flush", async () => {
    await markTelemetryNoticeShown();
    // Warms the User-Agent cache, which reads the config on first use.
    startCommandTelemetry(fakeTelemetryCommand("list"));
    await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
    vi.mocked(getTelemetryDisabled).mockClear();
    startCommandTelemetry(fakeTelemetryCommand("list"));
    await finalizeAndSendTelemetry({ outcome: "success", exitCode: 0 });
    expect(getTelemetryDisabled).toHaveBeenCalledTimes(1);
  });
});

// The end-of-run flush shows the notice through showTelemetryNoticeOnce on
// every command, so it must cost one config read: the CI check, then the one
// read-and-mark.
describe("showTelemetryNoticeOnce reads the config once", () => {
  test.each([
    ["a machine that has shown the notice", true],
    ["a fresh machine", false],
  ])("%s: no separate read of the notice flag", async (_label, alreadyShown) => {
    vi.stubEnv("CI", undefined);
    if (alreadyShown) await markTelemetryNoticeShown();
    vi.mocked(getTelemetryNoticeShown).mockClear();
    await showTelemetryNoticeOnce();
    expect(getTelemetryNoticeShown).not.toHaveBeenCalled();
  });
});
