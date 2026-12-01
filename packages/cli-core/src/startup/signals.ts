/**
 * Signal handling: Ctrl-C (SIGINT), SIGTERM, and SIGHUP.
 *
 * All three run the same sequence, so an interrupted program's scope finalizers
 * run (and kill the children it spawned, which have their own process group and
 * would otherwise outlive the CLI) before the CLI dies from the signal it got:
 * 130, 143, or 129. The rest of this comment is about Ctrl-C alone.
 *
 * The exit code depends on what the CLI was doing when the interrupt arrived:
 * only *waiting on a human* is a clean exit (0), because nothing was in
 * progress to lose. Everything else — a request, a timer, a poll interval, the
 * bookkeeping tail after the command's output is on screen — is an operation,
 * and exits 130.
 *
 * Everything is work unless it says otherwise; the two human-wait seams call
 * {@link whileAwaitingUser}. A timer is deliberately *not* one of them: a poll
 * loop that sleeps between requests is still an operation in progress, and
 * classifying its sleep as idle made `clerk deploy status` report a deploy as
 * complete when the user interrupted it mid-countdown.
 */

import { setMaxListeners } from "node:events";

import { EXIT_CODE } from "./errors.ts";
import { failureOfThrown } from "./failure.ts";
import { log } from "./log.ts";

/** The signals the CLI cleans up after, and the exit code a shell shows for each. */
const SIGNAL_EXIT_CODES = {
  SIGINT: EXIT_CODE.SIGINT,
  SIGTERM: EXIT_CODE.SIGTERM,
  SIGHUP: EXIT_CODE.SIGHUP,
} as const;

export type InterruptSignalName = keyof typeof SIGNAL_EXIT_CODES;

const SIGNAL_NAMES = Object.keys(SIGNAL_EXIT_CODES) as InterruptSignalName[];

/** Telemetry budget on Ctrl-C — the user wants their shell back. */
const INTERRUPT_FLUSH_MS = 250;

/**
 * How long an interrupted program's finalizers get to drain in-flight work —
 * `webhooks listen` waits this long for its forwards before giving up on them.
 */
export const SHUTDOWN_DRAIN_MS = 2_000;

/**
 * The most a Ctrl-C waits on {@link holdExitUntilSettled} before reporting and
 * exiting anyway. A finalizer that stalls (a hung socket close, an unbounded
 * request) would otherwise hold the first Ctrl-C forever. Kept short so a
 * stalled cleanup still gives the user their shell back within 250ms. A hold
 * that drains on purpose, as `webhooks listen` does for
 * {@link SHUTDOWN_DRAIN_MS}, passes its own budget instead.
 */
export const INTERRUPT_HOLD_MS = 250;

/**
 * Set by tests that need `exitInterrupted` to stay observable. Re-raising is a
 * real `process.kill`, which a stubbed `process.exit` cannot intercept, so a
 * test that reaches it would take the runner down. Deliberately CLI-namespaced:
 * keying this off `NODE_ENV` would let any ambient `NODE_ENV=test` silently
 * disable the signal-death contract for a real user.
 */
const NO_RERAISE_ENV = "CLERK_CLI_NO_SIGNAL_RERAISE";

/**
 * Every `loggedFetch` that brings its own signal composes it with this one via
 * `AbortSignal.any`, which registers a listener here that only clears when the
 * derived signal is collected. `webhooks forward` passes a per-delivery
 * `AbortSignal.timeout` and deliveries run concurrently, so a burst would trip
 * the default max-listeners warning. Unbounded observers are the design here,
 * so say so rather than leaking a warning to the user.
 */
function newInterruptController(): AbortController {
  const next = new AbortController();
  setMaxListeners(0, next.signal);
  return next;
}

let controller = newInterruptController();
let waits = 0;
let interrupted: number | null = null;
/** Each hold and its own budget; `undefined` waits the default {@link INTERRUPT_HOLD_MS}. */
const holds = new Map<Promise<unknown>, number | undefined>();

/**
 * Threaded into every abortable primitive (`loggedFetch`, `runCliEffect`) and aborted
 * only by {@link CLI_SIGNAL_HANDLER}, so in-flight work stops when the user
 * interrupts rather than when the process finally dies.
 *
 * A function, not a value: `_resetInterruptState` swaps the controller between
 * tests, and a captured `const` would hand out a permanently-aborted signal.
 */
export function interruptSignal(): AbortSignal {
  return controller.signal;
}

