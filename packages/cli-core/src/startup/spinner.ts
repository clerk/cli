import { Writable } from "node:stream";
import { intro as clackIntro, outro as clackOutro, spinner as clackSpinner } from "@clack/prompts";
import { isHuman } from "./mode.ts";
import { dim, cyan } from "./color.ts";
import { animateHeader } from "./gradient.ts";
import { isCancelled } from "./signals.ts";
import {
  endsWithNestedFrame,
  isInsideGutter,
  log,
  markDrawn,
  markNestedFrameClosed,
  pushPrefix,
  popPrefix,
} from "./log.ts";
import { getUiOutput } from "./ui.ts";

const S_BAR = "│";
const S_BAR_END = "└";
const PAUSED_INSTRUCTION = "Run this command again to continue.";
const TRANSIENT_SPINNER_DELAY_MS = 250;

/**
 * What a spinner stops with on Ctrl-C, beside clack's cancel symbol (■): the
 * line clack's own SIGINT handler draws for a running spinner.
 */
export const INTERRUPTED = "Canceled";

const logUiOutput = new Writable({
  write(chunk, _encoding, callback) {
    log.ui(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    callback();
  },
});

function getOutput() {
  return getUiOutput() ?? logUiOutput;
}

function writeUi(message: string) {
  markDrawn();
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
  markDrawn();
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
 *
 * A bare "Done" draws nothing when a nested frame's closing bracket is the
 * last thing drawn: that bracket closes this frame too.
 **/
export async function outro(messageOrSteps?: string | readonly string[]) {
  if (!isHuman()) return;
  popPrefix();
  const bare = messageOrSteps === undefined || messageOrSteps === "Done";
  if (bare && endsWithNestedFrame()) return;

  await drawOutro(messageOrSteps);
  if (isInsideGutter()) markNestedFrameClosed();
}

async function drawOutro(messageOrSteps?: string | readonly string[]) {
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

/** A spinner whose owner explicitly ends it at a prompt, result, or phase boundary. */
export function createSpinner(message: string, doneMessage?: string | null) {
  let finished = false;
  const transient = doneMessage === null;
  let s: ReturnType<typeof clackSpinner> | undefined;
  let currentMessage = message;
  const start = () => {
    markDrawn();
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
  // A cancelled step keeps its own message, even when transient.
  const cancel = () => {
    if (!finish()) return;
    s?.stop(message.replace(/\.{3}$/, ""));
  };
  return {
    cancel,
    /** Stop it as Ctrl-C does: "■ Canceled" once drawn, even when transient. */
    interrupt() {
      if (!finish()) return;
      s?.cancel(INTERRUPTED);
    },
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
      if (isCancelled(error)) return cancel();
      if (!finish()) return;
      s?.error("Failed");
    },
  };
}
