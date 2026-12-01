import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EXIT_CODE } from "./errors.ts";
import {
  _resetInterruptState,
  beginInterrupt,
  CLI_SIGNAL_HANDLER,
  exitInterrupted,
  holdExitUntilSettled,
  INTERRUPT_HOLD_MS,
  interruptedExitCode,
  interruptSignal,
  runInterruptSequence,
  whileAwaitingUser,
} from "./signals.ts";
import { finalizeAndSendTelemetry } from "./telemetry.ts";

// `runInterruptSequence` loads telemetry lazily; each test scripts the flush.
vi.mock("./telemetry.ts", () => ({ finalizeAndSendTelemetry: vi.fn(async () => {}) }));

/**
 * Re-raising is a real `process.kill`, which a stubbed `process.exit` cannot
 * intercept — reaching it here would kill the test runner. The CLI reads this
 * var to plain-exit instead; the subprocess test covers the real signal death.
 */
const NO_RERAISE = "CLERK_CLI_NO_SIGNAL_RERAISE";

function stubExit() {
  return vi.spyOn(process, "exit").mockImplementation((() => {
    throw new Error("process.exit");
  }) as never);
}

let exitSpy: ReturnType<typeof stubExit>;

beforeEach(() => {
  vi.mocked(finalizeAndSendTelemetry).mockReset();
  process.env[NO_RERAISE] = "1";
  _resetInterruptState();
  exitSpy = stubExit();
});

afterEach(() => {
  exitSpy.mockRestore();
  _resetInterruptState();
  delete process.env[NO_RERAISE];
});

function exitCodeFrom(fn: () => never): number {
  expect(fn).toThrow("process.exit");
  const calls = exitSpy.mock.calls;
  return calls[calls.length - 1]![0] as number;
}

