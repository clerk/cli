/**
 * Shared options and helpers for `clerk mcp` subcommands.
 */

import { Effect, Option, Result } from "effect";
import { Mode } from "../../lib/mode.ts";
import { Environment } from "../../lib/environment.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { McpError, UsageError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { Prompts } from "../../lib/prompts.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { CLIENT_ALIASES, CLIENT_IDS, CLIENTS } from "./clients/registry.ts";
import { MCP_DOCS_URL } from "./clients/types.ts";
import type { ClientId, McpClient } from "./clients/types.ts";
import { type ClientError, clientErrorMessage, McpClients } from "./mcp-clients.ts";

/** Options shared across `clerk mcp` subcommands. */
export type McpOptions = {
  json?: boolean;
  url?: string;
  name?: string;
  /** Raw client IDs from the CLI. Validated through {@link resolveClients}. */
  client?: string[];
  all?: boolean;
};

/** Default MCP server entry name written into client configs. */
export const DEFAULT_ENTRY_NAME = "clerk";

const invalidUrl = (message: string) =>
  new UsageError({ message, code: ERROR_CODE.MCP_URL_REQUIRED });

/**
 * Resolve the MCP server URL from options or environment (`CLERK_MCP_URL` >
 * active env profile > hosted default), validating scheme and rejecting
 * embedded credentials.
 */
