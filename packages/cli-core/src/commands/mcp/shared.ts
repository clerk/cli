/**
 * Shared options and helpers for `clerk mcp` subcommands.
 */

import { getMcpUrl } from "../../lib/environment.ts";
import { CliError, ERROR_CODE, errorMessage, throwUsageError } from "../../lib/errors.ts";
import { log } from "../../lib/log.ts";
import { declareSoftExitError } from "../../lib/telemetry.ts";
import { isAgent } from "../../startup/mode.ts";
import { CLIENT_ALIASES, CLIENT_IDS, CLIENTS, detectInstalledClients } from "./clients/registry.ts";
import { MCP_DOCS_URL } from "./clients/types.ts";
import type { ClientId, McpClient } from "./clients/types.ts";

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

/**
 * Resolve the MCP server URL from options or environment (`CLERK_MCP_URL` >
 * active env profile > hosted default), validating scheme and rejecting
 * embedded credentials.
 */
export function resolveUrl(options: McpOptions): string {
  // `getMcpUrl()` always resolves to a usable URL (Clerk's hosted server by
  // default), so the only failure mode left is a `CLERK_MCP_URL` value that
  // is malformed or uses a non-network scheme.
  const candidate = options.url ?? getMcpUrl();
  // Reject non-network schemes so a stray `file:` or `data:` URL can't be
  // written into an editor's MCP config or probed by `doctor` via fetch.
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throwUsageError(`Invalid MCP URL "${candidate}".`, undefined, ERROR_CODE.MCP_URL_REQUIRED);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throwUsageError(
      `MCP URL must use http or https — got "${parsed.protocol}".`,
      undefined,
      ERROR_CODE.MCP_URL_REQUIRED,
    );
  }
  // Reject userinfo so a credential can't be written into configs or echoed to
  // stdout; clients authenticate via OAuth, not the URL.
  if (parsed.username !== "" || parsed.password !== "") {
    throwUsageError(
      "MCP URL must not embed credentials. Remove the user info — the editor signs in via OAuth on first connect.",
      undefined,
      ERROR_CODE.MCP_URL_REQUIRED,
    );
  }
  // Normalized form so idempotency doesn't treat `HTTPS://Host` and `https://host` as different.
  return parsed.href;
}

// First char alphanumeric/underscore so a name can never parse as a flag.
const ENTRY_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

/**
 * Resolve the MCP entry name from options, defaulting to
 * {@link DEFAULT_ENTRY_NAME}. Allowlisted rather than escaped: the name is
 * spliced into client CLI argv (on Windows through a `cmd.exe /c` shim where
 * `&`/`|`/`^` are live operators) and used as a config key, and every consumer
 * would need different escaping.
 */
export function resolveName(options: McpOptions): string {
  const name = options.name ?? DEFAULT_ENTRY_NAME;
  if (!ENTRY_NAME_PATTERN.test(name)) {
    throwUsageError(
      `Invalid MCP entry name "${name}". Use letters, digits, dashes, and underscores (must not start with a dash), max 64 characters.`,
    );
  }
  return name;
}

/**
 * Resolve a list of client ID strings (from CLI `--client` flags) to their
 * canonical {@link McpClient} objects, deduplicating aliases.
 */
export function resolveClients(ids: readonly string[]): McpClient[] {
  const byId = new Map<string, McpClient>(CLIENTS.map((c) => [c.id, c]));
  const seen = new Set<ClientId>();
  // Dedupe by canonical id so `--client copilot --client vscode` (aliases of the
  // same client) or a repeated flag operates on each client once.
  return ids.flatMap((id) => {
    const client = byId.get(CLIENT_ALIASES[id] ?? id);
    if (!client) {
      throwUsageError(
        `Unknown MCP client "${id}". Supported: ${CLIENT_IDS.join(", ")}.`,
        undefined,
        ERROR_CODE.MCP_CLIENT_NOT_SUPPORTED,
      );
    }
    if (seen.has(client.id)) return [];
    seen.add(client.id);
    return [client];
  });
}

/**
 * Prompt the user to pick from a set of detected clients. Returns all clients
 * when `autoSelectSingle` is true and exactly one is detected.
 */
export async function pickClients(
  detected: McpClient[],
  message: string,
  options: { autoSelectSingle?: boolean; required?: boolean; preselect?: boolean } = {},
): Promise<McpClient[]> {
  if (detected.length === 0) return [];
  if (detected.length === 1 && options.autoSelectSingle) return detected;
  // Imported lazily (like `doctor` does) so the prompt layer stays off the
  // module-load path for non-interactive callers and tests.
  const { multiselect } = await import("../../lib/prompts.ts");
  const preselect = options.preselect ?? true;
  const selected = await multiselect<ClientId>({
    message,
    options: detected.map((c) => ({ value: c.id, label: `${c.displayName} (${c.scope})` })),
    initialValues: preselect ? detected.map((c) => c.id) : [],
    required: options.required ?? true,
  });
  return resolveClients(selected);
}

