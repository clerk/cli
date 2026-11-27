/**
 * Aggregate Clerk MCP entries across every supported client.
 *
 * Deliberately light on imports (just the client registry and service) so it
 * can be reused by `clerk doctor`'s MCP check without dragging in
 * `shared.ts`'s heavier graph (env profiles, interactive prompts).
 * Clients settle independently, so a single bad config can't sink the
 * aggregate — but it is reported as a failure, not folded into "no entries",
 * so callers like `doctor` can tell a corrupt config apart from a clean slate.
 */

import { Effect, Result } from "effect";
import { Log } from "../../lib/log.ts";
import { CLIENTS } from "./clients/registry.ts";
import type { ClientId, ListEntry } from "./clients/types.ts";
import { clientErrorMessage, McpClients } from "./mcp-clients.ts";

/** A client whose config exists but couldn't be read or parsed. */
export interface CollectFailure {
  client: ClientId;
  displayName: string;
  message: string;
}

export interface CollectResult {
  entries: ListEntry[];
  failures: CollectFailure[];
}

/**
 * Every client's Clerk entries. Never fails: an unreadable config is warned
 * and reported in `failures`.
 */
export const collectEntries = Effect.gen(function* () {
  const clients = yield* McpClients;
  const log = yield* Log;
  const settled = yield* Effect.forEach(CLIENTS, (c) => Effect.result(clients.list(c)), {
    concurrency: "unbounded",
  });
  const result: CollectResult = { entries: [], failures: [] };
  for (const [i, outcome] of settled.entries()) {
    if (Result.isSuccess(outcome)) {
      result.entries.push(...outcome.success);
      continue;
    }
    const client = CLIENTS[i]!;
    const message = clientErrorMessage(outcome.failure);
    result.failures.push({ client: client.id, displayName: client.displayName, message });
    yield* log.warn(`${client.displayName}: could not read MCP config — ${message}`);
  }
  return result;
});
