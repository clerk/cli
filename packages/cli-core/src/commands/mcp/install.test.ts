import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Exit } from "effect";
import { _setConfigDir } from "../../startup/config.ts";
import { _resetMode } from "../../startup/mode.ts";
import { toFailure } from "../../lib/errors.ts";
import { CommandFailure } from "../../startup/failure.ts";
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
import { mcpInstallProgram } from "./install.ts";
import type { McpOptions } from "./shared.ts";

// A foreign URL not in the default profile — used to simulate a pre-existing foreign entry.
const FOREIGN_URL = "http://localhost:8787/mcp";

// The entry shape the current CLI writes for Cursor: the resolved URL.
const CURRENT_SHAPE = { url: DEFAULT_MCP_URL };

// The clerk 3.x `clerk mcp run` bridge entry, removed in 4.0.
const LEGACY_SHAPE = { command: "clerk", args: ["mcp", "run"] };

const CURSOR_CONFIG = homePath(".cursor", "mcp.json");
const CODEX_CONFIG = homePath(".codex", "config.toml");

const cursorConfig = (servers: Record<string, unknown>) => ({
  [CURSOR_CONFIG]: JSON.stringify({ mcpServers: servers }),
});

const codexBridge = (name: string) =>
  `[mcp_servers.${name}]\ncommand = "clerk"\nargs = ["mcp", "run"]\n`;

type RunOptions = Omit<McpPlatformOptions, "spawn"> & {
  mode?: "human" | "agent";
  /** Scripted client CLIs; `files` is the live fake filesystem, for CLIs that edit their config. */
  spawn?: (command: SpawnedCommand, files: Record<string, string>) => ProcessResult | undefined;
};

async function runInstall(
  options: McpOptions,
  { mode = "human", spawn, ...rest }: RunOptions = {},
) {
  let files: Record<string, string> = {};
  const platform = mcpPlatform({
    ...rest,
    spawn: spawn && ((command) => spawn(command, files)),
  });
  files = platform.files;
  const exit = await runCommandEffect(mcpInstallProgram(options), platform.layer, mode);
  return { exit, ...platform };
}

/** The legacy error the global handler would see for a failed run. */
const reportedFailure = (exit: Exit.Exit<unknown, unknown>) => toFailure(failureOf(exit));

