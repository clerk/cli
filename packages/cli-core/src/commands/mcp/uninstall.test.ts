import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Exit } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import { _setConfigDir } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  binPath,
  DEFAULT_MCP_URL,
  homePath,
  type McpPlatformOptions,
  mcpPlatform,
  readJson,
} from "../../test/lib/mcp-platform.ts";
import { failureOf, type ProcessResult, type SpawnedCommand } from "../../test/lib/platform.ts";
import { captureTelemetryPayload, useCaptureLog } from "../../test/lib/stubs.ts";
import type { McpOptions } from "./shared.ts";
import { mcpUninstallProgram } from "./uninstall.ts";

const RUN_SHAPE = { command: "clerk", args: ["mcp", "run"] };
const CURSOR_CONFIG = homePath(".cursor", "mcp.json");
const WINDSURF_CONFIG = homePath(".codeium", "windsurf", "mcp_config.json");
const CLAUDE_CONFIG = homePath(".claude.json");

const servers = (entries: Record<string, unknown>) => JSON.stringify({ mcpServers: entries });

// Cursor and Windsurf each holding the `clerk` entry `clerk mcp install` writes.
const CURSOR_INSTALLED = servers({ clerk: { url: DEFAULT_MCP_URL } });
const WINDSURF_INSTALLED = servers({ clerk: { serverUrl: DEFAULT_MCP_URL } });
const BOTH_INSTALLED = {
  [CURSOR_CONFIG]: CURSOR_INSTALLED,
  [WINDSURF_CONFIG]: WINDSURF_INSTALLED,
};

type RunOptions = Omit<McpPlatformOptions, "spawn"> & {
  mode?: "human" | "agent";
  /** Scripted client CLIs; `files` is the live fake filesystem, for CLIs that edit their config. */
  spawn?: (command: SpawnedCommand, files: Record<string, string>) => ProcessResult | undefined;
};

async function runUninstall(
  options: McpOptions,
  { mode = "agent", spawn, ...rest }: RunOptions = {},
) {
  let files: Record<string, string> = {};
  const platform = mcpPlatform({ ...rest, spawn: spawn && ((command) => spawn(command, files)) });
  files = platform.files;
  const exit = await runCommandEffect(mcpUninstallProgram(options), platform.layer, mode);
  return { exit, ...platform };
}

