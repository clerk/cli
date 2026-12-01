import { describe, expect, it } from "@effect/vitest";
import { type Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { ERROR_CODE } from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { failureOf, fakePlatform } from "../../test/lib/platform.ts";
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
const runAndCatch = Effect.fn("runAndCatch")(function* (
  input: AsyncIterable<string> | undefined,
  elapse: Duration.Input = "0 millis",
) {
  const program = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(mcpRunProgram(input));
    yield* TestClock.adjust(elapse);
    return yield* Fiber.join(fiber);
  });
  const exit = yield* runCommand(program, fakePlatform().layer, "agent");
  return toFailure(failureOf(exit));
});

describe("mcp run (removed)", () => {
  it.effect("fails with MCP_BRIDGE_REMOVED pointing at `clerk mcp install`", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const error = yield* runAndCatch(undefined);

      expect(error).toMatchObject({ kind: "cli" });
      expect(error).toMatchObject({ code: ERROR_CODE.MCP_BRIDGE_REMOVED });
      expect(error.message).toContain("clerk mcp install");
      expect(captured.out).toBe("");
    }),
  );

  it.effect("answers the client's initialize request with a JSON-RPC error", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const initialize = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      });
      yield* runAndCatch(lines(initialize.slice(0, 10), `${initialize.slice(10)}\n`, "ignored\n"));

      const reply = JSON.parse(captured.out) as {
        jsonrpc: string;
        id: number;
        error: { code: number; message: string };
      };
      expect(reply.jsonrpc).toBe("2.0");
      expect(reply.id).toBe(1);
      expect(reply.error.code).toBe(-32000);
      expect(reply.error.message).toContain("clerk mcp install");
    }),
  );

  it.effect("gives up on stdin that stays open without sending a line", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const error = yield* runAndCatch(neverEnding(), "5 seconds");

      expect(error).toMatchObject({ code: ERROR_CODE.MCP_BRIDGE_REMOVED });
      expect(captured.out).toBe("");
    }),
  );

  it.effect("gives up on an oversized first line", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const error = yield* runAndCatch(neverEnding("x".repeat(70_000)));

      expect(error).toMatchObject({ code: ERROR_CODE.MCP_BRIDGE_REMOVED });
      expect(captured.out).toBe("");
    }),
  );

  it.effect.each<[string, string]>([
    ["a notification (no id)", `${JSON.stringify({ jsonrpc: "2.0", method: "x" })}\n`],
    ["non-JSON input", "hello\n"],
    ["empty input", ""],
  ])("writes nothing to stdout for %s", ([_label, input]) =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const error = yield* runAndCatch(lines(input));

      expect(error).toMatchObject({ code: ERROR_CODE.MCP_BRIDGE_REMOVED });
      expect(captured.out).toBe("");
    }),
  );
});
