/**
 * `clerk doctor` MCP reachability check.
 *
 * Kept in its own file — rather than `checks.ts` — so the doctor check graph
 * doesn't import `mcp/shared.ts` (env profiles, prompts) and the module cycle
 * that comes with it. Uses only the light `collect`/`probe` programs.
 */

import { Effect } from "effect";
import type { ListEntry } from "../mcp/clients/types.ts";
import { collectEntries } from "../mcp/collect.ts";
import { McpClients } from "../mcp/mcp-clients.ts";
import { type McpProbeResult, probeMcp } from "../mcp/probe.ts";
import { CHECK_NAME } from "./types.ts";

type UrlProbe = { url: string; result: McpProbeResult };

// A 401/403 answer proves the server is there — it gates the handshake behind
// auth the editor performs itself — so it reads as reachable, not broken.
function isReachable(result: McpProbeResult): boolean {
  return result.ok || result.authRequired === true;
}

function describeReachable(probes: UrlProbe[]): string {
  return probes
    .map(({ url, result }) =>
      result.ok ? `${result.serverName} (${url})` : `authentication required (${url})`,
    )
    .join(", ");
}

function describeFailure(result: McpProbeResult): string {
  if (result.ok) return "unknown";
  if (result.error !== undefined) return result.error;
  return result.status !== undefined ? `HTTP ${result.status}` : "unknown";
}

function describeUnreachable(unreachable: UrlProbe[], total: number): string {
  const subject =
    total === 1 ? "Configured MCP server is" : "One or more configured MCP servers are";
  return `${subject} not reachable (${unreachable.map((p) => p.url).join(", ")})`;
}

// Clients can point at different URLs (e.g. local dev in one, hosted in
// another), so probe every distinct one — a healthy first entry must not mask
// a broken second.
const probeEntries = (entries: ListEntry[]) =>
  Effect.forEach(
    [...new Set(entries.map((e) => e.url))],
    (url) => Effect.map(probeMcp(url), (result): UrlProbe => ({ url, result })),
    { concurrency: "unbounded" },
  );

export const checkMcp = Effect.fn("doctor.checkMcp")(function* () {
  // Only meaningful if the user actually registered a Clerk MCP entry —
  // otherwise skip silently rather than probing a server they don't use.
  const { entries: all, failures } = yield* Effect.provide(collectEntries, McpClients.layer);
  // A legacy `clerk mcp run` entry can't connect no matter what the server
  // does — the bridge it launches was removed — so don't probe on its behalf.
  const legacy = all.filter((e) => e.legacy);
  const entries = all.filter((e) => !e.legacy);
  const probes = yield* probeEntries(entries);
  const unreachable = probes.filter((p) => !isReachable(p.result));

  // An unreadable client config is not "nothing installed" — a previously
  // registered entry may be hiding inside it. The stderr warning alone gets
  // clobbered by the doctor spinner, so it must surface in the check result.
  if (failures.length > 0) {
    const clients = failures.map((f) => f.displayName).join(", ");
    return {
      name: CHECK_NAME.mcp,
      status: "warn" as const,
      message: `Could not read the MCP config for ${clients}`,
      detail: [
        ...failures.map((f) => `${f.displayName}: ${f.message}`),
        ...unreachable.map((p) => `${p.url}: ${describeFailure(p.result)}`),
      ].join("; "),
      remedy: "Fix or remove the unreadable config file, then re-run `clerk mcp install`.",
    };
  }

  if (legacy.length > 0) {
    const clients = [...new Set(legacy.map((e) => e.client))].join(", ");
    return {
      name: CHECK_NAME.mcp,
      status: "warn" as const,
      message: `Legacy \`clerk mcp run\` entries no longer connect (${clients})`,
      detail: [
        ...legacy.map((e) => `${e.client}: "${e.name}" in ${e.configPath}`),
        ...unreachable.map((p) => `${p.url}: ${describeFailure(p.result)}`),
      ].join("; "),
      remedy:
        "The `clerk mcp run` bridge was removed in clerk 4.0. Re-run `clerk mcp install` to switch to the HTTP-based server.",
    };
  }

  if (entries.length === 0) {
    return {
      name: CHECK_NAME.mcp,
      status: "pass" as const,
      message: "Skipped (no Clerk MCP entry installed)",
    };
  }

  if (unreachable.length === 0) {
    return {
      name: CHECK_NAME.mcp,
      status: "pass" as const,
      message: `Reachable — ${describeReachable(probes)}`,
    };
  }

  return {
    name: CHECK_NAME.mcp,
    status: "warn" as const,
    message: describeUnreachable(unreachable, probes.length),
    detail: unreachable.map((p) => `${p.url}: ${describeFailure(p.result)}`).join("; "),
    remedy: "Verify the server is running, or re-run `clerk mcp install` if the URL changed.",
  };
});
