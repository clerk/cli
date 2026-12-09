import { Writable } from "node:stream";
import { intro as clackIntro, outro as clackOutro, spinner as clackSpinner } from "@clack/prompts";
import { isHuman } from "../mode.ts";
import { dim, cyan } from "./color.ts";
import { animateHeader } from "./gradient.ts";
import { isCancelled } from "./signals.ts";
import { log, pushPrefix, popPrefix } from "./log.ts";
import { getUiOutput } from "./ui.ts";

const S_BAR = "│";
const S_BAR_END = "└";
const PAUSED_INSTRUCTION = "Run this command again to continue.";
const TRANSIENT_SPINNER_DELAY_MS = 250;

const logUiOutput = new Writable({
  write(chunk, _encoding, callback) {
    log.ui(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    callback();
  },
});
// Clack hard-wraps spinner frames at `output.columns` (80 when missing), read
// once when the spinner starts. If the terminal is narrower than that width,
// or shrinks below it mid-spin, the terminal re-wraps each frame onto rows
// clack never erases. Capping at 80 keeps frames inside any terminal at least
// 80 wide; narrower terminals get their real width.
// A resize below 80 can still stack frames; AIE-2174 tracks patching clack to
// reread the width each frame.
Object.defineProperty(logUiOutput, "columns", {
  // `||`, not `??`: a PTY with no window size reports 0.
  get: () => Math.min(process.stderr.columns || 80, 80),
});

function getOutput() {
  return getUiOutput() ?? logUiOutput;
}

function writeUi(message: string) {
  const output = getUiOutput();
  if (output) {
    output.write(message);
    return;
  }
  log.ui(message);
}

/** Print intro bracket and arrange for subsequent `log.*` lines to be gutter-prefixed. */
export function intro(title?: string) {
  if (!isHuman()) return;
  clackIntro(title, { output: getOutput() });
  pushPrefix();
}

/**
 * Print outro bracket:
 *
 * ```
 *  │
 *  └  $message
 * ```
 *
 * Then restores normal log output. Pass a string[] to render as next steps
 * after the bracket.
 **/
export async function outro(messageOrSteps?: string | readonly string[]) {
  if (!isHuman()) return;
  popPrefix();

  if (Array.isArray(messageOrSteps)) {
    const body = `${messageOrSteps.map((step) => `   ${cyan("→")} ${step}`).join("\n")}\n\n`;
    await animateHeader({
      prefix: `${dim(S_BAR_END)}  `,
      label: "Next steps",
      fallback: dim,
      body,
      write: writeUi,
    });
    return;
  }

  clackOutro(typeof messageOrSteps === "string" ? messageOrSteps : "Done", {
    output: getOutput(),
  });
}

/** Print a paused outro with the instruction needed to resume later. */
export function pausedOutro(instruction = PAUSED_INSTRUCTION) {
  if (!isHuman()) return;
  popPrefix();
  writeUi(`${dim(S_BAR)}\n`);
  writeUi(`${dim(S_BAR_END)}  Paused\n`);
  writeUi(`   ${cyan("→")} ${instruction}\n\n`);
}

/** Print a bar separator: │ */
export function bar() {
  if (!isHuman()) return;
  writeUi(`${dim(S_BAR)}\n`);
}

export type SpinnerControls = {
  update(message: string): void;
};

/**
 * Controls for commands wrapped by {@link withGutter}.
 */
export type GutterControls = {
  setNextSteps(steps: readonly string[]): void;
};

/**
 * Run a command inside an intro/outro gutter and guarantee the gutter closes.
 */
export async function withGutter<T>(
  title: string,
  fn: (controls: GutterControls) => Promise<T>,
  options?: { skip?: boolean },
): Promise<T> {
  let nextSteps: readonly string[] | undefined;
  const controls: GutterControls = {
    setNextSteps(steps) {
      // Empty is ignored rather than stored: `outro([])` would render the
      // "Next steps" header with no bullets under it. Matches printNextSteps.
      if (steps.length > 0) nextSteps = steps;
    },
  };

  if (options?.skip || !isHuman()) return fn(controls);

  intro(title);
  try {
    const result = await fn(controls);
    await outro(nextSteps);
    return result;
  } catch (error) {
    if (isCancelled(error)) {
      pausedOutro();
    } else {
      await outro("Failed");
    }
    throw error;
  }
}

/** A spinner whose owner explicitly ends it at a prompt, result, or phase boundary. */
export function createSpinner(message: string, doneMessage?: string | null) {
  let finished = false;
  const transient = doneMessage === null;
  let s: ReturnType<typeof clackSpinner> | undefined;
  let currentMessage = message;
  const start = () => {
    s = clackSpinner({
      output: getOutput(),
      ...(transient && { withGuide: false }),
    });
    s.start(currentMessage);
  };
  // Delay the indicator, not the work. Fast phases never touch the terminal.
  const timer = isHuman() && transient ? setTimeout(start, TRANSIENT_SPINNER_DELAY_MS) : undefined;
  if (isHuman() && !transient) start();
  const finish = () => {
    if (finished) return false;
    finished = true;
    clearTimeout(timer);
    return true;
  };
  return {
    update(nextMessage: string) {
      if (finished) return;
      currentMessage = nextMessage;
      s?.message(nextMessage);
    },
    stop() {
      if (!finish()) return;
      if (transient) s?.clear();
      else s?.stop(doneMessage ?? message.replace(/\.{3}$/, ""));
    },
    fail(error: unknown) {
      if (!finish()) return;
      if (isCancelled(error)) s?.stop(message.replace(/\.{3}$/, ""));
      else s?.error("Failed");
    },
  };
}

export async function withSpinner<T>(
  message: string,
  fn: (controls: SpinnerControls) => Promise<T>,
  doneMessage?: string | null,
): Promise<T> {
  if (!isHuman()) return fn({ update: () => {} });

  const s = createSpinner(message, doneMessage);
  try {
    const result = await fn({ update: s.update });
    s.stop();
    return result;
  } catch (error) {
    // An interrupt aborts whatever the spinner was waiting on, so the rejection
    // arrives here first. Rendering "Failed" for a cancel the user asked for is
    // wrong, and it prints before the SIGINT handler finishes exiting.
    s.fail(error);
    throw error;
  }
}