describe("whileAwaitingUser", () => {
  test("classifies an interrupt while awaiting the user as a clean exit", async () => {
    const pending = whileAwaitingUser(new Promise<void>((resolve) => setTimeout(resolve, 20)));
    expect(beginInterrupt()).toBe(EXIT_CODE.SUCCESS);
    await pending;
  });

  test("classifies an interrupt outside a wait as SIGINT", () => {
    expect(beginInterrupt()).toBe(EXIT_CODE.SIGINT);
  });

  test("stops counting once the wait resolves", async () => {
    await whileAwaitingUser(Promise.resolve("done"));
    expect(beginInterrupt()).toBe(EXIT_CODE.SIGINT);
  });

  test("stops counting when the wait rejects", async () => {
    await expect(whileAwaitingUser(Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(beginInterrupt()).toBe(EXIT_CODE.SIGINT);
  });

  test("nests, so an inner wait finishing does not unmark the outer one", async () => {
    await whileAwaitingUser(
      (async () => {
        await whileAwaitingUser(Promise.resolve());
        expect(beginInterrupt()).toBe(EXIT_CODE.SUCCESS);
      })(),
    );
  });

  test("passes the wrapped value through", async () => {
    expect(await whileAwaitingUser(Promise.resolve(42))).toBe(42);
  });
});

describe("beginInterrupt", () => {
  test("latches the first verdict so a later wait cannot change it", async () => {
    expect(beginInterrupt()).toBe(EXIT_CODE.SIGINT);
    const pending = whileAwaitingUser(new Promise<void>((resolve) => setTimeout(resolve, 10)));
    expect(beginInterrupt()).toBe(EXIT_CODE.SIGINT);
    await pending;
  });

  test("is what interruptedExitCode reports", () => {
    expect(interruptedExitCode()).toBeNull();
    beginInterrupt();
    expect(interruptedExitCode()).toBe(EXIT_CODE.SIGINT);
  });
});

describe("exitInterrupted", () => {
  test("exits with a clean code when the interrupt landed during a wait", async () => {
    const pending = whileAwaitingUser(new Promise<void>((resolve) => setTimeout(resolve, 10)));
    const code = beginInterrupt();
    expect(exitCodeFrom(() => exitInterrupted(code))).toBe(EXIT_CODE.SUCCESS);
    await pending;
  });

  test("exits 130 for an interrupted operation", () => {
    beginInterrupt();
    expect(exitCodeFrom(() => exitInterrupted(EXIT_CODE.SIGINT))).toBe(EXIT_CODE.SIGINT);
  });

  test("plain-exits, without killing, when no interrupt was recorded", () => {
    // Guards the re-raise: claiming to die from a signal we never received
    // would misreport the run. Asserted against `process.kill` directly so the
    // env escape hatch cannot make this pass for the wrong reason.
    const killSpy = vi.spyOn(process, "kill").mockImplementation((() => true) as never);
    try {
      delete process.env[NO_RERAISE];
      expect(interruptedExitCode()).toBeNull();
      expect(exitCodeFrom(() => exitInterrupted(EXIT_CODE.SIGINT))).toBe(EXIT_CODE.SIGINT);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      process.env[NO_RERAISE] = "1";
      killSpy.mockRestore();
    }
  });

  test("a guarded branch does not fall through when process.exit returns", () => {
    // Regression: the guard used to rely on `process.exit` not returning. A
    // no-op stub — which `listen.test.ts` installs — fell straight through to
    // `process.kill`, killing the test runner instead of failing an assertion.
    // Exercised with a clean exit, which the guard must short-circuit even
    // though an interrupt was recorded and the escape hatch is off.
    exitSpy.mockRestore();
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const killSpy = vi.spyOn(process, "kill").mockImplementation((() => true) as never);
    try {
      delete process.env[NO_RERAISE];
      beginInterrupt();
      exitInterrupted(EXIT_CODE.SUCCESS);
      expect(exitSpy).toHaveBeenCalledWith(EXIT_CODE.SUCCESS);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      process.env[NO_RERAISE] = "1";
      killSpy.mockRestore();
    }
  });
});

describe("runInterruptSequence", () => {
  /** `finalizeAndSendTelemetry`'s shape, so `.mock.calls` stays typed. */
  const flushSpy = () => vi.fn(async (_result: { outcome: string; exitCode: number }) => {});

  function fakeTty(): () => void {
    const original = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
    return () => {
      if (original) Object.defineProperty(process.stderr, "isTTY", original);
      else delete (process.stderr as { isTTY?: boolean }).isTTY;
    };
  }

  test("aborts in-flight work, restores the cursor, and flushes telemetry", async () => {
    const flush = flushSpy();
    vi.mocked(finalizeAndSendTelemetry).mockImplementation(flush);
    const restoreTty = fakeTty();
    const writes: string[] = [];
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      writes.push(String(chunk));
      return true;
    }) as never);

    try {
      expect(interruptSignal().aborted).toBe(false);
      await expect(runInterruptSequence()).rejects.toThrow("process.exit");

      expect(interruptSignal().aborted).toBe(true); // in-flight requests cancelled
      expect(writes.join("")).toContain("\x1b[?25h"); // cursor restored
      expect(flush).toHaveBeenCalled(); // interrupted run reported
      expect(flush.mock.calls[0]?.[0]).toMatchObject({
        outcome: "abort",
        exitCode: EXIT_CODE.SIGINT,
      });
      expect(exitSpy).toHaveBeenCalledWith(EXIT_CODE.SIGINT);
    } finally {
      errSpy.mockRestore();
      restoreTty();
    }
  });

  test("waits for work holding the exit to settle before reporting", async () => {
    const order: string[] = [];
    vi.mocked(finalizeAndSendTelemetry).mockImplementation(
      vi.fn(async () => {
        order.push("flush");
      }),
    );
    const { promise: drained, resolve: finishDrain } = Promise.withResolvers<void>();
    void holdExitUntilSettled(drained.then(() => order.push("drained")));

    const sequence = runInterruptSequence().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual([]);

    finishDrain();
    await sequence;
    expect(order).toEqual(["drained", "flush"]);
  });

  test("a hold that never settles is abandoned once the budget runs out", async () => {
    const flush = flushSpy();
    vi.mocked(finalizeAndSendTelemetry).mockImplementation(flush);
    void holdExitUntilSettled(new Promise(() => {}));

    await expect(runInterruptSequence(20)).rejects.toThrow("process.exit");

    expect(flush).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(EXIT_CODE.SIGINT);
  });

  test("a stalled hold gives the shell back within 250ms", async () => {
    expect(INTERRUPT_HOLD_MS).toBe(250);
    const flush = flushSpy();
    vi.mocked(finalizeAndSendTelemetry).mockImplementation(flush);
    void holdExitUntilSettled(new Promise(() => {}));

    const started = performance.now();
    await expect(runInterruptSequence()).rejects.toThrow("process.exit");

    expect(performance.now() - started).toBeLessThan(INTERRUPT_HOLD_MS + 200);
    expect(exitSpy).toHaveBeenCalledWith(EXIT_CODE.SIGINT);
  });

  test("a hold with its own budget is waited on past the default cap", async () => {
    const flush = flushSpy();
    vi.mocked(finalizeAndSendTelemetry).mockImplementation(flush);
    const order: string[] = [];
    flush.mockImplementation(async () => {
      order.push("flush");
    });
    void holdExitUntilSettled(
      Bun.sleep(60).then(() => order.push("drained")),
      1_000,
    );

    await expect(runInterruptSequence(20)).rejects.toThrow("process.exit");

    expect(order).toEqual(["drained", "flush"]);
  });

  test("a hold that never settles is abandoned at its own budget", async () => {
    const flush = flushSpy();
    vi.mocked(finalizeAndSendTelemetry).mockImplementation(flush);
    void holdExitUntilSettled(new Promise(() => {}), 30);

    const started = performance.now();
    await expect(runInterruptSequence(10_000)).rejects.toThrow("process.exit");

    expect(performance.now() - started).toBeLessThan(1_000);
    expect(exitSpy).toHaveBeenCalledWith(EXIT_CODE.SIGINT);
  });

  test("a rejected hold still lets the interrupt report and exit", async () => {
    const flush = flushSpy();
    vi.mocked(finalizeAndSendTelemetry).mockImplementation(flush);
    holdExitUntilSettled(Promise.reject(new Error("interrupted"))).catch(() => {});

    await expect(runInterruptSequence()).rejects.toThrow("process.exit");

    expect(flush).toHaveBeenCalled();
  });

  test("a second Ctrl-C exits immediately without re-flushing", async () => {
    const flush = flushSpy();
    vi.mocked(finalizeAndSendTelemetry).mockImplementation(flush);

    beginInterrupt(); // stand in for the first press having already landed
    await expect(runInterruptSequence()).rejects.toThrow("process.exit");

    expect(flush).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(EXIT_CODE.SIGINT);
  });
});

