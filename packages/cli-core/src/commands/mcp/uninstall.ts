/**
 * `clerk mcp uninstall` — remove the `clerk` MCP entry from supported clients,
 * along with any clerk 3.x `clerk mcp run` bridge entries (under any name),
 * which no longer connect.
 */

import { Effect } from "effect";
import { Mode } from "../../lib/mode.ts";
import { cyan, dim, green, yellow } from "../../startup/color.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { CLIENTS } from "./clients/registry.ts";
import type { McpClient, RemoveResult } from "./clients/types.ts";
import { collectEntries } from "./collect.ts";
import { McpClients } from "./mcp-clients.ts";
import {
  failWhenAllFailed,
  legacyEntryNames,
  type McpOptions,
  pickClients,
  removeLegacyEntries,
  resolveClients,
  resolveName,
  settleClients,
  wantsJson,
} from "./shared.ts";

function resultLine(client: McpClient, result: RemoveResult): string {
  const label = `${client.displayName} → ${dim(result.configPath)}`;
  return `${label}: ${result.removed ? green("removed") : yellow("not present")}`;
}

const warnNotInstalled = (name: string) =>
  Log.use((log) =>
    log.warn(`No \`${name}\` MCP entry is installed. Run \`clerk mcp install\` to add it.`),
  );

const installedClients = Effect.fnUntraced(function* (name: string) {
  // collectEntries settles per client (an unreadable config warns instead of
  // aborting detection); a failed client is not offered in the picker.
  const { entries, failures } = yield* collectEntries;
  const failed = new Set(failures.map((f) => f.client));
  return CLIENTS.filter(
    (client) =>
      !failed.has(client.id) &&
      entries.some((e) => e.client === client.id && (e.name === name || e.legacy)),
  );
});

type UninstallResult = RemoveResult & { legacyRemaining?: string[] };

/** Remove `name`, then any legacy bridge entries left under other names. */
const removeEntries = Effect.fnUntraced(function* (client: McpClient, name: string) {
  const legacy = (yield* legacyEntryNames(client)).filter((n) => n !== name);
  const result = yield* (yield* McpClients).remove(client, name);
  const { removed, remaining } = yield* removeLegacyEntries(client, legacy);
  return {
    ...result,
    removed: result.removed || removed.length > 0,
    ...(remaining.length > 0 && { legacyRemaining: remaining }),
  } satisfies UninstallResult;
});

const removeFrom = Effect.fnUntraced(function* (
  clients: readonly McpClient[],
  name: string,
  json: boolean,
) {
  const log = yield* Log;
  const outcome = yield* settleClients(clients, (c) => removeEntries(c, name));
  const { succeeded, failed } = outcome;
  const results = succeeded.map((s) => s.result);
  const removedCount = results.filter((r) => r.removed).length;

  if (json) {
    yield* log.data(JSON.stringify({ name, results, failures: failed }, null, 2));
    yield* failWhenAllFailed(outcome, json);
    return;
  }
  yield* failWhenAllFailed(outcome, json);

  if (removedCount === 0) {
    yield* warnNotInstalled(name);
    return;
  }

  // Removing the config entry doesn't drop a live editor session — it lingers
  // until the editor reloads. Surface that as a next step per removed client.
  yield* (yield* Output).withGutter(
    `Removing MCP entry ${cyan(name)}`,
    Effect.forEach(succeeded, ({ client, result }) => log.info(resultLine(client, result))),
    {
      nextSteps: () =>
        succeeded
          .filter(({ result }) => result.removed)
          .map(({ client }) => `Reload ${client.displayName} to drop the active connection.`),
    },
  );
});

/**
 * `clerk mcp uninstall` as an Effect program.
 */
export const mcpUninstallProgram = Effect.fn("mcp.uninstall")(
  function* (options: McpOptions) {
    const name = yield* resolveName(options);
    const json = yield* wantsJson(options);
    const explicit =
      options.client && options.client.length > 0
        ? yield* resolveClients(options.client)
        : undefined;

    // Non-interactive: explicit `--client`, `--all`, or agent mode operate
    // directly on the targeted clients. `--json` alone does NOT skip the picker —
    // it's an output format, and treating it as targeting would let a human
    // inspecting machine output wipe the entry from every client unprompted.
    if (explicit || options.all || (yield* Mode).isAgent) {
      yield* removeFrom(explicit ?? CLIENTS, name, json);
      return;
    }

    // Human, interactive: pick which installed clients to remove from.
    const installed = yield* installedClients(name);
    if (installed.length === 0) {
      yield* warnNotInstalled(name);
      return;
    }

    // The checked clients are removed; nothing is pre-checked, so the safe default
    // (submitting with no selection) removes nothing.
    const toRemove = yield* pickClients(
      installed,
      `Select the clients to remove \`${name}\` from:`,
      {
        required: false,
        preselect: false,
      },
    );
    if (toRemove.length === 0) {
      yield* (yield* Log).info("No clients selected. Nothing removed.");
      return;
    }

    yield* removeFrom(toRemove, name, json);
  },
  (program) => Effect.provide(program, McpClients.layer),
);

/**
 * Commander action for `clerk mcp uninstall`.
 */
export async function mcpUninstall(options: McpOptions = {}): Promise<void> {
  await runCliEffect(mcpUninstallProgram(options), MainLayer);
}
