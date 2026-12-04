import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { DEFAULT_MCP_URL, homePath, mcpPlatform } from "../../test/lib/mcp-platform.ts";
import { captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import { mcpListProgram } from "./list.ts";

const CURSOR_CONFIG = homePath(".cursor", "mcp.json");

const cursorConfig = (servers: Record<string, unknown>) => ({
  [CURSOR_CONFIG]: JSON.stringify({ mcpServers: servers }),
});

const LEGACY_SHAPE = { command: "clerk", args: ["mcp", "run"] };

function runList(files: Record<string, string> = {}, mode: "human" | "agent" = "agent") {
  return runCommandEffect(mcpListProgram({}), mcpPlatform({ files }).layer, mode);
}

describe("mcp list", () => {
  const captured = useCaptureLog();
  let uiCapture: ReturnType<typeof captureUi>;

  beforeEach(() => {
    uiCapture = captureUi();
    uiCapture.install();
  });

  afterEach(() => {
    uiCapture.teardown();
    _resetMode();
  });

  test("returns empty entries and failures when no clients have entries", async () => {
    const exit = await runList();

    expect(exit).toStrictEqual(Exit.succeed(undefined));
    expect(JSON.parse(captured.out)).toEqual({ entries: [], failures: [] });
  });

  test("returns a Clerk entry with its client and config path", async () => {
    await runList(cursorConfig({ clerk: { url: DEFAULT_MCP_URL } }));

    expect(JSON.parse(captured.out)).toEqual({
      entries: [
        {
          client: "cursor",
          configPath: CURSOR_CONFIG,
          name: "clerk",
          url: DEFAULT_MCP_URL,
          legacy: false,
        },
      ],
      failures: [],
    });
  });

  test("reports an unreadable config as a structural failure, not an empty list", async () => {
    // A corrupt config is not "nothing installed" — a registered entry may be
    // hiding inside it. JSON/agent consumers must see the failure structurally,
    // matching the `failures` array install/uninstall already emit.
    await runList({ [CURSOR_CONFIG]: "{ not json" });

    const payload = JSON.parse(captured.out) as { entries: unknown[]; failures: unknown[] };
    expect(payload.entries).toEqual([]);
    expect(payload.failures).toEqual([
      { client: "cursor", error: expect.stringContaining("JSON") },
    ]);
    expect(captured.err).toContain("Cursor: could not read MCP config");
  });

  test("human-mode unreadable config warns instead of claiming nothing is installed", async () => {
    await runList({ [CURSOR_CONFIG]: "{ not json" }, "human");

    expect(uiCapture.out).not.toContain("No Clerk MCP entries");
    expect(uiCapture.out).toContain("could not be read");
  });

  test("human-mode empty state shows the hint on the prompt rail, nothing to stdout", async () => {
    await runList({}, "human");

    expect(captured.out).toBe("");
    expect(uiCapture.out).toContain("No Clerk MCP entries");
  });

  test("reports a legacy bridge entry with legacy: true", async () => {
    await runList(cursorConfig({ clerk: LEGACY_SHAPE }));

    const payload = JSON.parse(captured.out) as { entries: unknown[] };
    expect(payload.entries).toEqual([
      expect.objectContaining({
        client: "cursor",
        name: "clerk",
        url: DEFAULT_MCP_URL,
        legacy: true,
      }),
    ]);
  });

  test("human-mode marks legacy entries and points at `clerk mcp install`", async () => {
    await runList(cursorConfig({ clerk: LEGACY_SHAPE }), "human");

    expect(uiCapture.out).toContain("clerk mcp run (legacy)");
    expect(uiCapture.out).toContain("clerk mcp install");
  });

  test("human-mode renders the table and next steps", async () => {
    await runList(cursorConfig({ clerk: { url: DEFAULT_MCP_URL } }), "human");

    // Table, count, and the outro next-steps all render on the clack prompt
    // rail; with captureUi installed, intro/outro write to that stream too.
    expect(uiCapture.out).toContain("cursor");
    expect(uiCapture.out).toContain(DEFAULT_MCP_URL);
    expect(uiCapture.out).toContain("1 entry");
    expect(uiCapture.out).toContain("Next steps");
    expect(uiCapture.out).toContain("clerk doctor");
  });
});
