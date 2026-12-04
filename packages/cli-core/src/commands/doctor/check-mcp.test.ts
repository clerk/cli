import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { homePath, mcpPlatform } from "../../test/lib/mcp-platform.ts";
import { jsonResponse, type RecordedRequest } from "../../test/lib/platform.ts";
import { checkMcp } from "./check-mcp.ts";

const HOSTED = "https://mcp.clerk.com/mcp";
const LOCAL = "http://localhost:9000/mcp";
const CURSOR_CONFIG = homePath(".cursor", "mcp.json");
const WINDSURF_CONFIG = homePath(".codeium", "windsurf", "mcp_config.json");
const LEGACY_SHAPE = { command: "clerk", args: ["mcp", "run"] };

const configWith = (path: string, clerk: unknown) => ({
  [path]: JSON.stringify({ mcpServers: { clerk } }),
});

const initialized = () =>
  jsonResponse({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "Clerk MCP Server" } } });

const runCheckMcp = Effect.fn("runCheckMcp")(function* (
  files: Record<string, string>,
  servers: Record<string, () => Response> = {},
) {
  yield* captureLog;
  const platform = mcpPlatform({
    files,
    respond: (request: RecordedRequest) => servers[request.url]?.(),
  });
  const exit = yield* runCommand(checkMcp(), platform.layer, "human");
  if (!Exit.isSuccess(exit)) return yield* Effect.die(new Error("checkMcp failed"));
  return { result: exit.value, probed: platform.requests.map((r) => r.url) };
});

describe("checkMcp", () => {
  it.effect("passes as skipped when nothing is installed", () =>
    Effect.gen(function* () {
      const { result, probed } = yield* runCheckMcp({});

      expect(result).toEqual({
        name: "MCP server",
        status: "pass",
        message: "Skipped (no Clerk MCP entry installed)",
      });
      expect(probed).toEqual([]);
    }),
  );

  it.effect(
    "warns naming the client when a config is unreadable, instead of passing as skipped",
    () =>
      Effect.gen(function* () {
        const { result } = yield* runCheckMcp({ [CURSOR_CONFIG]: "{ not json" });

        expect(result.status).toBe("warn");
        expect(result.message).toBe("Could not read the MCP config for Cursor");
        expect(result.detail).toContain("Cursor: ");
        expect(result.remedy).toContain("clerk mcp install");
      }),
  );

  it.effect("still reports probe failures alongside an unreadable config", () =>
    Effect.gen(function* () {
      const { result } = yield* runCheckMcp(
        { [CURSOR_CONFIG]: "{ not json", ...configWith(WINDSURF_CONFIG, { serverUrl: LOCAL }) },
        { [LOCAL]: () => new Response("", { status: 502 }) },
      );

      expect(result.status).toBe("warn");
      expect(result.message).toContain("Cursor");
      expect(result.detail).toContain(`${LOCAL}: HTTP 502`);
    }),
  );

  it.effect(
    "passes with server names when every distinct URL is reachable, probing each once",
    () =>
      Effect.gen(function* () {
        const { result, probed } = yield* runCheckMcp(
          {
            ...configWith(CURSOR_CONFIG, { url: HOSTED }),
            ...configWith(WINDSURF_CONFIG, { serverUrl: HOSTED }),
          },
          { [HOSTED]: initialized },
        );

        expect(result.status).toBe("pass");
        expect(result.message).toBe(`Reachable — Clerk MCP Server (${HOSTED})`);
        expect(probed).toEqual([HOSTED]);
      }),
  );

  it.effect("warns about legacy bridge entries, probing only the URL entries", () =>
    Effect.gen(function* () {
      const { result, probed } = yield* runCheckMcp(
        {
          ...configWith(CURSOR_CONFIG, LEGACY_SHAPE),
          ...configWith(WINDSURF_CONFIG, { serverUrl: HOSTED }),
        },
        { [HOSTED]: initialized },
      );

      expect(result.status).toBe("warn");
      expect(result.message).toBe("Legacy `clerk mcp run` entries no longer connect (cursor)");
      expect(result.remedy).toContain("clerk mcp install");
      expect(probed).toEqual([HOSTED]);
    }),
  );

  it.effect("passes as reachable (authentication required) when the probe answers 401", () =>
    Effect.gen(function* () {
      // A server-side tightening to 401 must not flag a just-installed entry.
      const { result } = yield* runCheckMcp(configWith(CURSOR_CONFIG, { url: HOSTED }), {
        [HOSTED]: () => new Response("", { status: 401 }),
      });

      expect(result.status).toBe("pass");
      expect(result.message).toBe(`Reachable — authentication required (${HOSTED})`);
    }),
  );

  it.effect("warns with singular wording when the only configured server is unreachable", () =>
    Effect.gen(function* () {
      const { result } = yield* runCheckMcp(configWith(CURSOR_CONFIG, { url: LOCAL }), {
        [LOCAL]: () => new Response("", { status: 500 }),
      });

      expect(result.status).toBe("warn");
      expect(result.message).toBe(`Configured MCP server is not reachable (${LOCAL})`);
      expect(result.detail).toBe(`${LOCAL}: HTTP 500`);
    }),
  );

  it.effect("a healthy first URL does not mask a broken second", () =>
    Effect.gen(function* () {
      const { result } = yield* runCheckMcp(
        {
          ...configWith(CURSOR_CONFIG, { url: HOSTED }),
          ...configWith(WINDSURF_CONFIG, { serverUrl: LOCAL }),
        },
        { [HOSTED]: initialized },
      );

      expect(result.status).toBe("warn");
      expect(result.message).toBe(
        `One or more configured MCP servers are not reachable (${LOCAL})`,
      );
    }),
  );
});
