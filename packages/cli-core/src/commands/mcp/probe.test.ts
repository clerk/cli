import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { fakePlatform, jsonResponse, type RecordedRequest } from "../../test/lib/platform.ts";
import { probeMcp } from "./probe.ts";

const URL = "https://mcp.clerk.com/mcp";

const INITIALIZE_RESULT = {
  result: { serverInfo: { name: "Clerk MCP Server", version: "0.0.0" } },
  jsonrpc: "2.0",
  id: 1,
};

function sse(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const sseResponse = (payload: unknown) =>
  sse(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);

const probe = Effect.fn("probe")(function* (
  respond: (request: RecordedRequest) => Response | Promise<Response>,
) {
  const platform = fakePlatform({ respond });
  const exit = yield* runCommand(probeMcp(URL), platform.layer, "human");
  if (!Exit.isSuccess(exit)) return yield* Effect.die(new Error("probeMcp failed"));
  return { result: exit.value, requests: platform.requests };
});

describe("probeMcp", () => {
  it.effect.each<[string, () => Response]>([
    ["text/event-stream", () => sseResponse(INITIALIZE_RESULT)],
    ["application/json", () => jsonResponse(INITIALIZE_RESULT)],
  ])("returns ok with the server name via %s", ([_label, response]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = yield* probe(response);

      expect(result).toEqual({ ok: true, status: 200, serverName: "Clerk MCP Server" });
    }),
  );

  it.effect("POSTs an initialize handshake accepting JSON or SSE", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { requests } = yield* probe(() => sseResponse(INITIALIZE_RESULT));

      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ method: "POST", url: URL });
      expect(requests[0]?.headers).toMatchObject({
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      });
      expect(JSON.parse(requests[0]!.body)).toMatchObject({
        jsonrpc: "2.0",
        method: "initialize",
        params: { clientInfo: { name: "clerk-cli" } },
      });
    }),
  );

  it.effect("parses an SSE frame with CRLF line endings", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = yield* probe(() =>
        sse(`event: message\r\ndata: ${JSON.stringify(INITIALIZE_RESULT)}\r\n\r\n`),
      );

      expect(result.ok).toBe(true);
    }),
  );

  it.effect("reassembles an SSE payload split across multiple data lines", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = yield* probe(() =>
        sse(
          `event: message\n` +
            `data: {"result":{"serverInfo":{"name":"Clerk MCP Server"}},\n` +
            `data: "jsonrpc":"2.0","id":1}\n\n`,
        ),
      );

      expect(result).toMatchObject({ ok: true, serverName: "Clerk MCP Server" });
    }),
  );

  it.effect("strips control characters from the server name", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = yield* probe(() =>
        jsonResponse({ result: { serverInfo: { name: "Clerk\u001b[31m MCP" } } }),
      );

      expect(result).toMatchObject({ ok: true, serverName: "Clerk[31m MCP" });
    }),
  );

  it.effect.each<[string, () => Response]>([
    ["the SSE frame has no data line", () => sse("event: message\n\n")],
    ["the SSE data line is malformed JSON", () => sse("event: message\ndata: {broken\n\n")],
  ])("fails when %s", ([_label, response]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = yield* probe(response);

      expect(result).toMatchObject({ ok: false });
    }),
  );

  it.effect("fails when 200 but not an MCP initialize result", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = yield* probe(() => jsonResponse({ hello: "world" }));

      expect(result).toEqual({ ok: false, status: 200, error: "no MCP initialize result" });
    }),
  );

  it.effect("fails on non-2xx, carrying the status", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = yield* probe(() => new Response("nope", { status: 404 }));

      expect(result).toEqual({ ok: false, status: 404 });
    }),
  );

  it.effect.each([[401], [403]])(
    "marks a %i answer as auth-required, not unreachable",
    ([status]) =>
      Effect.gen(function* () {
        yield* captureLog;
        // An auth-gated server answered — it's demonstrably there. The editor runs
        // its own OAuth flow, so doctor must not flag the entry as unreachable.
        const { result } = yield* probe(() => new Response("unauthorized", { status }));

        expect(result).toEqual({ ok: false, status, authRequired: true });
      }),
  );

  it.effect("fails on a network error, carrying the message", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { result } = yield* probe(() => {
        throw new Error("ECONNREFUSED");
      });

      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("ECONNREFUSED") });
    }),
  );

  it.effect("gives up on a server that never answers", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = fakePlatform({ respond: () => new Promise<Response>(() => {}) });
      const program = Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(probeMcp(URL));
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(fiber);
      });

      const exit = yield* runCommand(program, platform.layer, "human");

      expect(exit).toStrictEqual(Exit.succeed({ ok: false, error: "The operation timed out." }));
    }),
  );
});
