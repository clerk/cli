import type { Writable } from "node:stream";
import { drawLog, logSymbols } from "./frame.ts";
import { markDrawn } from "./log.ts";

let outputStream: Writable | undefined;

export function setUiOutput(stream: Writable | undefined) {
  outputStream = stream;
}

export function getUiOutput(): Writable | undefined {
  return outputStream;
}

// Gutter log lines go to stdout unless a UI output is installed.
function write(text: string) {
  markDrawn();
  (outputStream ?? process.stdout).write(text);
}

export const ui = {
  message(msg: string | string[] = []) {
    drawLog(write, msg);
  },
  info(msg: string) {
    drawLog(write, msg, logSymbols.info());
  },
  success(msg: string) {
    drawLog(write, msg, logSymbols.success());
  },
  warn(msg: string) {
    drawLog(write, msg, logSymbols.warn());
  },
  error(msg: string) {
    drawLog(write, msg, logSymbols.error());
  },
  step(msg: string) {
    drawLog(write, msg, logSymbols.step());
  },
};