/**
 * Resolve the target clients from `--client` flags or by detecting installed
 * clients in `cwd`. Throws if no clients are found and none were specified.
 */
export async function targetClients(options: McpOptions, cwd: string): Promise<McpClient[]> {
  if (options.client && options.client.length > 0) {
    return resolveClients(options.client);
  }
  const detected = await detectInstalledClients(cwd);
  if (detected.length === 0) {
    throw new CliError(
      "No supported MCP clients detected. Install one of: " +
        CLIENTS.map((c) => c.displayName).join(", ") +
        ", or target a specific client with `--client <id>`.",
      { code: ERROR_CODE.MCP_NO_CLIENT_DETECTED, docsUrl: MCP_DOCS_URL },
    );
  }
  return detected;
}

/** True when output should be machine-readable JSON (explicit flag or agent mode). */
export function wantsJson(options: McpOptions): boolean {
  return Boolean(options.json) || isAgent();
}

/**
 * Names of every clerk 3.x `clerk mcp run` bridge entry in this client,
 * whatever it was named (3.x took `--name` too). Best-effort: an unreadable
 * config can't be scanned, and the operation that follows surfaces the read
 * error itself.
 */
export async function legacyEntryNames(client: McpClient, cwd: string): Promise<string[]> {
  try {
    const entries = await client.list(cwd);
    return entries.filter((entry) => entry.legacy).map((entry) => entry.name);
  } catch (error) {
    log.debug(`mcp: ${client.id} legacy entry scan failed — ${errorMessage(error)}`);
    return [];
  }
}

/**
 * Remove the given legacy bridge entries from a client. A failure doesn't fail
 * the client — the operation it accompanies already succeeded — so it is
 * warned with the manual fix and reported back in `remaining`.
 */
export async function removeLegacyEntries(
  client: McpClient,
  names: readonly string[],
  cwd: string,
): Promise<{ removed: string[]; remaining: string[] }> {
  const removed: string[] = [];
  const remaining: string[] = [];
  for (const name of names) {
    try {
      if ((await client.remove(name, cwd)).removed) removed.push(name);
    } catch (error) {
      remaining.push(name);
      log.warn(
        `${client.displayName}: could not remove the legacy \`${name}\` entry — ${errorMessage(error)}. Remove it with \`clerk mcp uninstall --name ${name}\`.`,
      );
    }
  }
  return { removed, remaining };
}

/** A per-client failure, structurally reportable in `--json` output. */
type ClientFailure = { client: ClientId; error: string };

/** The settled outcome of running an op against every targeted client. */
export interface SettledClients<T> {
  succeeded: { client: McpClient; result: T }[];
  failed: ClientFailure[];
  /** The first client's original error, kept for {@link failWhenAllFailed}. */
  firstError?: unknown;
}

/**
 * Run an async op against each client without letting one client's failure
 * abort the rest — `Promise.all` is fail-fast and would discard every other
 * client's result on the first rejection. Failures are warned per-client and
 * returned (so JSON consumers see which client failed, not just stderr text).
 * Never throws: callers emit their output first, then call
 * {@link failWhenAllFailed} so the exit code still reflects a total failure.
 */
export async function settleClients<T>(
  clients: readonly McpClient[],
  op: (client: McpClient) => Promise<T>,
): Promise<SettledClients<T>> {
  const settled = await Promise.allSettled(clients.map(op));
  const succeeded: { client: McpClient; result: T }[] = [];
  const failed: ClientFailure[] = [];
  let firstError: unknown;
  for (const [i, outcome] of settled.entries()) {
    const client = clients[i]!;
    if (outcome.status === "fulfilled") {
      succeeded.push({ client, result: outcome.value });
      continue;
    }
    firstError ??= outcome.reason;
    failed.push({ client: client.id, error: errorMessage(outcome.reason) });
    log.warn(`${client.displayName}: ${errorMessage(outcome.reason)}`);
  }
  return { succeeded, failed, firstError };
}

/**
 * Exit non-zero when every targeted client failed. In `--json` mode the
 * `{ results, failures }` envelope is already on stdout — exactly the case
 * where `failures` is most useful — so rethrowing would append a second
 * (error) document and corrupt the stream; set the exit code instead, and
 * hand telemetry the same error so the two modes record the same code. Human
 * mode rethrows the first client's original error so the global handler
 * formats it with its code and docs URL.
 */
export function failWhenAllFailed(outcome: SettledClients<unknown>, json: boolean): void {
  if (outcome.succeeded.length > 0 || outcome.firstError === undefined) return;
  if (!json) throw outcome.firstError;
  // No request path here: client failures are local `CliError`s, so the
  // answer is never read. It is `false` so that if a client ever surfaces an
  // `ApiError`, its route is on record as the CLI's.
  declareSoftExitError(outcome.firstError, { userSuppliedPath: false });
  process.exitCode = 1;
}
