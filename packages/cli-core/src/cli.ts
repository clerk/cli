#!/usr/bin/env bun
import { registerSignalHandlers } from "./startup/signals.ts";
import { log } from "./startup/log.ts";
import { CURRENT_VERSION } from "./startup/version.ts";
registerSignalHandlers();

// `clerk --version` answers before the command tree (and Effect) loads.
const args = process.argv.slice(2);
if (args.length > 0 && args.every((arg) => arg === "--version" || arg === "-v")) {
  log.data(CURRENT_VERSION);
  process.exit(0);
}

const { runProgram } = await import("./cli-program.ts");
await runProgram();
