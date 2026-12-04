import { Effect } from "effect";
import { Log } from "../../lib/log.ts";
import { Mode } from "../../lib/mode.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { CHECKS } from "./catalog.ts";
import { formatCatalogHuman, formatCatalogJson } from "./format.ts";

/**
 * `clerk security checks` as an Effect program: the catalog, without
 * contacting Clerk.
 */
export const securityChecksProgram = Effect.fn("security.checks")(function* (
  options: { json?: boolean } = {},
) {
  const log = yield* Log;
  if (options.json || (yield* Mode).isAgent) {
    yield* log.data(formatCatalogJson(CHECKS));
    return;
  }
  for (const line of formatCatalogHuman(CHECKS)) yield* log.info(line);
  yield* log.info("Run `clerk security audit` to evaluate the linked instance.");
});

/**
 * Commander action for `clerk security checks`.
 */
export async function securityChecks(options: { json?: boolean } = {}): Promise<void> {
  await runCliEffect(securityChecksProgram(options), MainLayer);
}
