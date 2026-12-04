/**
 * The shell-visible half of the Ctrl-C contract.
 *
 * `process.exit(130)` and dying from SIGINT both make the shell print 130, but
 * only the latter sets `WIFSIGNALED`, which is what a wrapping script inspects
 * to decide whether to stop. A spy on `process.exit` cannot tell the two apart,
 * so this has to run in a real child process, with the test-only escape hatch
 * that suppresses re-raising explicitly cleared from the child's environment.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const SIGNALS_MODULE = `${import.meta.dirname}/signals.ts`;
const RUNTIME_MODULE = `${import.meta.dirname}/../lib/runtime.ts`;

type Outcome = { exitCode: number | null; signalCode: string | null };

async function runInterrupted(mode: "work" | "wait"): Promise<Outcome> {
  const source = `
    const { CLI_SIGNAL_HANDLER, whileAwaitingUser } = await import(${JSON.stringify(SIGNALS_MODULE)});
    process.on("SIGINT", CLI_SIGNAL_HANDLER);
    if (${JSON.stringify(mode)} === "wait") {
      // Deliberately not awaited: opening the wait is what the handler reads.
      whileAwaitingUser(new Promise((resolve) => setTimeout(resolve, 30_000)));
    }
    setTimeout(() => process.kill(process.pid, "SIGINT"), 50);
    setTimeout(() => process.exit(99), 10_000); // guard against a hang
  `;

  const { CLERK_CLI_NO_SIGNAL_RERAISE: _suppressed, ...cleanEnv } = process.env;
  const proc = Bun.spawn(["bun", "-e", source], {
    stdout: "ignore",
    stderr: "ignore",
    env: {
      ...cleanEnv,
      // Never emit a real event from a test run.
      CLERK_TELEMETRY_DISABLED: "1",
    },
  });

  const exitCode = await proc.exited;
  return { exitCode, signalCode: proc.signalCode };
}

/**
 * Run a command program that spawns a long-lived child, as a package install or
 * `$EDITOR` is spawned, under the signal handlers `cli.ts` registers; then
 * signal the CLI and report how it died and whether the child outlived it.
 */
async function signalWithChild(signal: "SIGTERM" | "SIGHUP" | "SIGINT") {
  const dir = mkdtempSync(join(tmpdir(), "clerk-signals-"));
  const pidFile = join(dir, "child.pid");
  const source = `
    const { registerSignalHandlers } = await import(${JSON.stringify(SIGNALS_MODULE)});
    const { runCliEffect } = await import(${JSON.stringify(RUNTIME_MODULE)});
    const { Effect } = await import("effect");
    const { ChildProcess, ChildProcessSpawner } = await import("effect/process");
    const BunServices = await import("@effect/platform-bun/BunServices");
    registerSignalHandlers();
    const program = Effect.scoped(Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(ChildProcess.make("sh", ["-c", ${JSON.stringify(
        `echo $$ > '${pidFile}'; exec sleep 30`,
      )}]));
      yield* child.exitCode;
    }));
    setTimeout(() => process.exit(99), 10_000); // guard against a hang
    await runCliEffect(program, BunServices.layer).catch(() => {});
  `;
  const { CLERK_CLI_NO_SIGNAL_RERAISE: _suppressed, ...cleanEnv } = process.env;
  const proc = Bun.spawn(["bun", "-e", source], {
    cwd: import.meta.dirname,
    stdout: "ignore",
    stderr: "ignore",
    env: { ...cleanEnv, CLERK_TELEMETRY_DISABLED: "1" },
  });
  let childPid = 0;
  try {
    childPid = await until(() => Number(readIfPresent(pidFile).trim()) || undefined);
    proc.kill(signal);
    const exitCode = await proc.exited;
    const childDied = await until(() => !isAlive(childPid) || undefined).catch(() => false);
    return { exitCode, signalCode: proc.signalCode, childDied };
  } finally {
    proc.kill("SIGKILL");
    if (childPid && isAlive(childPid)) process.kill(childPid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}

const readIfPresent = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until<T>(read: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

describe.skipIf(process.platform === "win32")("a signal with a child process running", () => {
  test.each(["SIGINT", "SIGTERM", "SIGHUP"] as ("SIGINT" | "SIGTERM" | "SIGHUP")[])(
    "%s kills the child and dies from that signal",
    async (signal) => {
      const { signalCode, childDied } = await signalWithChild(signal);
      expect(signalCode).toBe(signal);
      expect(childDied).toBe(true);
    },
    20_000,
  );
});

/**
 * Leave the process by `path` while a spinner is drawing on a terminal, and
 * return what it wrote there.
 */
async function leaveMidSpinner(path: string): Promise<string> {
  const source = `
    const { registerSignalHandlers } = await import(${JSON.stringify(SIGNALS_MODULE)});
    const { createIndicator } = await import(${JSON.stringify(`${import.meta.dirname}/frame.ts`)});
    process.stderr.isTTY = true;
    registerSignalHandlers();
    createIndicator((chunk) => process.stderr.write(chunk)).start("Working");
    setTimeout(() => { ${path}; }, 150);
    setTimeout(() => process.exit(99), 10_000); // guard against a hang
  `;
  const { CLERK_CLI_NO_SIGNAL_RERAISE: _suppressed, ...cleanEnv } = process.env;
  const proc = Bun.spawn(["bun", "-e", source], {
    stdout: "ignore",
    stderr: "pipe",
    env: { ...cleanEnv, CLERK_TELEMETRY_DISABLED: "1" },
  });
  const stderr = await new Response(proc.stderr).text();
  await proc.exited;
  return stderr;
}

describe.skipIf(process.platform === "win32")("the cursor a spinner hid", () => {
  test.each([
    'process.kill(process.pid, "SIGINT")',
    'process.kill(process.pid, "SIGTERM")',
    'process.kill(process.pid, "SIGHUP")',
    "process.exit(1)",
    'throw new Error("boom")',
  ])(
    "is shown again after %s",
    async (path) => {
      const stderr = await leaveMidSpinner(path);

      expect(stderr).toContain("\x1b[?25l");
      expect(stderr.lastIndexOf("\x1b[?25h")).toBeGreaterThan(stderr.lastIndexOf("\x1b[?25l"));
    },
    15_000,
  );
});

describe("Ctrl-C as the shell sees it", () => {
  test("an interrupted operation dies from SIGINT rather than exiting 130", async () => {
    const { signalCode } = await runInterrupted("work");
    // WIFSIGNALED with WTERMSIG=SIGINT. Bun reports exitCode as null here.
    expect(signalCode).toBe("SIGINT");
  }, 15_000);

  test("an interrupted wait exits 0 cleanly, with no signal death", async () => {
    const { exitCode, signalCode } = await runInterrupted("wait");
    expect(signalCode).toBeNull();
    expect(exitCode).toBe(0);
  }, 15_000);
});
