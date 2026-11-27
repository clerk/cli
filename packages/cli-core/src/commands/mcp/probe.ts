/**
 * MCP `initialize` handshake probe.
 *
 * Performs the JSON-RPC `initialize` call every MCP client makes and confirms
 * the server answers with a result carrying `serverInfo` — the actual MCP
 * contract, independent of any OAuth-metadata side channel. Used by the
 * `clerk doctor` MCP health check. Never fails: the result says what went
 * wrong, so the caller can fold it into a `CheckResult`.
 */

import { Duration, Effect } from "effect";
import { HttpClientRequest } from "effect/http";
import { isRecord } from "../../startup/objects.ts";
import { failureMessage } from "../../lib/errors.ts";
import { ClerkHttpClient, isOkStatus } from "../../lib/fetch.ts";
import { CURRENT_VERSION } from "../../startup/version.ts";
// Type-only: erased at compile, so the SDK stays a devDependency and is never
// bundled — it exists purely as a TS gate keeping this request spec-valid.
import type { InitializeRequest, JSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";

// Discriminated on `ok`: a healthy probe always carries a server name; a failed
// one never does. "ok but no serverName" is unrepresentable. `authRequired`
// marks a 401/403 answer: the server is demonstrably there, it just gates the
// handshake behind auth we don't send — callers should report "reachable,
// requires authentication" rather than "not reachable".
export type McpProbeResult =
  | { ok: true; status: number; serverName: string }
  | { ok: false; status?: number; error?: string; authRequired?: boolean };

// A hostile or wrong URL shouldn't hang the CLI: cap the probe so a slow or
// never-ending response surfaces as a failure instead of blocking forever.
// 5s covers a cold-start server while keeping `clerk doctor` snappy on a dead one.
const PROBE_TIMEOUT = Duration.seconds(5);

const INITIALIZE_REQUEST = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "clerk-cli", version: CURRENT_VERSION },
  },
} satisfies JSONRPCRequest & InitializeRequest;

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Reassemble the `data:` payload of a single SSE event block. The SSE spec
// allows a payload to span several `data:` lines; they join back with
// newlines. Returns "" when the block carries no data lines.
function sseEventData(rawEvent: string): string {
  return rawEvent
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .join("\n");
}

// The streamable-HTTP transport answers `initialize` as either application/json
// or a text/event-stream frame (`event: message\ndata: {…}`). Pull the JSON-RPC
// payload out of whichever the server returned. For SSE, reassemble the first
// event's `data:` lines (the spec allows a payload to span several).
function parseHandshake(contentType: string, body: string): unknown {
  if (!contentType.includes("text/event-stream")) return safeJsonParse(body);
  const firstEvent = body.split(/\r?\n\r?\n/)[0] ?? "";
  const data = sseEventData(firstEvent);
  return data === "" ? undefined : safeJsonParse(data);
}

// Strip control chars so a server-supplied name can't smuggle terminal escape
// sequences into `doctor` output.
function stripControl(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code >= 0x20 && code !== 0x7f) out += char;
  }
  return out;
}

// A valid `initialize` result carries `serverInfo.name`; its presence is what
// distinguishes a real MCP server from a URL that merely returns 200.
function readServerName(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const result = (payload as { result?: unknown }).result;
  if (!isRecord(result)) return undefined;
  const serverInfo = (result as { serverInfo?: unknown }).serverInfo;
  if (!isRecord(serverInfo)) return undefined;
  const name = (serverInfo as { name?: unknown }).name;
  return typeof name === "string" ? stripControl(name) : undefined;
}

// What `AbortSignal.timeout` rejects with, so a timed-out probe reads the same.
const timedOut = () => Effect.fail(new Error("The operation timed out."));

export const probeMcp = Effect.fn("mcp.probe")(
  function* (url: string): Effect.fn.Return<McpProbeResult, unknown, ClerkHttpClient> {
    const client = (yield* ClerkHttpClient).client("mcp");
    const response = yield* client.execute(
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json, text/event-stream"),
        HttpClientRequest.bodyText(JSON.stringify(INITIALIZE_REQUEST), "application/json"),
      ),
    );
    // The hosted server answers an unauthenticated `initialize` with 401 and
    // a `WWW-Authenticate` pointing at its protected-resource metadata
    // (RFC 9728). That is reachable, not broken: `doctor` must not flag a
    // just-installed entry — editors run the OAuth flow this probe doesn't.
    if (response.status === 401 || response.status === 403) {
      return { ok: false, status: response.status, authRequired: true };
    }
    if (!isOkStatus(response)) return { ok: false, status: response.status };

    const contentType = response.headers["content-type"] ?? "";
    const serverName = readServerName(parseHandshake(contentType, yield* response.text));
    if (serverName === undefined) {
      return { ok: false, status: response.status, error: "no MCP initialize result" };
    }
    return { ok: true, status: response.status, serverName };
  },
  Effect.timeoutOrElse({ duration: PROBE_TIMEOUT, orElse: timedOut }),
  Effect.catch((error) =>
    Effect.succeed<McpProbeResult>({ ok: false, error: failureMessage(error) }),
  ),
);