describe("mcp install", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    _resetMode();
  });

  const payload = <T>() => JSON.parse(captured.out) as T;

  test.each([
    // The name is spliced into client CLI argv (and through cmd.exe /c on
    // Windows, where `&` is a live operator) and used as a config key.
    ["shell metacharacters", "clerk & calc.exe"],
    ["a flag lookalike", "--scope"],
    ["a leading dash", "-x"],
    ["an empty string", ""],
    ["an overlong name", "a".repeat(65)],
  ])("rejects a --name with %s as a usage error", async (_label, name) => {
    const { exit, spawned } = await runInstall({ client: ["cursor"], name });

    expect(reportedFailure(exit)).toMatchObject({ code: "usage_error", exitCode: 2 });
    expect(spawned).toEqual([]);
  });

  test("accepts a --name with dashes and underscores", async () => {
    const { files } = await runInstall({ client: ["cursor"], name: "clerk_dev-2" });

    expect(readJson(files, CURSOR_CONFIG)).toEqual({
      mcpServers: { "clerk_dev-2": CURRENT_SHAPE },
    });
  });

  test("writes the Cursor config when --client cursor is passed", async () => {
    const { exit, files } = await runInstall({ client: ["cursor"] });

    expect(exit).toStrictEqual(Exit.succeed(undefined));
    expect(readJson(files, CURSOR_CONFIG)).toEqual({ mcpServers: { clerk: CURRENT_SHAPE } });
  });

  test("delegates Claude Code registration to `claude mcp add`", async () => {
    const { spawned, files } = await runInstall(
      { client: ["claude"] },
      { mode: "agent", binaries: ["claude"] },
    );

    expect(spawned).toEqual([
      {
        command: binPath("claude"),
        args: ["mcp", "add", "--scope", "user", "--transport", "http", "clerk", DEFAULT_MCP_URL],
      },
    ]);
    // No file written by us — the CLI owns the config.
    expect(files[homePath(".claude.json")]).toBeUndefined();
  });

  test("fails the client when its CLI binary is not on PATH (no file fallback)", async () => {
    const { exit, spawned } = await runInstall({ client: ["claude"] });

    expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_cli_not_found" });
    expect(spawned).toEqual([]);
    // The client name prefixes the warn line; the error message itself must
    // not repeat it ("Claude Code: Claude Code: …").
    expect(captured.err).toContain("Claude Code:");
    expect(captured.err).not.toContain("Claude Code: Claude Code:");
  });

  test("emits JSON to stdout in agent mode and skips intro/outro", async () => {
    await runInstall({ client: ["cursor"] }, { mode: "agent" });

    const result = payload<{ url: string; name: string; results: unknown[] }>();
    expect(result.url).toBe(DEFAULT_MCP_URL);
    expect(result.name).toBe("clerk");
    expect(result.results).toEqual([
      { client: "cursor", configPath: CURSOR_CONFIG, status: "installed", migrated: false },
    ]);
    expect(captured.err).not.toContain("┌");
  });

  test("--json forces JSON output even in human mode", async () => {
    await runInstall({ client: ["cursor"], json: true });

    expect(() => JSON.parse(captured.out)).not.toThrow();
    expect(captured.err).not.toContain("Next steps");
  });

  test("human mode: --json alone still prompts the picker instead of installing everywhere", async () => {
    // `--json` is an output format, not a targeting choice — only agent mode
    // (or --client/--all) skips the picker.
    const { multiselected } = await runInstall(
      { json: true },
      {
        files: { [homePath(".cursor", "x")]: "", [homePath(".warp", "x")]: "" },
        multiselects: [["cursor"]],
      },
    );

    expect(multiselected.map((q) => q.options.map((o) => o.value))).toEqual([["cursor", "warp"]]);
    expect(payload<{ results: unknown[] }>().results).toEqual([
      expect.objectContaining({ client: "cursor", status: "installed" }),
    ]);
  });

  test("auto-selects the sole detected client without prompting", async () => {
    const { multiselected, files } = await runInstall(
      {},
      { files: { [homePath(".cursor", "x")]: "" } },
    );

    expect(multiselected).toEqual([]);
    expect(readJson(files, CURSOR_CONFIG)).toEqual({ mcpServers: { clerk: CURRENT_SHAPE } });
  });

  test("--all installs into every detected client, CLI-backed ones by binary on PATH", async () => {
    const { files, spawned } = await runInstall(
      { all: true },
      { binaries: ["gemini"], files: { [homePath(".codeium", "windsurf", "x")]: "" } },
    );

    expect(spawned.map((s) => s.command)).toEqual([binPath("gemini")]);
    expect(readJson(files, homePath(".codeium", "windsurf", "mcp_config.json"))).toEqual({
      mcpServers: { clerk: { serverUrl: DEFAULT_MCP_URL } },
    });
  });

  test("--all with no detected client fails with mcp_no_client_detected linking the setup docs", async () => {
    const { exit } = await runInstall({ all: true });

    expect(reportedFailure(exit)).toMatchObject({
      code: "mcp_no_client_detected",
      docsUrl: "https://clerk.com/docs/guides/ai/mcp/clerk-mcp-server",
    });
  });

  test("json mode: emits the failure envelope and sets a non-zero exit code when every client fails", async () => {
    const originalExitCode = process.exitCode;
    try {
      const { exit } = await runInstall(
        { client: ["cursor"], json: true },
        { files: { [CURSOR_CONFIG]: "{ not json" } },
      );

      // The envelope (with `failures`) still lands on stdout — exactly the
      // case a machine consumer needs it — and the exit code carries the failure.
      expect(exit).toStrictEqual(Exit.succeed(undefined));
      const result = payload<{ results: unknown[]; failures: unknown[] }>();
      expect(result.results).toEqual([]);
      expect(result.failures).toEqual([expect.objectContaining({ client: "cursor" })]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = originalExitCode;
    }
  });

  test("overwrites an existing entry pointing at a foreign server (always converges)", async () => {
    const { files } = await runInstall(
      { client: ["cursor"] },
      { mode: "agent", files: cursorConfig({ clerk: { url: FOREIGN_URL } }) },
    );

    expect(payload<{ results: { status: string }[] }>().results[0]?.status).toBe("installed");
    expect(readJson(files, CURSOR_CONFIG)).toEqual({ mcpServers: { clerk: CURRENT_SHAPE } });
  });

  test("replaces a legacy bridge entry and reports it as migrated", async () => {
    const { files } = await runInstall(
      { client: ["cursor"] },
      { mode: "agent", files: cursorConfig({ clerk: LEGACY_SHAPE }) },
    );

    expect(payload<{ results: { migrated: boolean }[] }>().results[0]?.migrated).toBe(true);
    expect(readJson(files, CURSOR_CONFIG)).toEqual({ mcpServers: { clerk: CURRENT_SHAPE } });
  });

  test("notes the bridge migration in human output", async () => {
    await runInstall({ client: ["cursor"] }, { files: cursorConfig({ clerk: LEGACY_SHAPE }) });

    expect(Bun.stripANSI(captured.err)).toContain("replaced the `clerk mcp run` bridge");
  });

  test("clears a legacy bridge entry saved under another name", async () => {
    // 3.x took `--name` too, so a bridge entry may not be named `clerk`.
    const { files } = await runInstall(
      { client: ["cursor"] },
      {
        mode: "agent",
        files: cursorConfig({ "clerk-dev": LEGACY_SHAPE, other: { url: FOREIGN_URL } }),
      },
    );

    expect(payload<{ results: { migrated: boolean }[] }>().results[0]?.migrated).toBe(true);
    expect(readJson(files, CURSOR_CONFIG)).toEqual({
      mcpServers: { clerk: CURRENT_SHAPE, other: { url: FOREIGN_URL } },
    });
  });

  test.each([
    { case: "only another-name bridge", sameName: false, migrated: false },
    { case: "a same-name bridge too", sameName: true, migrated: true },
  ])(
    "reports legacyRemaining when a legacy entry can't be removed ($case)",
    async ({ sameName, migrated }) => {
      const { files } = await runInstall(
        { client: ["codex"] },
        {
          mode: "agent",
          binaries: ["codex"],
          files: {
            [CODEX_CONFIG]: `${sameName ? `${codexBridge("clerk")}\n` : ""}${codexBridge("clerk-dev")}`,
          },
          // `codex mcp remove clerk` (the pre-clean) works; removing `clerk-dev` fails.
          spawn: ({ args }, live) => {
            if (args.at(-1) === "clerk-dev") return { exitCode: 1, stderr: "boom" };
            live[CODEX_CONFIG] = codexBridge("clerk-dev");
            return {};
          },
        },
      );

      const result = payload<{ results: unknown[]; failures: unknown[] }>();
      expect(result.results).toEqual([
        expect.objectContaining({ status: "installed", migrated, legacyRemaining: ["clerk-dev"] }),
      ]);
      expect(result.failures).toEqual([]);
      expect(captured.err).toContain("could not remove the legacy `clerk-dev` entry");
      expect(files[CODEX_CONFIG]).toEndWith(`[mcp_servers.clerk]\nurl = "${DEFAULT_MCP_URL}"\n`);
    },
  );

  test("migrates a Codex bridge entry through `codex mcp remove`, then appends the URL entry", async () => {
    const { files, spawned } = await runInstall(
      { client: ["codex"] },
      {
        mode: "agent",
        binaries: ["codex"],
        files: { [CODEX_CONFIG]: codexBridge("clerk") },
        // `codex mcp remove` drops its own table, as the real CLI does.
        spawn: (_command, live) => {
          live[CODEX_CONFIG] = "";
          return {};
        },
      },
    );

    expect(spawned).toContainEqual({
      command: binPath("codex"),
      args: ["mcp", "remove", "clerk"],
    });
    expect(payload<{ results: { migrated: boolean }[] }>().results[0]?.migrated).toBe(true);
    expect(files[CODEX_CONFIG]).toBe(`[mcp_servers.clerk]\nurl = "${DEFAULT_MCP_URL}"\n`);
  });

  test("replaces a non-Clerk Codex entry that holds the name", async () => {
    // A pre-4.0 hand setup: not a Clerk entry by shape, but it owns the name.
    const { files } = await runInstall(
      { client: ["codex"] },
      {
        mode: "agent",
        binaries: ["codex"],
        files: {
          [CODEX_CONFIG]: `[mcp_servers.clerk]\ncommand = "npx"\nargs = ["-y", "mcp-remote", "${DEFAULT_MCP_URL}"]\n`,
        },
        spawn: (_command, live) => {
          live[CODEX_CONFIG] = "";
          return {};
        },
      },
    );

    expect(payload<{ results: { migrated: boolean }[] }>().results[0]?.migrated).toBe(false);
    expect(files[CODEX_CONFIG]).toBe(`[mcp_servers.clerk]\nurl = "${DEFAULT_MCP_URL}"\n`);
  });

  test("includes an empty failures list when no clients are selected", async () => {
    await runInstall(
      { json: true },
      {
        files: { [homePath(".cursor", "x")]: "", [homePath(".warp", "x")]: "" },
        multiselects: [[]],
      },
    );

    expect(payload<unknown>()).toEqual({
      url: DEFAULT_MCP_URL,
      name: "clerk",
      results: [],
      failures: [],
    });
  });

  test("human mode: warns when no clients are selected", async () => {
    await runInstall(
      {},
      {
        files: { [homePath(".cursor", "x")]: "", [homePath(".warp", "x")]: "" },
        multiselects: [[]],
      },
    );

    expect(captured.err).toContain("No MCP clients selected.");
  });

  test("uses --name to customize the entry key", async () => {
    const { files } = await runInstall({ client: ["cursor"], name: "clerk-staging" });

    expect(readJson(files, CURSOR_CONFIG)).toEqual({
      mcpServers: { "clerk-staging": CURRENT_SHAPE },
    });
  });

  test("passes --name through to the client CLI argv", async () => {
    const { spawned } = await runInstall(
      { client: ["claude"], name: "clerk-staging" },
      { mode: "agent", binaries: ["claude"] },
    );

    expect(spawned.at(-1)?.args).toContain("clerk-staging");
  });

  test("installs the URL CLERK_MCP_URL points at", async () => {
    const { files } = await runInstall(
      { client: ["cursor"] },
      { mode: "agent", env: { CLERK_MCP_URL: "http://localhost:8787/mcp" } },
    );

    expect(payload<{ url: string }>().url).toBe("http://localhost:8787/mcp");
    expect(readJson(files, CURSOR_CONFIG)).toEqual({
      mcpServers: { clerk: { url: "http://localhost:8787/mcp" } },
    });
  });

  test.each([
    ["file:///etc/passwd"],
    ["data:text/plain,clerk"],
    ["javascript:alert(1)"],
    ["ftp://example.com/mcp"],
    ["not a url"],
    ["https://token@mcp.clerk.com/mcp"],
  ])("rejects the MCP URL %s", async (badUrl) => {
    const { exit } = await runInstall({ client: ["cursor"], url: badUrl });

    expect(reportedFailure(exit)).toMatchObject({ code: "mcp_url_required", exitCode: 2 });
  });

  test("prints next steps after a human-mode install", async () => {
    await runInstall({ client: ["cursor"] });

    expect(captured.err).toContain("Next steps");
    expect(captured.err).toContain("Reload Cursor");
  });

  test("rejects an unknown --client id", async () => {
    const { exit } = await runInstall({ client: ["bogus"] });

    expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_not_supported" });
  });

  test("installs the healthy clients and warns when one config is corrupt", async () => {
    await runInstall(
      { client: ["cursor", "windsurf"] },
      { mode: "agent", files: { [CURSOR_CONFIG]: "{ not json" } },
    );

    const result = payload<{ results: unknown[]; failures: unknown[] }>();
    expect(result.results).toEqual([
      expect.objectContaining({ client: "windsurf", status: "installed" }),
    ]);
    // The failed client is structurally visible to JSON/agent consumers, not
    // only as a free-text stderr warning.
    expect(result.failures).toEqual([expect.objectContaining({ client: "cursor" })]);
    expect(captured.err).toContain("Cursor:");
  });

  test("reports a client CLI failure in the JSON failures array", async () => {
    await runInstall(
      { client: ["claude", "cursor"] },
      {
        mode: "agent",
        binaries: ["claude"],
        spawn: () => ({ exitCode: 1, stderr: "flag not recognized" }),
      },
    );

    const result = payload<{ results: unknown[]; failures: { error: string }[] }>();
    expect(result.results).toEqual([expect.objectContaining({ client: "cursor" })]);
    expect(result.failures).toEqual([expect.objectContaining({ client: "claude" })]);
    expect(result.failures[0]?.error).toContain("flag not recognized");
  });

  test("fails with the first client's error when every targeted client fails", async () => {
    const { exit } = await runInstall(
      { client: ["cursor"] },
      { files: { [CURSOR_CONFIG]: "{ not json" } },
    );

    expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_config_invalid" });
    expect(captured.err).toContain("Cursor:");
  });

  test("surfaces the client CLI's stderr when the add command fails", async () => {
    const { exit } = await runInstall(
      { client: ["claude"] },
      { binaries: ["claude"], spawn: () => ({ exitCode: 1, stderr: "unexpected flag" }) },
    );

    expect(reportedFailure(exit)).toMatchObject({ code: "mcp_client_cli_failed" });
    expect(captured.err).toContain("unexpected flag");
  });

  // `--json` sets the exit code where human mode fails, so it used to record
  // a bare error while human mode recorded the code. Both modes are driven
  // here and must agree — that discrepancy is what GROW-1252 is about.
  describe("what telemetry records as the error code", () => {
    // Telemetry reads and writes the CLI config (machine id, notice flag).
    let configDir: string;
    beforeEach(async () => {
      configDir = await mkdtemp(join(tmpdir(), "clerk-mcp-install-"));
      _setConfigDir(configDir);
    });
    afterEach(async () => {
      _setConfigDir(undefined);
      await rm(configDir, { recursive: true, force: true });
    });

    function recordedFor(options: McpOptions, platform: RunOptions = {}) {
      return captureTelemetryPayload(
        "mcp install",
        async () => {
          const { exit } = await runInstall(options, platform);
          if (Exit.isFailure(exit)) throw new CommandFailure(reportedFailure(exit));
        },
        { captureError: !options.json },
      );
    }

    const corruptCursor = { files: { [CURSOR_CONFIG]: "{ not json" } };
    // The write itself fails, as a read-only directory would.
    const unwritableCursor = { unwritable: [CURSOR_CONFIG] };

    test("a local config failure records the named CliError code in both modes", async () => {
      const json = await recordedFor({ client: ["cursor"], json: true }, corruptCursor);
      expect(json.payload.outcome).toBe("error");
      expect(json.payload.exit_code).toBe(1);
      expect(json.payload.error_code).toBe("mcp_client_config_invalid");

      const human = await recordedFor({ client: ["cursor"] }, corruptCursor);
      expect(human.error).toMatchObject({ failure: { code: "mcp_client_config_invalid" } });
      expect(human.payload.error_code).toBe("mcp_client_config_invalid");
      expect(human.payload.exit_code).toBe(1);
    });

    test("a system error records unexpected_error in both modes", async () => {
      const json = await recordedFor({ client: ["cursor"], json: true }, unwritableCursor);
      expect(json.payload.outcome).toBe("error");
      expect(json.payload.error_code).toBe("unexpected_error");

      const human = await recordedFor({ client: ["cursor"] }, unwritableCursor);
      expect(human.error).toBeInstanceOf(Error);
      expect(human.payload.error_code).toBe("unexpected_error");
    });

    // The first client's error is the one reported, in either mode.
    test("with several failed clients the first one's code is recorded", async () => {
      const { payload: recorded } = await recordedFor(
        { client: ["cursor", "windsurf"], json: true },
        {
          files: corruptCursor.files,
          unwritable: [homePath(".codeium", "windsurf", "mcp_config.json")],
        },
      );
      expect(recorded.error_code).toBe("mcp_client_config_invalid");
    });

    test("a partial failure is still a success with no code", async () => {
      const { payload: recorded } = await recordedFor(
        { client: ["cursor", "windsurf"], json: true },
        corruptCursor,
      );
      expect(recorded.outcome).toBe("success");
      expect(recorded.exit_code).toBe(0);
      expect(recorded.error_code).toBeNull();
    });

    test("an install into every client is a success with no code", async () => {
      const { payload: recorded } = await recordedFor({ client: ["cursor"], json: true });
      expect(recorded.outcome).toBe("success");
      expect(recorded.error_code).toBeNull();
    });
  });
});
