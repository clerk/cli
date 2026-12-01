/**
 * Loaded before every E2E test file (see `test/e2e/bunfig.toml`). E2E runs with its own config
 * because the unit preload (`packages/cli-core/src/test/preload.ts`) clears the CLERK_* credentials
 * these tests need.
 *
 * MCP client config env vars are still cleared: a developer's own value would point the CLI at
 * their real client configs (see `packages/cli-core/src/test/lib/mcp-client-env.ts`).
 */
import { resolve } from "node:path";
import { MCP_CLIENT_ENV_VARS } from "../../packages/cli-core/src/test/lib/mcp-client-env.ts";

for (const key of MCP_CLIENT_ENV_VARS) delete process.env[key];

// E2E runs from this directory (`bun --cwd=test/e2e test`), but a relative E2E_HAR_DIR is written
// relative to the repo root, as in `E2E_HAR_DIR=test/e2e/.har`.
if (process.env.E2E_HAR_DIR) {
  process.env.E2E_HAR_DIR = resolve(import.meta.dir, "../..", process.env.E2E_HAR_DIR);
}