/**
 * Wrap a stretch of time the CLI spends doing nothing but waiting on a human —
 * the browser sign-in round-trip and the `$EDITOR` round-trip. Ctrl-C during
 * one of these exits 0; everything not wrapped is work, and exits 130.
 *
 * Named for the human on purpose. The predecessor was called `whileWaiting`,
 * and `sleep()` read as an obvious "wait" and got wrapped — which is how a poll
 * loop came to report success when it was interrupted. If the thing being
 * awaited is a timer or a request rather than a person, it does not belong
 * here.
 *
 * Prompts and pickers deliberately do not need this: a prompt holds the
 * terminal in raw mode, so no SIGINT is delivered at all and cancelling one
 * already surfaces as a `UserAbortError`.
 */
export async function whileAwaitingUser<T>(work: Promise<T>): Promise<T> {
  const end = beginAwaitingUser();
  try {
    return await work;
  } finally {
    end();
  }
}

/**
 * The bracket form of {@link whileAwaitingUser}, for a wait that is not a
 * promise (the Effect callback server waits on a `Deferred`). Returns the
 * function that ends the wait; calling it more than once ends it once.
 */
export function beginAwaitingUser(): () => void {
  waits++;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    waits--;
  };
}

/**
 * Keep a Ctrl-C from reporting and exiting until `work` settles, so whatever
 * `work` runs on the way out (an interrupted Effect program's finalizers, such
 * as `webhooks listen` draining its in-flight forwards) finishes first. The
 * wait is capped at `ms`, {@link INTERRUPT_HOLD_MS} by default, and a second
 * Ctrl-C still quits immediately.
 *
 * Returns `work` so call sites can wrap the promise they already return.
 */
export async function holdExitUntilSettled<T>(work: Promise<T>, ms?: number): Promise<T> {
  holds.set(work, ms);
  const release = () => holds.delete(work);
  work.then(release, release);
  return work;
}

/**
 * Cancel everything holding {@link interruptSignal}, so in-flight requests stop
 * when the user interrupts rather than when the process finally dies.
 */
export function abortInFlight(): void {
  controller.abort();
}

/** The code a Ctrl-C settled on, or null if none has arrived. */
export const interruptedExitCode = (): number | null => interrupted;

/** A cancelled run is not a failed one, whether the user cancelled a prompt or pressed Ctrl-C. */
export function isCancelled(error: unknown): boolean {
  return failureOfThrown(error).kind === "abort" || interruptedExitCode() !== null;
}

/**
 * Record that a signal arrived and latch the code it settled on. Only a Ctrl-C
 * during a human wait is a cancel: SIGTERM and SIGHUP are never the user
 * declining the thing on screen.
 */
export function beginInterrupt(signal: InterruptSignalName = "SIGINT"): number {
  interrupted ??= signal === "SIGINT" && waits > 0 ? EXIT_CODE.SUCCESS : SIGNAL_EXIT_CODES[signal];
  return interrupted;
}

/**
 * Exit with `code`. For a signal's code (130, 143, 129) that means *dying from
 * that signal* rather than exiting with the number: only a real signal death sets `WIFSIGNALED`, which is what a wrapping
 * shell script inspects to decide whether to stop. `process.exit(130)` sets
 * `WIFEXITED` instead and the script keeps going.
 *
 * Only re-raises once {@link beginInterrupt} has run — you may only claim to
 * die from a signal you actually received.
 *
 * Windows' default SIGINT action exits 3 rather than following the 128+N
 * convention, and clerk.exe is a release target, so it plain-exits there.
 */
export function exitInterrupted(code: number): never {
  const signal = SIGNAL_NAMES.find((name) => SIGNAL_EXIT_CODES[name] === code);
  // `return` rather than a bare call: tests stub `process.exit` with a no-op,
  // and falling through to `process.kill` below would take the runner down for
  // real. Nothing after this line may run unless we mean to die by signal.
  if (
    signal === undefined ||
    interrupted === null ||
    process.platform === "win32" ||
    process.env[NO_RERAISE_ENV]
  ) {
    return process.exit(code);
  }
  process.removeAllListeners(signal); // restore the default disposition
  process.kill(process.pid, signal);
  return process.exit(code); // unreachable in practice; keeps the `never`
}

/**
 * Report the interrupted run, then exit by the route `code` calls for.
 *
 * The single owner of that ordering. `webhooks listen` once handled its own
 * Ctrl-C to drain in-flight forwards and reached `exitInterrupted` directly —
 * leaving the one command most likely to actually receive a SIGINT as the one
 * that never reported it. It now drains through {@link holdExitUntilSettled}.
 *
 * `finalizeAndSendTelemetry` is imported lazily so this module stays a leaf.
 * `loggedFetch` needs `interruptSignal`, so a static import would be a cycle,
 * and it would drag telemetry's whole dependency tree into everything that
 * handles signals.
 */
