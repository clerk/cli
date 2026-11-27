/**
 * `clerk mcp list` — show Clerk-named entries across detected MCP clients.
 *
 * Walks the registry, reads each client's config (if present), and reports
 * any entry whose name is `clerk` or whose URL hostname is under `clerk.com`,
 * plus clerk 3.x `clerk mcp run` bridge entries, flagged `legacy` (the bridge
 * was removed in 4.0; `clerk mcp install` replaces them).
 */

import { Effect } from "effect";
import { cyan, dim, yellow } from "../../startup/color.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import type { ListEntry } from "./clients/types.ts";
import { collectEntries } from "./collect.ts";
import { McpClients } from "./mcp-clients.ts";
import { type McpOptions, wantsJson } from "./shared.ts";

const COLUMN_PADDING = 2;

function columnWidth(header: string, values: string[]): number {
  return Math.max(header.length, ...values.map((v) => v.length)) + COLUMN_PADDING;
}

// A legacy entry stores no URL, so show what it is instead of the URL it
// would have resolved to.
const LEGACY_LABEL = "clerk mcp run (legacy)";

function urlCell(entry: ListEntry): string {
  return entry.legacy ? LEGACY_LABEL : entry.url;
}

function formatTable(entries: ListEntry[]): string[] {
  const clientWidth = columnWidth(
    "CLIENT",
    entries.map((e) => e.client),
  );
  const nameWidth = columnWidth(
    "NAME",
    entries.map((e) => e.name),
  );
  const urlWidth = columnWidth("URL", entries.map(urlCell));

  const header = `${"CLIENT".padEnd(clientWidth)}${"NAME".padEnd(nameWidth)}${"URL".padEnd(urlWidth)}PATH`;
  const rows = entries.map((e) => {
    const client = cyan(e.client.padEnd(clientWidth));
    const name = e.name.padEnd(nameWidth);
    const padded = urlCell(e).padEnd(urlWidth);
    const url = e.legacy ? yellow(padded) : padded;
    return `${client}${name}${url}${dim(e.configPath)}`;
  });

  return [dim(header), ...rows];
}

/**
 * `clerk mcp list` as an Effect program.
 */
export const mcpListProgram = Effect.fn("mcp.list")(
  function* (options: McpOptions) {
    const output = yield* Output;
    // Unreadable configs are warned per client by collectEntries (stderr)
    // and carried in `failures` so JSON/agent consumers see them structurally too.
    const { entries: all, failures } = yield* collectEntries;

    if (yield* wantsJson(options)) {
      yield* (yield* Log).data(
        JSON.stringify(
          {
            entries: all,
            failures: failures.map((f) => ({ client: f.client, error: f.message })),
          },
          null,
          2,
        ),
      );
      return;
    }

    yield* output.withGutter(
      "Listing Clerk MCP entries",
      Effect.gen(function* () {
        if (all.length === 0) {
          // An unreadable config is not "nothing installed" — an entry may be
          // hiding inside it. Don't claim a clean slate we couldn't verify.
          if (failures.length > 0) {
            const clients = failures.map((f) => f.displayName).join(", ");
            yield* output.warn(
              `Some MCP configs could not be read (${clients}) — fix or remove them, then re-run \`clerk mcp list\`.`,
            );
            return undefined;
          }
          yield* output.warn(
            "No Clerk MCP entries found. Run `clerk mcp install` to register one.",
          );
          return undefined;
        }
        yield* output.message(formatTable(all));
        yield* output.message(`${all.length} entr${all.length === 1 ? "y" : "ies"}`);
        const legacySteps = all.some((e) => e.legacy)
          ? [
              "Re-run `clerk mcp install` to replace legacy `clerk mcp run` entries — they no longer connect.",
            ]
          : [];
        return [
          ...legacySteps,
          "Verify a server is reachable with `clerk doctor`.",
          "Remove an entry with `clerk mcp uninstall`.",
        ];
      }),
      { nextSteps: (steps) => steps },
    );
  },
  (program) => Effect.provide(program, McpClients.layer),
);

/**
 * Commander action for `clerk mcp list`.
 */
export async function mcpList(options: McpOptions = {}): Promise<void> {
  await runCliEffect(mcpListProgram(options), MainLayer);
}
