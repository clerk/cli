/**
 * Vitest setup for the e2e project in the root `vitest.config.mts`. Unlike the
 * unit setup it keeps the CLERK_* credentials and API URLs: the fixtures need
 * `CLERK_PLATFORM_API_KEY` and `CLERK_CLI_TEST_APP_ID`. Each fixture already
 * runs the CLI with its own `CLERK_CONFIG_DIR` in its own temp dir.
 */
import { basename, delimiter } from "node:path";
import { MCP_CLIENT_ENV_VARS } from "../../packages/cli-core/src/test/lib/mcp-client-env.ts";
// Load the version module first, so its build-time fallback resolves the same
// way in every worker.
import "../../packages/cli-core/src/startup/version.ts";

for (const key of MCP_CLIENT_ENV_VARS) delete process.env[key];

// `bun --bun vitest` puts a `node` that runs Bun (`/tmp/bun-node-<uid>-<rev>/node`)
// first on PATH, and children inherit it: `npx` and the fixture dev servers and
// builds would run on Bun, and `npx node …` tries to install the `node` package.
// Drop it so they run on Node, as they do in CI; this worker already runs on Bun.
// `Bun.$` reads the live `process.env`, as do children given `{ ...process.env }`.
process.env.PATH = process.env.PATH?.split(delimiter)
  .filter((dir) => !basename(dir).startsWith("bun-node-"))
  .join(delimiter);
