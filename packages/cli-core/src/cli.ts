#!/usr/bin/env bun
import { CLI_SIGINT_HANDLER } from "./startup/signals.ts";
import { log } from "./startup/log.ts";
import { CURRENT_VERSION } from "./startup/version.ts";
// Named handler (not an inline arrow) so `webhooks listen` can removeListener it
// to install its own graceful-drain SIGINT handling.
process.on("SIGINT", CLI_SIGINT_HANDLER);

// `clerk --version` answers before the command tree (and Effect) loads.
const args = process.argv.slice(2);
if (args.length > 0 && args.every((arg) => arg === "--version" || arg === "-v")) {
  log.data(CURRENT_VERSION);
  process.exit(0);
}

const { runProgram } = await import("./cli-program.ts");
await runProgram();
