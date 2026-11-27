/**
 * Loaded before every test file (see the `bunfig.toml` at the repo root and in
 * `packages/cli-core`, since Bun only reads the one in the working directory).
 *
 * These env vars relocate the configs the MCP clients read and write
 * (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`, `HERMES_HOME`,
 * `HERMES_DATA_DIR_SUFFIX`) or the base directories some of them resolve
 * under (`XDG_CONFIG_HOME`, `APPDATA`, `LOCALAPPDATA`). A test whose fake
 * platform inherits `process.env` (the integration harness) and reaches a
 * real filesystem would otherwise operate on a developer's real config files
 * — including deleting them — so clear them all before any test code runs.
 * MCP tests pass the ones they need in the fake platform's `env`.
 */
import { MCP_CLIENT_ENV_VARS } from "./lib/mcp-client-env.ts";

for (const key of MCP_CLIENT_ENV_VARS) delete process.env[key];

// `clerk migrate import --source firebase` falls back to these when a flag is
// missing, so a developer's own would leak into tests that pass only some.
for (const key of [
  "CLERK_FIREBASE_SIGNER_KEY",
  "CLERK_FIREBASE_SALT_SEPARATOR",
  "CLERK_FIREBASE_ROUNDS",
  "CLERK_FIREBASE_MEM_COST",
]) {
  delete process.env[key];
}
