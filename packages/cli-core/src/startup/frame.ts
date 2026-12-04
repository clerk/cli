/**
 * The intro/outro frame, its log lines, and the spinner, drawn as the
 * clack-style gutter the CLI has always shown:
 *
 * ```
 * ┌  Linking project
 * │
 * ◇  Fetched applications
 * │
 * └  Done
 * ```
 *
 * Effect-free, since the startup path draws the frame too. Each function
 * takes the `write` it draws through.
 */

import * as color from "./color.ts";

export type Write = (text: string) => void;

export const S_BAR = "│";
export const S_BAR_START = "┌";
export const S_BAR_END = "└";
export const S_STEP_SUBMIT = "◇";
export const S_INFO = "●";
export const S_SUCCESS = "◆";
export const S_WARN = "▲";
export const S_ERROR = "■";

const SPINNER_FRAMES = ["◒", "◐", "◓", "◑"];
const SPINNER_INTERVAL_MS = 80;

/**
 * Colored only for a terminal (or `FORCE_COLOR`), and never with
 * `NO_COLOR`, so a log file or a test capture gets plain text.
 */
const colorsOn = () => {
  if (color.colorDisabled()) return false;
  const force = process.env.FORCE_COLOR;
  if (force !== undefined && force !== "" && force !== "0" && force !== "false") return true;
  return Boolean(process.stdout.isTTY || process.stderr.isTTY);
};
const paint =
  (style: (s: string) => string) =>
  (s: string): string =>
    colorsOn() ? style(s) : s;
const dim = paint(color.dim);
const blue = paint(color.blue);
const green = paint(color.green);
const red = paint(color.red);
const yellow = paint(color.yellow);
const magenta = paint((s) => `\x1b[35m${s}\x1b[0m`);

const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

/** `┌  title` */
export function drawIntro(write: Write, title = "") {
  write(`${dim(S_BAR_START)}  ${title}\n`);
}

/** `│` then `└  message` and a blank line. */
export function drawOutro(write: Write, message = "") {
  write(`${dim(S_BAR)}\n${dim(S_BAR_END)}  ${message}\n\n`);
}

/**
 * A gutter line under a bar: the first line of `message` after `symbol`
 * (the bar itself when there is none), the rest after the bar.
 */
export function drawLog(write: Write, message: string | readonly string[], symbol = dim(S_BAR)) {
  const lines = (typeof message === "string" ? [message] : message).flatMap((part) =>
    part.split("\n"),
  );
  const body = lines.map((line, index) => `${index === 0 ? symbol : dim(S_BAR)}  ${line}`);
  write(`${dim(S_BAR)}\n${body.join("\n")}\n`);
}

export const logSymbols = {
  info: () => blue(S_INFO),
  success: () => green(S_SUCCESS),
  warn: () => yellow(S_WARN),
  error: () => red(S_ERROR),
  step: () => green(S_STEP_SUBMIT),
} as const;

/**
 * A spinner line its owner ends: stopped as a done step (`◇`), an error
 * (`▲`), a cancelled one (`■`), or cleared. It leaves stdin alone, so
 * Ctrl-C reaches the CLI's own interrupt handler.
 */
export interface Indicator {
  start(message: string): void;
  message(message: string): void;
  stop(message: string): void;
  error(message: string): void;
  cancel(message: string): void;
  clear(): void;
}

export function createIndicator(
  write: Write,
  options: { readonly guide?: boolean; readonly columns?: () => number | undefined } = {},
): Indicator {
  let timer: ReturnType<typeof setInterval> | undefined;
  let frame = 0;
  let text = "";
  let drawn: string | undefined;

  // The message without its trailing dots, which the spinner animates instead.
  const setText = (message: string) => {
    text = message.replace(/\.+$/, "");
  };

  // Back to the start of the line(s) the last frame took, cleared to the end.
  const erase = () => {
    if (drawn === undefined) return;
    const columns = options.columns?.() ?? 0;
    const rows = columns > 0 ? Math.max(1, Math.ceil(drawn.length / columns)) : 1;
    write(`${rows > 1 ? `\x1b[${rows - 1}A` : ""}\x1b[1G\x1b[J`);
    drawn = undefined;
  };

  const draw = () => {
    erase();
    const dots = ".".repeat(Math.floor(frame / 8) % 4);
    const plain = `${SPINNER_FRAMES[frame % SPINNER_FRAMES.length]}  ${text}${dots}`;
    write(`${magenta(plain.slice(0, 1))}${plain.slice(1)}`);
    drawn = plain;
    frame++;
  };

  // An exit with the spinner still drawing (`process.exit`, an uncaught error)
  // never reaches `end`. A signal death skips this too: the signal handler
  // shows the cursor itself.
  const showCursorOnExit = () => write(SHOW_CURSOR);

  const end = (line: string | undefined) => {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
    erase();
    if (line !== undefined) write(`${line}\n`);
    write(SHOW_CURSOR);
    process.off("exit", showCursorOnExit);
  };

  return {
    start(message) {
      if (timer !== undefined) return;
      setText(message);
      write(HIDE_CURSOR);
      process.on("exit", showCursorOnExit);
      if (options.guide ?? true) write(`${dim(S_BAR)}\n`);
      // The first frame comes on the first tick, so a step that ends at once
      // leaves only its done line.
      timer = setInterval(draw, SPINNER_INTERVAL_MS);
    },
    message(message) {
      setText(message);
    },
    stop(message) {
      end(`${green(S_STEP_SUBMIT)}  ${message}`);
    },
    error(message) {
      end(`${yellow(S_WARN)}  ${message}`);
    },
    cancel(message) {
      end(`${red(S_ERROR)}  ${message}`);
    },
    clear() {
      end(undefined);
    },
  };
}
