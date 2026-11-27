/**
 * `clerk mcp install` — register the Clerk remote MCP server in supported clients.
 *
 * URL resolution: `CLERK_MCP_URL` > active env profile `mcpUrl` > Clerk's hosted server.
 * Every client gets a native Streamable HTTP entry with the resolved URL
 * embedded, and runs the OAuth sign-in itself — so switching env profiles
 * means re-running install.
 * Target clients: `--client <id>` (repeatable) > `--all` > human picker > all detected (agent mode).
 * Install always converges: whatever entry exists under the name is replaced,
 * and every clerk 3.x `clerk mcp run` bridge entry in the client — under any
 * name — is cleared (reported as `migrated`).
 * Clients with their own CLI (claude, gemini, vscode, openclaw, hermes) are
 * registered by shelling out to it; Codex (whose CLI add blocks on a browser
 * login) and the rest get their config file written directly.
 */

import { Effect } from "effect";
import { Mode } from "../../lib/mode.ts";
import { cyan, dim, green } from "../../startup/color.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import type { McpClient, McpServerEntry, UpsertResult } from "./clients/types.ts";
import { McpClients } from "./mcp-clients.ts";
import {
  failWhenAllFailed,
  legacyEntryNames,
  type McpOptions,
  pickClients,
  removeLegacyEntries,
  resolveName,
  resolveUrl,
  settleClients,
  targetClients,
  wantsJson,
} from "./shared.ts";

const chooseClients = Effect.fnUntraced(function* (options: McpOptions) {
  // Only agent mode implies "no picker" — `--json` is an output format, not a
  // targeting choice, so a human passing it still gets the interactive picker
  // rather than a surprise install into every detected client.
  if (options.client?.length || options.all || (yield* Mode).isAgent) {
    return yield* targetClients(options);
  }
  const detected = yield* (yield* McpClients).detectInstalled;
  // No clients on the system isn't a pickable state — defer to `targetClients`,
  // which fails with `MCP_NO_CLIENT_DETECTED` with the supported list and the
  // `--client` escape hatch, instead of the picker's empty-selection message.
  if (detected.length === 0) return yield* targetClients(options);
  return yield* pickClients(detected, "Select MCP clients to install into:", {
    autoSelectSingle: true,
  });
});

/** An upsert result, flagged when it replaced a clerk 3.x bridge entry. */
type InstallResult = UpsertResult & { migrated: boolean; legacyRemaining?: string[] };

const install = Effect.fnUntraced(function* (client: McpClient, entry: McpServerEntry) {
  const legacy = yield* legacyEntryNames(client);
  const result = yield* (yield* McpClients).upsert(client, entry);
  // The upsert replaced a legacy entry under this name; one under another
  // name would otherwise linger, dead, and keep `doctor` warning.
  const { removed, remaining } = yield* removeLegacyEntries(
    client,
    legacy.filter((n) => n !== entry.name),
  );
  const migrated = legacy.includes(entry.name) || removed.length > 0;
  return {
    ...result,
    migrated,
    ...(remaining.length > 0 && { legacyRemaining: remaining }),
  } satisfies InstallResult;
});

function resultLine(client: McpClient, result: InstallResult): string {
  const note = result.migrated ? dim(" (replaced the `clerk mcp run` bridge)") : "";
  return `${client.displayName} → ${dim(result.configPath)}: ${green(result.status)}${note}`;
}

// Registering the entry isn't enough — the editor must reload before it
// connects (and sign in, if the server requires it). Surface that for every
// client we just installed into, so "installed" doesn't read as "done and
// working".
function installNextSteps(installed: readonly McpClient[], name: string): string[] {
  return installed.map((client) => `${client.displayName}: ${client.activation(name)}`);
}

/**
 * `clerk mcp install` as an Effect program.
 */
export const mcpInstallProgram = Effect.fn("mcp.install")(
  function* (options: McpOptions) {
    const url = yield* resolveUrl(options);
    const name = yield* resolveName(options);
    const clients = yield* chooseClients(options);
    const json = yield* wantsJson(options);
    const log = yield* Log;
    const output = yield* Output;

    if (clients.length === 0 && json) {
      yield* log.data(JSON.stringify({ url, name, results: [], failures: [] }, null, 2));
      return;
    }
    if (clients.length === 0) {
      yield* log.warn("No MCP clients selected.");
      return;
    }

    yield* output.withGutter(
      `Installing Clerk MCP (${cyan(url)})`,
      Effect.gen(function* () {
        const outcome = yield* settleClients(clients, (c) => install(c, { name, url }));
        const { succeeded, failed } = outcome;
        if (json) {
          yield* log.data(
            JSON.stringify(
              { url, name, results: succeeded.map((s) => s.result), failures: failed },
              null,
              2,
            ),
          );
          yield* failWhenAllFailed(outcome, json);
          return [];
        }
        yield* failWhenAllFailed(outcome, json);
        yield* Effect.forEach(succeeded, ({ client, result }) =>
          log.info(resultLine(client, result)),
        );
        return installNextSteps(
          succeeded.map((s) => s.client),
          name,
        );
      }),
      { json, nextSteps: (steps) => (steps.length > 0 ? steps : undefined) },
    );
  },
  (program) => Effect.provide(program, McpClients.layer),
);

/**
 * Commander action for `clerk mcp install`.
 */
export async function mcpInstall(options: McpOptions = {}): Promise<void> {
  await runCliEffect(mcpInstallProgram(options), MainLayer);
}
