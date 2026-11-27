/**
 * `clerk mcp run` — removed in clerk 4.0.
 *
 * clerk 3.x installed this command into editor configs as a stdio bridge to
 * the Clerk remote MCP server. Every supported client now connects to the
 * server by URL and runs the OAuth sign-in itself, so `clerk mcp install`
 * writes a URL entry instead and the bridge is gone. The command stays
 * (hidden) only so an editor still launching it gets an actionable error
 * rather than "unknown command".
 *
 * Editors often show only protocol-level errors, not stderr, so when the
 * first stdin line is a JSON-RPC request (the client's `initialize`) it is
 * answered with a JSON-RPC error carrying the same message. stdout carries
 * nothing else.
 */

import { Duration, Effect, Option } from "effect";
import { ERROR_CODE } from "../../startup/errors.ts";
import { McpError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { isRecord } from "../../startup/objects.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { MCP_DOCS_URL } from "./clients/types.ts";

const REMOVED_MESSAGE =
  "`clerk mcp run` was removed in clerk 4.0. Re-run `clerk mcp install` to switch to the HTTP-based Clerk MCP server.";

// JSON-RPC 2.0 reserves -32000 to -32099 for implementation-defined server errors.
const SERVER_ERROR = -32000;

// A client sends `initialize` as soon as it spawns the server. Give up after
// this long, or on a line this large, so a pipe that stays open without one
// can't hold the stub (and its buffer) forever.
const FIRST_LINE_TIMEOUT = Duration.seconds(5);
const FIRST_LINE_MAX_CHARS = 64 * 1024;

async function scanFirstLine(input: AsyncIterable<Uint8Array | string>): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of input) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    const newline = buffer.indexOf("\n");
    if (newline !== -1) return buffer.slice(0, newline);
    if (buffer.length > FIRST_LINE_MAX_CHARS) return "";
  }
  return buffer;
}

function requestId(line: string): string | number | undefined {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(message)) return undefined;
  const id = (message as { id?: unknown }).id;
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

/**
 * `clerk mcp run` as an Effect program: answers the first JSON-RPC request on
 * `input` (stdin, unless it's a terminal), then fails with
 * `MCP_BRIDGE_REMOVED`.
 */
export const mcpRunProgram = Effect.fn("mcp.run")(function* (
  input: AsyncIterable<Uint8Array | string> | undefined,
) {
  if (input !== undefined) {
    const line = yield* Effect.promise(async () => scanFirstLine(input)).pipe(
      Effect.timeoutOption(FIRST_LINE_TIMEOUT),
      Effect.map(Option.getOrElse(() => "")),
    );
    const id = requestId(line);
    if (id !== undefined) {
      yield* (yield* Log).data(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: SERVER_ERROR, message: REMOVED_MESSAGE },
        }),
      );
    }
  }
  return yield* new McpError({
    message: REMOVED_MESSAGE,
    code: ERROR_CODE.MCP_BRIDGE_REMOVED,
    docsUrl: MCP_DOCS_URL,
  });
});

/**
 * Commander action for the removed `clerk mcp run`.
 */
export async function mcpRun(): Promise<void> {
  // An interactive terminal never sends a request; don't wait on it.
  await runCliEffect(mcpRunProgram(process.stdin.isTTY ? undefined : process.stdin), MainLayer);
}
