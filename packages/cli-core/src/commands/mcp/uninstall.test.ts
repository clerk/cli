import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { toFailure } from "../../lib/errors.ts";
import { captureLog, type CapturedOutput, runCommand } from "../../test/lib/effect.ts";
import {
  binPath,
  DEFAULT_MCP_URL,
  homePath,
  type McpPlatformOptions,
  mcpPlatform,
  readJson,
} from "../../test/lib/mcp-platform.ts";
import { failureOf, type ProcessResult, type SpawnedCommand } from "../../test/lib/platform.ts";
import { captureTelemetryPayload } from "../../test/lib/stubs.ts";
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

const runUninstall = Effect.fn("runUninstall")(function* (
  options: McpOptions,
  { mode = "agent", spawn, ...rest }: RunOptions = {},
) {
  let files: Record<string, string> = {};
  const platform = mcpPlatform({ ...rest, spawn: spawn && ((command) => spawn(command, files)) });
  files = platform.files;
  const exit = yield* runCommand(mcpUninstallProgram(options), platform.layer, mode);
  return { exit, ...platform };
});

const payload = <T>(captured: CapturedOutput) => JSON.parse(captured.out) as T;

describe("mcp uninstall", () => {
  it.effect("removing the only entry leaves no trace under mcpServers", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { files } = yield* runUninstall(
        { client: ["cursor"] },
        { files: { [CURSOR_CONFIG]: servers({ clerk: { url: DEFAULT_MCP_URL } }) } },
      );

      // Removing the only entry drops the now-empty `mcpServers` key entirely
      // rather than leaving `{ "mcpServers": {} }` behind.
      expect(readJson(files, CURSOR_CONFIG)).toEqual({});
    }),
  );

  it.effect("emits JSON results on stdout in agent mode", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { exit } = yield* runUninstall(
        { client: ["cursor"] },
        { files: { [CURSOR_CONFIG]: servers({ clerk: { url: DEFAULT_MCP_URL } }) } },
      );

      expect(exit).toStrictEqual(Exit.succeed(undefined));
      expect(payload<unknown>(captured)).toEqual({
        name: "clerk",
        results: [{ client: "cursor", configPath: CURSOR_CONFIG, removed: true }],
        failures: [],
      });
    }),
  );

  it.effect("also removes legacy bridge entries saved under other names", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { files } = yield* runUninstall(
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

      expect(payload<{ results: unknown[] }>(captured).results).toEqual([
        expect.objectContaining({ client: "cursor", removed: true }),
      ]);
      expect(readJson(files, CURSOR_CONFIG)).toEqual({
        mcpServers: { other: { url: "https://x.test/mcp" } },
      });
    }),
  );

  it.effect("keeps the client successful when a legacy entry can't be removed", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      // The named entry goes; the other-name bridge's removal fails.
      yield* runUninstall(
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

      const result = payload<{ results: unknown[]; failures: unknown[] }>(captured);
      expect(result.results).toEqual([
        expect.objectContaining({
          client: "claude",
          removed: true,
          legacyRemaining: ["clerk-dev"],
        }),
      ]);
      expect(result.failures).toEqual([]);
      expect(captured.err).toContain("could not remove the legacy `clerk-dev` entry");
    }),
  );

  it.effect("delegates Claude Code removal to `claude mcp remove`", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { spawned } = yield* runUninstall(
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

      expect(payload<{ results: unknown[] }>(captured).results).toEqual([
        expect.objectContaining({ client: "claude", removed: true }),
      ]);
      expect(spawned).toEqual([
        { command: binPath("claude"), args: ["mcp", "remove", "--scope", "user", "clerk"] },
      ]);
    }),
  );

  it.effect("removes the healthy client and warns when another's config is corrupt", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* runUninstall(
        { client: ["cursor", "windsurf"] },
        {
          files: {
            [CURSOR_CONFIG]: "{ not json",
            [WINDSURF_CONFIG]: WINDSURF_INSTALLED,
          },
        },
      );

      const result = payload<{ results: unknown[]; failures: unknown[] }>(captured);
      expect(result.results).toEqual([
        expect.objectContaining({ client: "windsurf", removed: true }),
      ]);
      expect(result.failures).toEqual([expect.objectContaining({ client: "cursor" })]);
      expect(captured.err).toContain("Cursor:");
    }),
  );

  it.effect("agent mode: reports removed:false when nothing is registered (no error)", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { exit } = yield* runUninstall({ client: ["cursor"] });

      expect(exit).toStrictEqual(Exit.succeed(undefined));
      expect(payload<{ results: unknown[] }>(captured).results).toEqual([
        expect.objectContaining({ client: "cursor", removed: false }),
      ]);
    }),
  );

  it.effect("agent mode: targets every client without a binary for absent CLI entries", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { spawned, files } = yield* runUninstall({}, { files: BOTH_INSTALLED });

      expect(spawned).toEqual([]);
      expect(readJson(files, CURSOR_CONFIG)).toEqual({});
      expect(readJson(files, WINDSURF_CONFIG)).toEqual({});
    }),
  );

  it.effect("respects --name", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { files } = yield* runUninstall(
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
    }),
  );

  it.effect("rejects an unknown --client id", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exit } = yield* runUninstall({ client: ["bogus"] });

      expect(toFailure(failureOf(exit))).toMatchObject({ code: "mcp_client_not_supported" });
    }),
  );

  it.effect("human mode: warns how to install when nothing is registered (no error)", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* runUninstall({ client: ["cursor"] }, { mode: "human" });

      expect(captured.err).toContain("clerk mcp install");
      expect(captured.err).not.toContain("Removing MCP entry"); // no success gutter for a no-op
    }),
  );

  it.effect("human mode: prints reload next steps after a successful removal", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* runUninstall({ client: ["cursor"] }, { mode: "human", files: BOTH_INSTALLED });

      expect(captured.err).toContain("Next steps");
      expect(captured.err).toContain("Reload Cursor");
    }),
  );

  it.effect("human mode: removes the selected clients and leaves the rest", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { files, multiselected } = yield* runUninstall(
        {},
        { mode: "human", files: BOTH_INSTALLED, multiselects: [["cursor"]] },
      );

      expect(multiselected).toHaveLength(1);
      expect(readJson(files, CURSOR_CONFIG)).toEqual({});
      expect(files[WINDSURF_CONFIG]).toBe(WINDSURF_INSTALLED);
    }),
  );

  it.effect(
    "human mode: picker only lists clients that actually have the entry, none pre-checked",
    () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { multiselected } = yield* runUninstall(
          {},
          {
            mode: "human",
            files: { [CURSOR_CONFIG]: CURSOR_INSTALLED },
            multiselects: [[]],
          },
        );

        expect(multiselected[0]?.options.map((o) => o.value)).toEqual(["cursor"]);
        expect(multiselected[0]).toMatchObject({ initialValues: [], required: false });
      }),
  );

  it.effect("human mode: warns when no client has the entry, without prompting", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { multiselected } = yield* runUninstall({}, { mode: "human" });

      expect(multiselected).toEqual([]);
      expect(captured.err).toContain("No `clerk` MCP entry is installed");
    }),
  );

  it.effect("human mode: selecting nothing removes nothing", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { files } = yield* runUninstall(
        {},
        { mode: "human", files: BOTH_INSTALLED, multiselects: [[]] },
      );

      expect(captured.err).toContain("Nothing removed");
      expect(files).toMatchObject(BOTH_INSTALLED);
    }),
  );

  it.effect(
    "human mode: --json alone still prompts the picker instead of removing everywhere",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        // `--json` only changes the output format; treating it as targeting would
        // let a human inspecting machine output wipe every client unprompted.
        const { files, multiselected } = yield* runUninstall(
          { json: true },
          { mode: "human", files: BOTH_INSTALLED, multiselects: [["cursor"]] },
        );

        expect(multiselected).toHaveLength(1);
        expect(payload<{ results: unknown[] }>(captured).results).toEqual([
          expect.objectContaining({ client: "cursor", removed: true }),
        ]);
        expect(files[WINDSURF_CONFIG]).toBe(WINDSURF_INSTALLED);
      }),
  );

  it.effect("human mode: --all removes from every client without prompting", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { files, multiselected } = yield* runUninstall(
        { all: true },
        { mode: "human", files: BOTH_INSTALLED },
      );

      expect(multiselected).toEqual([]);
      expect(readJson(files, CURSOR_CONFIG)).toEqual({});
    }),
  );

  // Shares `failWhenAllFailed` with install, so the same fix reaches it: a
  // total failure under `--json` records the code human mode would throw.
  describe("telemetry", () => {
    // Telemetry reads and writes the CLI config (machine id, notice flag) in
    // the per-file `CLERK_CONFIG_DIR` that `test/setup.ts` creates.
    // `captureTelemetryPayload` is Effect-free startup code that takes the run
    // as a promise, so the program runs on its own runtime inside it.
    it.effect("a total failure in JSON mode records the first client's error code", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { payload: recorded } = yield* Effect.promise(() =>
          captureTelemetryPayload("mcp uninstall", async () => {
            await Effect.runPromise(
              runUninstall({ client: ["cursor"] }, { files: { [CURSOR_CONFIG]: "{ not json" } }),
            );
          }),
        );

        expect(recorded.outcome).toBe("error");
        expect(recorded.exit_code).toBe(1);
        expect(recorded.error_code).toBe("mcp_client_config_invalid");
      }),
    );
  });
});