describe.each(["SIGTERM", "SIGHUP"] as ("SIGTERM" | "SIGHUP")[])("%s", (signal) => {
  const code = signal === "SIGTERM" ? EXIT_CODE.SIGTERM : EXIT_CODE.SIGHUP;

  test("settles on its own code, even during a human wait", async () => {
    await whileAwaitingUser(Promise.resolve().then(() => beginInterrupt(signal)));

    expect(interruptedExitCode()).toBe(code);
  });

  test("a repeat leaves the first one's cleanup to finish", async () => {
    beginInterrupt(signal);

    await runInterruptSequence(INTERRUPT_HOLD_MS, signal);

    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe("CLI_SIGNAL_HANDLER", () => {
  /**
   * The shared stub throws to make `exitInterrupted` observable, but this
   * handler's whole job is to survive a failing sequence — a throwing exit
   * would just move the explosion into the fallback.
   *
   * Resolves a promise instead of recording, so the test awaits the exit
   * itself. Waiting a fixed number of turns would be guessing: the handler's
   * chain runs a dynamic `import()` of the telemetry module, and how many
   * turns that costs is not ours to pin.
   */
  function stubExitQuietly(): Promise<number> {
    const { promise, resolve } = Promise.withResolvers<number>();
    exitSpy.mockRestore();
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code: number) => {
      resolve(code);
    }) as never);
    return promise;
  }

  test("returns void so process.on never sees a promise", async () => {
    const exited = stubExitQuietly();
    vi.mocked(finalizeAndSendTelemetry).mockImplementation(vi.fn(async () => {}));

    expect(CLI_SIGNAL_HANDLER()).toBeUndefined();

    expect(await exited).toBe(EXIT_CODE.SIGINT);
  });

  test("a failing interrupt sequence still exits instead of rejecting", async () => {
    const exited = stubExitQuietly();
    vi.mocked(finalizeAndSendTelemetry).mockImplementation(
      vi.fn(() => Promise.reject(new Error("flush exploded"))),
    );

    CLI_SIGNAL_HANDLER();

    expect(await exited).toBe(EXIT_CODE.SIGINT);
  });

  test("plain-exits when the re-raise inside the fallback throws", async () => {
    // The last line of defence. A failing sequence routes to `exitInterrupted`,
    // which re-raises via `process.kill` — and if *that* throws (EPERM, ESRCH)
    // the handler would reject and land as the unhandled rejection the whole
    // wrapper exists to prevent. Drive it with the escape hatch off so the
    // re-raise is actually attempted.
    const exited = stubExitQuietly();
    const killSpy = vi.spyOn(process, "kill").mockImplementation((() => {
      throw new Error("kill: operation not permitted");
    }) as never);
    // Stubbed so restoring the default disposition cannot strip the runner's
    // own SIGINT listeners; only the re-raise attempt is under test here.
    const removeAllSpy = vi
      .spyOn(process, "removeAllListeners")
      .mockImplementation((() => process) as never);
    vi.mocked(finalizeAndSendTelemetry).mockImplementation(
      vi.fn(() => Promise.reject(new Error("flush exploded"))),
    );

    try {
      delete process.env[NO_RERAISE];
      CLI_SIGNAL_HANDLER();

      expect(await exited).toBe(EXIT_CODE.SIGINT);
      expect(killSpy).toHaveBeenCalled(); // the re-raise was attempted, not skipped
    } finally {
      process.env[NO_RERAISE] = "1";
      removeAllSpy.mockRestore();
      killSpy.mockRestore();
    }
  });
});
