import { afterEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { homePath, mcpPlatform } from "../../test/lib/mcp-platform.ts";
import { jsonResponse, type RecordedRequest } from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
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

async function runCheckMcp(
  files: Record<string, string>,
  servers: Record<string, () => Response> = {},
) {
  const platform = mcpPlatform({
    files,
    respond: (request: RecordedRequest) => servers[request.url]?.(),
  });
  const exit = await runCommandEffect(checkMcp(), platform.layer, "human");
  if (!Exit.isSuccess(exit)) throw new Error("checkMcp failed");
  return { result: exit.value, probed: platform.requests.map((r) => r.url) };
}

describe("checkMcp", () => {
  useCaptureLog();

  afterEach(() => {
    _resetMode();
  });

  test("passes as skipped when nothing is installed", async () => {
    const { result, probed } = await runCheckMcp({});

    expect(result).toEqual({
      name: "MCP server",
      status: "pass",
      message: "Skipped (no Clerk MCP entry installed)",
    });
    expect(probed).toEqual([]);
  });

  test("warns naming the client when a config is unreadable, instead of passing as skipped", async () => {
    const { result } = await runCheckMcp({ [CURSOR_CONFIG]: "{ not json" });

    expect(result.status).toBe("warn");
    expect(result.message).toBe("Could not read the MCP config for Cursor");
    expect(result.detail).toContain("Cursor: ");
    expect(result.remedy).toContain("clerk mcp install");
  });

  test("still reports probe failures alongside an unreadable config", async () => {
    const { result } = await runCheckMcp(
      { [CURSOR_CONFIG]: "{ not json", ...configWith(WINDSURF_CONFIG, { serverUrl: LOCAL }) },
      { [LOCAL]: () => new Response("", { status: 502 }) },
    );

    expect(result.status).toBe("warn");
    expect(result.message).toContain("Cursor");
    expect(result.detail).toContain(`${LOCAL}: HTTP 502`);
  });

  test("passes with server names when every distinct URL is reachable, probing each once", async () => {
    const { result, probed } = await runCheckMcp(
      {
        ...configWith(CURSOR_CONFIG, { url: HOSTED }),
        ...configWith(WINDSURF_CONFIG, { serverUrl: HOSTED }),
      },
      { [HOSTED]: initialized },
    );

    expect(result.status).toBe("pass");
    expect(result.message).toBe(`Reachable — Clerk MCP Server (${HOSTED})`);
    expect(probed).toEqual([HOSTED]);
  });

  test("warns about legacy bridge entries, probing only the URL entries", async () => {
    const { result, probed } = await runCheckMcp(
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
  });

  test("passes as reachable (authentication required) when the probe answers 401", async () => {
    // A server-side tightening to 401 must not flag a just-installed entry.
    const { result } = await runCheckMcp(configWith(CURSOR_CONFIG, { url: HOSTED }), {
      [HOSTED]: () => new Response("", { status: 401 }),
    });

    expect(result.status).toBe("pass");
    expect(result.message).toBe(`Reachable — authentication required (${HOSTED})`);
  });

  test("warns with singular wording when the only configured server is unreachable", async () => {
    const { result } = await runCheckMcp(configWith(CURSOR_CONFIG, { url: LOCAL }), {
      [LOCAL]: () => new Response("", { status: 500 }),
    });

    expect(result.status).toBe("warn");
    expect(result.message).toBe(`Configured MCP server is not reachable (${LOCAL})`);
    expect(result.detail).toBe(`${LOCAL}: HTTP 500`);
  });

  test("a healthy first URL does not mask a broken second", async () => {
    const { result } = await runCheckMcp(
      {
        ...configWith(CURSOR_CONFIG, { url: HOSTED }),
        ...configWith(WINDSURF_CONFIG, { serverUrl: LOCAL }),
      },
      { [HOSTED]: initialized },
    );

    expect(result.status).toBe("warn");
    expect(result.message).toBe(`One or more configured MCP servers are not reachable (${LOCAL})`);
  });
});
