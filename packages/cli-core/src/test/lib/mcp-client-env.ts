/**
 * Env vars that point an MCP client's config somewhere other than the
 * homedir. Cleared by `src/test/setup.ts` (and `test/e2e/setup.ts`) before
 * any test loads. Add any
 * new config-relocating var a client honors here.
 */
export const MCP_CLIENT_ENV_VARS = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_CLI_HOME",
  "HERMES_HOME",
  "HERMES_DATA_DIR_SUFFIX",
  "XDG_CONFIG_HOME",
  "APPDATA",
  "LOCALAPPDATA",
] as const;
