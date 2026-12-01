/// <reference path="../../packages/cli-core/src/globals.d.ts" />
/**
 * Vitest setup for the e2e project in the root `vitest.config.mts`. Unlike the
 * unit setup it keeps the CLERK_* credentials and API URLs: the fixtures need
 * `CLERK_PLATFORM_API_KEY` and `CLERK_CLI_TEST_APP_ID`. Each fixture already
 * runs the CLI with its own `CLERK_CONFIG_DIR` in its own temp dir.
 */
import { MCP_CLIENT_ENV_VARS } from "../../packages/cli-core/src/test/lib/mcp-client-env.ts";
// Load the version module first, so its build-time fallback resolves the same
// way in every worker.
import "../../packages/cli-core/src/startup/version.ts";

for (const key of MCP_CLIENT_ENV_VARS) delete process.env[key];