describe("mcp uninstall", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    _resetMode();
  });

  const payload = <T>() => JSON.parse(captured.out) as T;

  test("removing the only entry leaves no trace under mcpServers", async () => {
    const { files } = await runUninstall(
      { client: ["cursor"] },
      { files: { [CURSOR_CONFIG]: servers({ clerk: { url: DEFAULT_MCP_URL } }) } },
    );

    // Removing the only entry drops the now-empty `mcpServers` key entirely
    // rather than leaving `{ "mcpServers": {} }` behind.
    expect(readJson(files, CURSOR_CONFIG)).toEqual({});
  });

  test("emits JSON results on stdout in agent mode", async () => {
    const { exit } = await runUninstall(
      { client: ["cursor"] },
      { files: { [CURSOR_CONFIG]: servers({ clerk: { url: DEFAULT_MCP_URL } }) } },
    );

    expect(exit).toStrictEqual(Exit.succeed(undefined));
    expect(payload<unknown>()).toEqual({
      name: "clerk",
      results: [{ client: "cursor", configPath: CURSOR_CONFIG, removed: true }],
      failures: [],
    });
  });

  test("also removes legacy bridge entries saved under other names", async () => {
    const { files } = await runUninstall(
      { client: ["cursor"] },
      {
        files: {
          [CURSOR_CONFIG]: servers({
            "clerk-dev": RUN_SHAPE,
            other: { url: "https://x.test/mcp" },
          }),
        },
      },
    );

    expect(payload<{ results: unknown[] }>().results).toEqual([
      expect.objectContaining({ client: "cursor", removed: true }),
    ]);
    expect(readJson(files, CURSOR_CONFIG)).toEqual({
      mcpServers: { other: { url: "https://x.test/mcp" } },
    });
  });

  test("keeps the client successful when a legacy entry can't be removed", async () => {
    // The named entry goes; the other-name bridge's removal fails.
    await runUninstall(
      { client: ["claude"] },
      {
        binaries: ["claude"],
        files: {
          [CLAUDE_CONFIG]: servers({
            clerk: { type: "http", url: DEFAULT_MCP_URL },
            "clerk-dev": RUN_SHAPE,
          }),
        },
        spawn: ({ args }, live) => {
          if (args.at(-1) === "clerk-dev") return { exitCode: 1, stderr: "boom" };
          live[CLAUDE_CONFIG] = servers({ "clerk-dev": RUN_SHAPE });
          return {};
        },
      },
    );

    const result = payload<{ results: unknown[]; failures: unknown[] }>();
    expect(result.results).toEqual([
      expect.objectContaining({ client: "claude", removed: true, legacyRemaining: ["clerk-dev"] }),
    ]);
    expect(result.failures).toEqual([]);
    expect(captured.err).toContain("could not remove the legacy `clerk-dev` entry");
  });

  test("delegates Claude Code removal to `claude mcp remove`", async () => {
    const { spawned } = await runUninstall(
      { client: ["claude"] },
      {
        binaries: ["claude"],
        files: { [CLAUDE_CONFIG]: servers({ clerk: { type: "http", url: DEFAULT_MCP_URL } }) },
        // The CLI mutates its own config; the removal is re-read and verified.
        spawn: (_command, live) => {
          live[CLAUDE_CONFIG] = servers({});
          return {};
        },
      },
    );

    expect(payload<{ results: unknown[] }>().results).toEqual([
      expect.objectContaining({ client: "claude", removed: true }),
    ]);
    expect(spawned).toEqual([
      { command: binPath("claude"), args: ["mcp", "remove", "--scope", "user", "clerk"] },
    ]);
  });

  test("removes the healthy client and warns when another's config is corrupt", async () => {
    await runUninstall(
      { client: ["cursor", "windsurf"] },
      {
        files: {
          [CURSOR_CONFIG]: "{ not json",
          [WINDSURF_CONFIG]: WINDSURF_INSTALLED,
        },
      },
    );

    const result = payload<{ results: unknown[]; failures: unknown[] }>();
    expect(result.results).toEqual([
      expect.objectContaining({ client: "windsurf", removed: true }),
    ]);
    expect(result.failures).toEqual([expect.objectContaining({ client: "cursor" })]);
    expect(captured.err).toContain("Cursor:");
  });

  test("agent mode: reports removed:false when nothing is registered (no error)", async () => {
    const { exit } = await runUninstall({ client: ["cursor"] });

    expect(exit).toStrictEqual(Exit.succeed(undefined));
    expect(payload<{ results: unknown[] }>().results).toEqual([
      expect.objectContaining({ client: "cursor", removed: false }),
    ]);
  });

  test("agent mode: targets every client without a binary for absent CLI entries", async () => {
    const { spawned, files } = await runUninstall({}, { files: BOTH_INSTALLED });

    expect(spawned).toEqual([]);
    expect(readJson(files, CURSOR_CONFIG)).toEqual({});
    expect(readJson(files, WINDSURF_CONFIG)).toEqual({});
  });

  test("respects --name", async () => {
    const { files } = await runUninstall(
      { client: ["cursor"], name: "clerk-staging" },
      {
        files: {
          [CURSOR_CONFIG]: servers({
            "clerk-staging": { url: DEFAULT_MCP_URL },
            clerk: { url: DEFAULT_MCP_URL },
          }),
        },
      },
    );

    expect(readJson(files, CURSOR_CONFIG)).toEqual({
      mcpServers: { clerk: { url: DEFAULT_MCP_URL } },
    });
  });

  test("rejects an unknown --client id", async () => {
    const { exit } = await runUninstall({ client: ["bogus"] });

    expect(toFailure(failureOf(exit))).toMatchObject({ code: "mcp_client_not_supported" });
  });

  test("human mode: warns how to install when nothing is registered (no error)", async () => {
    await runUninstall({ client: ["cursor"] }, { mode: "human" });

    expect(captured.err).toContain("clerk mcp install");
    expect(captured.err).not.toContain("Removing MCP entry"); // no success gutter for a no-op
  });

  test("human mode: prints reload next steps after a successful removal", async () => {
    await runUninstall({ client: ["cursor"] }, { mode: "human", files: BOTH_INSTALLED });

    expect(captured.err).toContain("Next steps");
    expect(captured.err).toContain("Reload Cursor");
  });

  test("human mode: removes the selected clients and leaves the rest", async () => {
    const { files, multiselected } = await runUninstall(
      {},
      { mode: "human", files: BOTH_INSTALLED, multiselects: [["cursor"]] },
    );

    expect(multiselected).toHaveLength(1);
    expect(readJson(files, CURSOR_CONFIG)).toEqual({});
    expect(files[WINDSURF_CONFIG]).toBe(WINDSURF_INSTALLED);
  });

  test("human mode: picker only lists clients that actually have the entry, none pre-checked", async () => {
    const { multiselected } = await runUninstall(
      {},
      {
        mode: "human",
        files: { [CURSOR_CONFIG]: CURSOR_INSTALLED },
        multiselects: [[]],
      },
    );

    expect(multiselected[0]?.options.map((o) => o.value)).toEqual(["cursor"]);
    expect(multiselected[0]).toMatchObject({ initialValues: [], required: false });
  });

  test("human mode: warns when no client has the entry, without prompting", async () => {
    const { multiselected } = await runUninstall({}, { mode: "human" });

    expect(multiselected).toEqual([]);
    expect(captured.err).toContain("No `clerk` MCP entry is installed");
  });

  test("human mode: selecting nothing removes nothing", async () => {
    const { files } = await runUninstall(
      {},
      { mode: "human", files: BOTH_INSTALLED, multiselects: [[]] },
    );

    expect(captured.err).toContain("Nothing removed");
    expect(files).toMatchObject(BOTH_INSTALLED);
  });

  test("human mode: --json alone still prompts the picker instead of removing everywhere", async () => {
    // `--json` only changes the output format; treating it as targeting would
    // let a human inspecting machine output wipe every client unprompted.
    const { files, multiselected } = await runUninstall(
      { json: true },
      { mode: "human", files: BOTH_INSTALLED, multiselects: [["cursor"]] },
    );

    expect(multiselected).toHaveLength(1);
    expect(payload<{ results: unknown[] }>().results).toEqual([
      expect.objectContaining({ client: "cursor", removed: true }),
    ]);
    expect(files[WINDSURF_CONFIG]).toBe(WINDSURF_INSTALLED);
  });

  test("human mode: --all removes from every client without prompting", async () => {
    const { files, multiselected } = await runUninstall(
      { all: true },
      { mode: "human", files: BOTH_INSTALLED },
    );

    expect(multiselected).toEqual([]);
    expect(readJson(files, CURSOR_CONFIG)).toEqual({});
  });

  // Shares `failWhenAllFailed` with install, so the same fix reaches it: a
  // total failure under `--json` records the code human mode would throw.
  describe("telemetry", () => {
    let configDir: string;
    beforeEach(async () => {
      configDir = await mkdtemp(join(tmpdir(), "clerk-mcp-uninstall-"));
      _setConfigDir(configDir);
    });
    afterEach(async () => {
      _setConfigDir(undefined);
      await rm(configDir, { recursive: true, force: true });
    });

    test("a total failure in JSON mode records the first client's error code", async () => {
      const { payload: recorded } = await captureTelemetryPayload("mcp uninstall", async () => {
        await runUninstall({ client: ["cursor"] }, { files: { [CURSOR_CONFIG]: "{ not json" } });
      });

      expect(recorded.outcome).toBe("error");
      expect(recorded.exit_code).toBe(1);
      expect(recorded.error_code).toBe("mcp_client_config_invalid");
    });
  });
});