export async function reportAndExitInterrupted(code: number): Promise<never> {
  const { finalizeAndSendTelemetry } = await import("./telemetry.ts");
  // `true`: this is the shutdown flush, the one send that reports the very
  // interrupt that triggered it, so it must not be aborted by that interrupt.
  await finalizeAndSendTelemetry({ outcome: "abort", exitCode: code }, INTERRUPT_FLUSH_MS, true);
  return exitInterrupted(code);
}

/**
 * The interrupt sequence itself.
 *
 * Async on purpose: awaiting the telemetry flush keeps the event loop alive
 * long enough to report the interrupted run, which `process.exit` from a
 * synchronous handler never could. A second Ctrl-C during that window quits
 * immediately.
 *
 * Exported for testing; the process registers {@link CLI_SIGNAL_HANDLER}.
 * `holdMs` caps the wait on a {@link holdExitUntilSettled} that brought no
 * budget of its own; tests shorten it.
 *
 * A second Ctrl-C quits at once. A repeated SIGTERM or SIGHUP does not: a
 * closing terminal and a supervisor can each deliver several together, and
 * quitting on the second would skip the cleanup the first one started.
 */
export const runInterruptSequence = async (
  holdMs = INTERRUPT_HOLD_MS,
  signal: InterruptSignalName = "SIGINT",
): Promise<void> => {
  if (interrupted !== null) {
    return signal === "SIGINT" ? exitInterrupted(interrupted) : undefined;
  }
  const code = beginInterrupt(signal);
  abortInFlight();
  restoreTerminal(signal);
  await settleHolds(holdMs);
  await reportAndExitInterrupted(code);
};

function restoreTerminal(signal: InterruptSignalName): void {
  // A hung-up terminal fails every write to it, and an unhandled stream error
  // would end the process before the finalizers run.
  if (signal === "SIGHUP") {
    process.stdout.on("error", noop);
    process.stderr.on("error", noop);
  }
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  } catch (error) {
    log.debug(`signals: could not leave raw mode — ${String(error)}`);
  }
  // A spinner or prompt hid the cursor, and its cleanup may not run before
  // the exit. Only worth emitting to a terminal; in a pipe or CI log it is
  // just noise.
  if (process.stderr.isTTY) log.ui("\x1b[?25h");
}

/** Wait for every hold to settle, or for its budget (`defaultMs` if it has none) to pass. */
async function settleHolds(defaultMs: number): Promise<void> {
  await Promise.all([...holds].map(async ([work, ms]) => settleHold(work, ms ?? defaultMs)));
}

async function settleHold(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      log.debug(`signals: gave up waiting on a finalizer after ${ms}ms`);
      resolve();
    }, ms);
  });
  try {
    await Promise.race([work.then(noop, noop), budget]);
  } finally {
    clearTimeout(timer);
  }
}

const noop = (): void => {};

/**
 * The CLI's listener for every signal it cleans up after. Named (not an inline
 * arrow) so it can be added and removed by identity.
 *
 * Synchronous because `process.on` discards a listener's return value: handing
 * it {@link runInterruptSequence} directly would leave a rejection — a failed
 * telemetry import, a throwing flush — as an unhandled rejection *during
 * shutdown*, where the user sees a stack trace instead of their shell back. The
 * fallback still exits by the route the interrupt calls for.
 */
export const CLI_SIGNAL_HANDLER = (signal: InterruptSignalName = "SIGINT"): void => {
  runInterruptSequence(INTERRUPT_HOLD_MS, signal).catch((error: unknown) => {
    log.debug(`signals: interrupt sequence failed — ${String(error)}`);
    try {
      exitInterrupted(interrupted ?? SIGNAL_EXIT_CODES[signal]);
    } catch {
      // The fallback is the one thing here that may not fail: `exitInterrupted`
      // re-raises through `process.kill`, which can throw (EPERM, ESRCH), and a
      // throw from this handler rejects the `.catch` chain — landing as exactly
      // the unhandled-rejection-during-shutdown this wrapper exists to prevent.
      // Plain-exit instead: the code is still right, only `WIFSIGNALED` is lost.
      process.exit(interrupted ?? SIGNAL_EXIT_CODES[signal]);
    }
  });
};

/** Route every signal the CLI cleans up after to {@link CLI_SIGNAL_HANDLER}. */
export function registerSignalHandlers(): void {
  for (const signal of SIGNAL_NAMES) process.on(signal, CLI_SIGNAL_HANDLER);
}

/** Test-only: clear every latch, including the controller the signal comes from. */
export function _resetInterruptState(): void {
  controller = newInterruptController();
  waits = 0;
  interrupted = null;
  holds.clear();
}
