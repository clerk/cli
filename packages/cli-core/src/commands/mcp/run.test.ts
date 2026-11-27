import { afterEach, describe, expect, test } from "bun:test";
import { type Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { _resetMode } from "../../startup/mode.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { failureOf, fakePlatform } from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { mcpRunProgram } from "./run.ts";

async function* lines(...chunks: string[]): AsyncIterable<string> {
  for (const chunk of chunks) yield chunk;
}

// Yields `first` (if given), then blocks forever: a pipe left open with no newline.
async function* neverEnding(first?: string): AsyncIterable<string> {
  if (first !== undefined) yield first;
  await new Promise<never>(() => {});
}

/** Run the stub, letting `elapse` of fake time pass, and return the error it fails with. */
async function runAndCatch(
  input: AsyncIterable<string> | undefined,
  elapse: Duration.Input = "0 millis",
) {
  const program = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(mcpRunProgram(input));
    yield* TestClock.adjust(elapse);
    return yield* Fiber.join(fiber);
  });
  const exit = await runCommandEffect(program, fakePlatform().layer, "agent");
  return toFailure(failureOf(exit));
}

describe("mcp run (removed)", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    _resetMode();
  });

  test("fails with MCP_BRIDGE_REMOVED pointing at `clerk mcp install`", async () => {
    const error = await runAndCatch(undefined);

    expect(error).toMatchObject({ kind: "cli" });
    expect(error).toMatchObject({ code: ERROR_CODE.MCP_BRIDGE_REMOVED });
    expect(error.message).toContain("clerk mcp install");
    expect(captured.out).toBe("");
  });

  test("answers the client's initialize request with a JSON-RPC error", async () => {
    const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await runAndCatch(lines(initialize.slice(0, 10), `${initialize.slice(10)}\n`, "ignored\n"));

    const reply = JSON.parse(captured.out) as {
      jsonrpc: string;
      id: number;
      error: { code: number; message: string };
    };
    expect(reply.jsonrpc).toBe("2.0");
    expect(reply.id).toBe(1);
    expect(reply.error.code).toBe(-32000);
    expect(reply.error.message).toContain("clerk mcp install");
  });

  test("gives up on stdin that stays open without sending a line", async () => {
    const error = await runAndCatch(neverEnding(), "5 seconds");

    expect(error).toMatchObject({ code: ERROR_CODE.MCP_BRIDGE_REMOVED });
    expect(captured.out).toBe("");
  });

  test("gives up on an oversized first line", async () => {
    const error = await runAndCatch(neverEnding("x".repeat(70_000)));

    expect(error).toMatchObject({ code: ERROR_CODE.MCP_BRIDGE_REMOVED });
    expect(captured.out).toBe("");
  });

  test.each([
    ["a notification (no id)", `${JSON.stringify({ jsonrpc: "2.0", method: "x" })}\n`],
    ["non-JSON input", "hello\n"],
    ["empty input", ""],
  ])("writes nothing to stdout for %s", async (_label, input) => {
    const error = await runAndCatch(lines(input));

    expect(error).toMatchObject({ code: ERROR_CODE.MCP_BRIDGE_REMOVED });
    expect(captured.out).toBe("");
  });
});