export const resolveUrl = Effect.fnUntraced(function* (options: McpOptions) {
  // The environment always resolves to a usable URL (Clerk's hosted server by
  // default), so the only failure mode left is a `CLERK_MCP_URL` value that
  // is malformed or uses a non-network scheme.
  const candidate = options.url ?? (yield* Environment).mcpUrl;
  // Reject non-network schemes so a stray `file:` or `data:` URL can't be
  // written into an editor's MCP config or probed by `doctor` via fetch.
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return yield* invalidUrl(`Invalid MCP URL "${candidate}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return yield* invalidUrl(`MCP URL must use http or https — got "${parsed.protocol}".`);
  }
  // Reject userinfo so a credential can't be written into configs or echoed to
  // stdout; clients authenticate via OAuth, not the URL.
  if (parsed.username !== "" || parsed.password !== "") {
    return yield* invalidUrl(
      "MCP URL must not embed credentials. Remove the user info — the editor signs in via OAuth on first connect.",
    );
  }
  // Normalized form so idempotency doesn't treat `HTTPS://Host` and `https://host` as different.
  return parsed.href;
});

// First char alphanumeric/underscore so a name can never parse as a flag.
const ENTRY_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

/**
 * Resolve the MCP entry name from options, defaulting to
 * {@link DEFAULT_ENTRY_NAME}. Allowlisted rather than escaped: the name is
 * spliced into client CLI argv (on Windows through a `cmd.exe /c` shim where
 * `&`/`|`/`^` are live operators) and used as a config key, and every consumer
 * would need different escaping.
 */
export function resolveName(options: McpOptions): Effect.Effect<string, UsageError> {
  const name = options.name ?? DEFAULT_ENTRY_NAME;
  if (!ENTRY_NAME_PATTERN.test(name)) {
    return Effect.fail(
      new UsageError({
        message: `Invalid MCP entry name "${name}". Use letters, digits, dashes, and underscores (must not start with a dash), max 64 characters.`,
      }),
    );
  }
  return Effect.succeed(name);
}

/**
 * Resolve a list of client ID strings (from CLI `--client` flags) to their
 * canonical {@link McpClient} objects, deduplicating aliases.
 */
export function resolveClients(ids: readonly string[]): Effect.Effect<McpClient[], UsageError> {
  const byId = new Map<string, McpClient>(CLIENTS.map((c) => [c.id, c]));
  const seen = new Set<ClientId>();
  const resolved: McpClient[] = [];
  // Dedupe by canonical id so `--client copilot --client vscode` (aliases of the
  // same client) or a repeated flag operates on each client once.
  for (const id of ids) {
    const client = byId.get(CLIENT_ALIASES[id] ?? id);
    if (!client) {
      return Effect.fail(
        new UsageError({
          message: `Unknown MCP client "${id}". Supported: ${CLIENT_IDS.join(", ")}.`,
          code: ERROR_CODE.MCP_CLIENT_NOT_SUPPORTED,
        }),
      );
    }
    if (seen.has(client.id)) continue;
    seen.add(client.id);
    resolved.push(client);
  }
  return Effect.succeed(resolved);
}

/**
 * Prompt the user to pick from a set of detected clients. Returns all clients
 * when `autoSelectSingle` is true and exactly one is detected.
 */
export const pickClients = Effect.fnUntraced(function* (
  detected: McpClient[],
  message: string,
  options: { autoSelectSingle?: boolean; required?: boolean; preselect?: boolean } = {},
) {
  if (detected.length === 0) return [];
  if (detected.length === 1 && options.autoSelectSingle) return detected;
  const prompts = yield* Prompts;
  const preselect = options.preselect ?? true;
  const selected = yield* prompts.multiselect<ClientId>({
    message,
    options: detected.map((c) => ({ value: c.id, label: `${c.displayName} (${c.scope})` })),
    initialValues: preselect ? detected.map((c) => c.id) : [],
    required: options.required ?? true,
    // Callers pick only when `--client` named none.
    answeredBy: { flag: "--client", value: Option.none() },
  });
  return yield* resolveClients(selected);
});

/**
 * Resolve the target clients from `--client` flags or by detecting installed
 * clients. Fails if no clients are found and none were specified.
 */
export const targetClients = Effect.fnUntraced(function* (options: McpOptions) {
  if (options.client && options.client.length > 0) {
    return yield* resolveClients(options.client);
  }
  const detected = yield* (yield* McpClients).detectInstalled;
  if (detected.length === 0) {
    return yield* new McpError({
      message:
        "No supported MCP clients detected. Install one of: " +
        CLIENTS.map((c) => c.displayName).join(", ") +
        ", or target a specific client with `--client <id>`.",
      code: ERROR_CODE.MCP_NO_CLIENT_DETECTED,
      docsUrl: MCP_DOCS_URL,
    });
  }
  return detected;
});

/** True when output should be machine-readable JSON (explicit flag or agent mode). */
export const wantsJson = (options: McpOptions) =>
  Mode.use((mode) => Effect.succeed(Boolean(options.json) || mode.isAgent));

/**
 * Names of every clerk 3.x `clerk mcp run` bridge entry in this client,
 * whatever it was named (3.x took `--name` too). Best-effort: an unreadable
 * config can't be scanned, and the operation that follows surfaces the read
 * error itself.
 */
export const legacyEntryNames = Effect.fnUntraced(function* (client: McpClient) {
  const clients = yield* McpClients;
  const log = yield* Log;
  return yield* clients.list(client).pipe(
    Effect.map((entries) => entries.filter((entry) => entry.legacy).map((entry) => entry.name)),
    Effect.catch((error) =>
      log
        .debug(`mcp: ${client.id} legacy entry scan failed — ${clientErrorMessage(error)}`)
        .pipe(Effect.as<string[]>([])),
    ),
  );
});

/**
 * Remove the given legacy bridge entries from a client. A failure doesn't fail
 * the client — the operation it accompanies already succeeded — so it is
 * warned with the manual fix and reported back in `remaining`.
 */
export const removeLegacyEntries = Effect.fnUntraced(function* (
  client: McpClient,
  names: readonly string[],
) {
  const clients = yield* McpClients;
  const log = yield* Log;
  const removed: string[] = [];
  const remaining: string[] = [];
  for (const name of names) {
    const result = yield* Effect.result(clients.remove(client, name));
    if (Result.isSuccess(result)) {
      if (result.success.removed) removed.push(name);
      continue;
    }
    remaining.push(name);
    yield* log.warn(
      `${client.displayName}: could not remove the legacy \`${name}\` entry — ${clientErrorMessage(result.failure)}. Remove it with \`clerk mcp uninstall --name ${name}\`.`,
    );
  }
  return { removed, remaining };
});

/** A per-client failure, structurally reportable in `--json` output. */
type ClientFailure = { client: ClientId; error: string };

/** The settled outcome of running an op against every targeted client. */
export interface SettledClients<T> {
  succeeded: { client: McpClient; result: T }[];
  failed: ClientFailure[];
  /** The first client's original error, kept for {@link failWhenAllFailed}. */
  firstError?: ClientError;
}

/**
 * Run an op against each client without letting one client's failure abort
 * the rest. Failures are warned per-client and returned (so JSON consumers
 * see which client failed, not just stderr text). Never fails: callers emit
 * their output first, then call {@link failWhenAllFailed} so the exit code
 * still reflects a total failure.
 */
export const settleClients = Effect.fnUntraced(function* <T, R>(
  clients: readonly McpClient[],
  op: (client: McpClient) => Effect.Effect<T, ClientError, R>,
) {
  const log = yield* Log;
  const settled = yield* Effect.forEach(clients, (client) => Effect.result(op(client)), {
    concurrency: "unbounded",
  });
  const outcome: SettledClients<T> = { succeeded: [], failed: [] };
  for (const [i, result] of settled.entries()) {
    const client = clients[i]!;
    if (Result.isSuccess(result)) {
      outcome.succeeded.push({ client, result: result.success });
      continue;
    }
    outcome.firstError ??= result.failure;
    const message = clientErrorMessage(result.failure);
    outcome.failed.push({ client: client.id, error: message });
    yield* log.warn(`${client.displayName}: ${message}`);
  }
  return outcome;
});

/**
 * Exit non-zero when every targeted client failed. In `--json` mode the
 * `{ results, failures }` envelope is already on stdout — exactly the case
 * where `failures` is most useful — so failing would append a second
 * (error) document and corrupt the stream; set the exit code instead, and
 * hand telemetry the same error so the two modes record the same code. Human
 * mode fails with the first client's original error so the global handler
 * formats it with its code and docs URL.
 */
export const failWhenAllFailed = Effect.fnUntraced(function* (
  outcome: SettledClients<unknown>,
  json: boolean,
) {
  const { firstError } = outcome;
  if (outcome.succeeded.length > 0 || firstError === undefined) return;
  if (!json) return yield* firstError;
  // No request path here: client failures are local errors, so the answer is
  // never read. It is `false` so that if a client ever surfaces an API error,
  // its route is on record as the CLI's.
  yield* (yield* Telemetry).softFail(firstError, { userSuppliedPath: false });
});
