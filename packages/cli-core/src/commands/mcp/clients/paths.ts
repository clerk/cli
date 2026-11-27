/**
 * Cross-platform config paths for MCP client integrations.
 *
 * Most clients root their config at `~/.<tool>/` regardless of platform, so a
 * single homedir join is enough. VS Code is the exception — its user-level
 * config lives under the OS-specific app-support dir (see
 * `vscodeUserDirCandidates`).
 *
 * Pure: the home directory, platform, and the env vars that relocate a
 * client's config are resolved once per run into {@link McpPaths} by the
 * `McpClients` service, which also probes which VS Code dir exists.
 */

import { join } from "node:path";

/**
 * Everything a client's config path depends on. Env values are trimmed, with
 * an empty value read as unset, except `hermesDataDirSuffix`, which Hermes
 * appends verbatim.
 */
export interface McpPaths {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  /** `$CLAUDE_CONFIG_DIR` */
  readonly claudeConfigDir?: string | undefined;
  /** `$CODEX_HOME` */
  readonly codexHome?: string | undefined;
  /** `$GEMINI_CLI_HOME` */
  readonly geminiCliHome?: string | undefined;
  /** `$HERMES_HOME`, already expanded with {@link expandHermesHome}. */
  readonly hermesHome?: string | undefined;
  /** `$HERMES_DATA_DIR_SUFFIX` */
  readonly hermesDataDirSuffix?: string | undefined;
  /** `%APPDATA%` */
  readonly appData?: string | undefined;
  /** `%LOCALAPPDATA%` */
  readonly localAppData?: string | undefined;
  /** `$XDG_CONFIG_HOME` */
  readonly xdgConfigHome?: string | undefined;
  /** The first existing {@link vscodeUserDirCandidates} entry, else the first candidate. */
  readonly vscodeUserDir: string;
}

export function userPath(paths: McpPaths, ...segments: string[]): string {
  return join(paths.home, ...segments);
}

/**
 * Claude Code's user config file. `$CLAUDE_CONFIG_DIR` relocates it from
 * `~/.claude.json` to `$CLAUDE_CONFIG_DIR/.claude.json`, and `claude mcp add`
 * writes there, so `list`/`doctor` must read the same file.
 */
export function claudeConfigPath(paths: McpPaths): string {
  return paths.claudeConfigDir
    ? join(paths.claudeConfigDir, ".claude.json")
    : userPath(paths, ".claude.json");
}

/**
 * Codex's config root: `$CODEX_HOME` when set, otherwise `~/.codex`. Codex
 * reads `config.toml` from here, so installs must write to the same place.
 */
export function codexHomePath(paths: McpPaths, ...segments: string[]): string {
  return paths.codexHome
    ? join(paths.codexHome, ...segments)
    : userPath(paths, ".codex", ...segments);
}

/**
 * Gemini CLI's user settings file. `$GEMINI_CLI_HOME` replaces the home
 * directory Gemini roots `.gemini/` under, and `gemini mcp add` writes there.
 */
export function geminiSettingsPath(paths: McpPaths): string {
  return join(paths.geminiCliHome || paths.home, ".gemini", "settings.json");
}

function hermesVariablePattern(platform: NodeJS.Platform): RegExp {
  return platform === "win32" ? /\$(\w+)|\$\{([^}]*)\}|%([^%]+)%/g : /\$(\w+)|\$\{([^}]*)\}/g;
}

/**
 * The env var names a `$HERMES_HOME` value references, for the caller to look
 * up before {@link expandHermesHome}.
 */
export function hermesHomeVariables(value: string, platform: NodeJS.Platform): string[] {
  return [...value.matchAll(hermesVariablePattern(platform))].map(
    ([, bare, braced, percent]) => bare ?? braced ?? percent ?? "",
  );
}

/**
 * Hermes runs `$HERMES_HOME` through Python's `expandvars` then `expanduser`:
 * `$NAME`/`${NAME}` (and `%NAME%` on Windows) take their env value, unknown
 * variables stay literal, then a leading `~` becomes the home directory.
 */
export function expandHermesHome(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  platform: NodeJS.Platform,
): string {
  const expanded = value.replace(
    hermesVariablePattern(platform),
    (match, bare?: string, braced?: string, percent?: string) =>
      env[bare ?? braced ?? percent ?? ""] ?? match,
  );
  return expanded === "~" || expanded.startsWith("~/") ? join(home, expanded.slice(1)) : expanded;
}

/**
 * Hermes' config root: `$HERMES_HOME` (expanded as Hermes expands it) when
 * set, otherwise the platform default — `%LOCALAPPDATA%\hermes` on Windows,
 * `~/.hermes` elsewhere — with `$HERMES_DATA_DIR_SUFFIX` appended to the
 * directory name.
 */
export function hermesHomePath(paths: McpPaths, ...segments: string[]): string {
  if (paths.hermesHome) return join(paths.hermesHome, ...segments);
  const suffix = paths.hermesDataDirSuffix ?? "";
  if (paths.platform === "win32") {
    return join(
      paths.localAppData || join(paths.home, "AppData", "Local"),
      `hermes${suffix}`,
      ...segments,
    );
  }
  return userPath(paths, `.hermes${suffix}`, ...segments);
}

/**
 * Candidate VS Code user-config dirs in priority order. Linux has three: the
 * standard XDG location plus Flatpak and Snap sandboxes, which redirect config
 * under their own per-app trees. The first existing one wins; the standard XDG
 * path is the fallback for a fresh install.
 */
export function vscodeUserDirCandidates(
  paths: Omit<McpPaths, "vscodeUserDir">,
): [string, ...string[]] {
  const { home } = paths;
  switch (paths.platform) {
    case "win32":
      return [join(paths.appData || join(home, "AppData", "Roaming"), "Code", "User")];
    case "darwin":
      return [join(home, "Library", "Application Support", "Code", "User")];
    default:
      return [
        join(paths.xdgConfigHome || join(home, ".config"), "Code", "User"),
        join(home, ".var", "app", "com.visualstudio.code", "config", "Code", "User"),
        join(home, "snap", "code", "current", ".config", "Code", "User"),
      ];
  }
}

/**
 * XDG-style user config root: `$XDG_CONFIG_HOME` (or `~/.config`) on
 * macOS/Linux, `%APPDATA%` on Windows. opencode follows this convention on
 * every platform (no Application Support dir on macOS).
 */
export function xdgConfigPath(paths: McpPaths, ...segments: string[]): string {
  if (paths.platform === "win32") {
    return join(paths.appData || join(paths.home, "AppData", "Roaming"), ...segments);
  }
  return join(paths.xdgConfigHome || join(paths.home, ".config"), ...segments);
}
