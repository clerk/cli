import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { claudeClient } from "./claude.ts";
import { codexClient } from "./codex.ts";
import { cursorClient } from "./cursor.ts";
import { fxClient } from "./fx.ts";
import { geminiClient } from "./gemini.ts";
import { hermesClient } from "./hermes.ts";
import { openclawClient } from "./openclaw.ts";
import { opencodeClient } from "./opencode.ts";
import {
  expandHermesHome,
  hermesHomeVariables,
  type McpPaths,
  vscodeUserDirCandidates,
} from "./paths.ts";
import type { McpClient } from "./types.ts";
import { vscodeClient } from "./vscode.ts";
import { warpClient } from "./warp.ts";
import { windsurfClient } from "./windsurf.ts";

const HOME = "/home/dev";

const paths = (overrides: Partial<McpPaths> = {}): McpPaths => ({
  home: HOME,
  platform: "linux",
  vscodeUserDir: "/vscode/User",
  ...overrides,
});

// Config paths are part of the public contract: `list`/`doctor` read them, and
// for the file-backed clients they're also where installs land.
const pathCases: { name: string; client: McpClient; expected: string }[] = [
  { name: "claude", client: claudeClient, expected: join(HOME, ".claude.json") },
  { name: "cursor", client: cursorClient, expected: join(HOME, ".cursor", "mcp.json") },
  { name: "vscode", client: vscodeClient, expected: join("/vscode/User", "mcp.json") },
  {
    name: "windsurf",
    client: windsurfClient,
    expected: join(HOME, ".codeium", "windsurf", "mcp_config.json"),
  },
  { name: "gemini", client: geminiClient, expected: join(HOME, ".gemini", "settings.json") },
  { name: "codex", client: codexClient, expected: join(HOME, ".codex", "config.toml") },
  {
    name: "opencode",
    client: opencodeClient,
    expected: join(HOME, ".config", "opencode", "opencode.json"),
  },
  {
    name: "openclaw",
    client: openclawClient,
    expected: join(HOME, ".openclaw", "openclaw.json"),
  },
  { name: "warp", client: warpClient, expected: join(HOME, ".warp", ".mcp.json") },
  { name: "hermes", client: hermesClient, expected: join(HOME, ".hermes", "config.yaml") },
  { name: "fx", client: fxClient, expected: join(HOME, ".fx", "mcp.json") },
];

describe("client config paths", () => {
  test.each(pathCases)("$name is user-scoped at its documented path", ({ client, expected }) => {
    expect(client.scope).toBe("user");
    expect(client.config.path(paths())).toBe(expected);
  });

  // The clients relocate their config under these env vars; the CLI must read
  // (and, for Codex, write) the file the client actually uses.
  test.each([
    {
      name: "claude",
      client: claudeClient,
      relocated: { claudeConfigDir: "/relocated" },
      expected: "/relocated/.claude.json",
    },
    {
      name: "codex",
      client: codexClient,
      relocated: { codexHome: "/relocated" },
      expected: "/relocated/config.toml",
    },
    {
      name: "gemini",
      client: geminiClient,
      relocated: { geminiCliHome: "/relocated" },
      expected: "/relocated/.gemini/settings.json",
    },
    {
      name: "hermes",
      client: hermesClient,
      relocated: { hermesHome: "/relocated" },
      expected: "/relocated/config.yaml",
    },
    {
      name: "opencode",
      client: opencodeClient,
      relocated: { xdgConfigHome: "/xdg" },
      expected: "/xdg/opencode/opencode.json",
    },
  ])("$name follows its relocating env var", ({ client, relocated, expected }) => {
    expect(client.config.path(paths(relocated))).toBe(expected);
  });

  test("hermes appends HERMES_DATA_DIR_SUFFIX to its default home", () => {
    expect(hermesClient.config.path(paths({ hermesDataDirSuffix: "-work" }))).toBe(
      join(HOME, ".hermes-work", "config.yaml"),
    );
  });

  test("hermes defaults to %LOCALAPPDATA%\\hermes on Windows", () => {
    expect(hermesClient.config.path(paths({ platform: "win32", localAppData: "C:/Local" }))).toBe(
      join("C:/Local", "hermes", "config.yaml"),
    );
  });

  test("opencode roots at %APPDATA% on Windows", () => {
    expect(opencodeClient.config.path(paths({ platform: "win32", appData: "C:/Roaming" }))).toBe(
      join("C:/Roaming", "opencode", "opencode.json"),
    );
  });
});

describe("expandHermesHome", () => {
  const env = { HERMES_ROOT: "/data" };

  // Hermes runs HERMES_HOME through Python's expandvars + expanduser.
  test.each([
    ["$HERMES_ROOT/hermes", "/data/hermes"],
    ["${HERMES_ROOT}/hermes", "/data/hermes"],
    ["~/hermes", join(HOME, "hermes")],
    ["~", HOME],
    ["$UNSET_VAR/hermes", "$UNSET_VAR/hermes"],
  ])("expands %s to %s", (value, expected) => {
    expect(expandHermesHome(value, env, HOME, "linux")).toBe(expected);
  });

  test("expands %NAME% only on Windows", () => {
    expect(expandHermesHome("%HERMES_ROOT%/h", env, HOME, "win32")).toBe("/data/h");
    expect(expandHermesHome("%HERMES_ROOT%/h", env, HOME, "linux")).toBe("%HERMES_ROOT%/h");
  });

  test("hermesHomeVariables names every referenced variable", () => {
    expect(hermesHomeVariables("$A/${B}/%C%", "win32")).toEqual(["A", "B", "C"]);
    expect(hermesHomeVariables("$A/${B}/%C%", "linux")).toEqual(["A", "B"]);
  });
});

describe("vscodeUserDirCandidates", () => {
  test("lists the XDG dir, then the Flatpak and Snap sandboxes, on Linux", () => {
    expect(vscodeUserDirCandidates(paths({ xdgConfigHome: "/xdg" }))).toEqual([
      "/xdg/Code/User",
      join(HOME, ".var", "app", "com.visualstudio.code", "config", "Code", "User"),
      join(HOME, "snap", "code", "current", ".config", "Code", "User"),
    ]);
  });

  test.each([
    ["darwin" as const, join(HOME, "Library", "Application Support", "Code", "User")],
    ["win32" as const, join(HOME, "AppData", "Roaming", "Code", "User")],
  ])("uses the %s app-support dir", (platform, expected) => {
    expect(vscodeUserDirCandidates(paths({ platform }))).toEqual([expected]);
  });
});
