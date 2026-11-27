import { Effect } from "effect";
import { cyan } from "../../startup/color.ts";
import { Log } from "../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import { generateRelayToken } from "./relay-protocol.ts";
import type { WebhooksGlobalOptions } from "./shared.ts";

export type WebhooksTokenOptions = WebhooksGlobalOptions;

/**
 * `clerk webhooks token` as an Effect program: generate a valid relay token
 * (`c_` + 10 base62 chars) for `listen --token`.
 *
 * The bare token is ALWAYS the stdout output (unless `--json`), so it pipes
 * cleanly — including under command substitution, which runs non-interactively:
 *   clerk webhooks listen --token "$(clerk webhooks token)"
 * In interactive (human) mode we also print an animated "Next steps" block on
 * stderr so the pinning command is explicit; it never pollutes the stdout pipe.
 * There is no intro/outro frame: the token line has to stay first on stdout.
 */
export const webhooksTokenProgram = Effect.fn("webhooks.token")(function* (
  options: WebhooksTokenOptions,
) {
  const log = yield* Log;
  const token = generateRelayToken();
  if (options.json) {
    yield* log.data(JSON.stringify({ token }));
    return;
  }
  yield* log.data(token);
  if ((yield* Mode).isAgent) return;
  yield* (yield* Output).nextStepsOutro([
    `That's your relay token (above). Use it:\n     ${cyan(`clerk webhooks listen --token ${token} --forward-to <url>`)}`,
    `Register the Relay URL it prints as an endpoint in your Clerk Dashboard:\n     ${cyan("https://dashboard.clerk.com/last-active?path=webhooks")}`,
  ]);
});

/**
 * Commander action for `clerk webhooks token`.
 */
export async function webhooksToken(options: WebhooksTokenOptions = {}): Promise<void> {
  await runCliEffect(webhooksTokenProgram(options), MainLayer);
}
