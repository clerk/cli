/**
 * `clerk api`: route to the interactive builder, the endpoint list, or a
 * single request, inside the command's frame.
 */

import { Effect } from "effect";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { apiInteractiveProgram } from "./interactive.ts";
import { apiLsProgram } from "./ls.ts";
import { type ApiOptions, type ApiOutcome, apiRequestProgram } from "./request.ts";

export type { ApiOptions } from "./request.ts";

/**
 * `clerk api [endpoint] [filter]` as an Effect program.
 */
export const apiProgram = Effect.fn("api")(
  function* (endpoint: string | undefined, filter: string | undefined, options: ApiOptions) {
    // Route: no args → interactive builder
    if (!endpoint) return yield* apiInteractiveProgram(options);

    // Route: "ls" → list endpoints
    if (endpoint === "ls") {
      yield* apiLsProgram(filter, options);
      return "success" as ApiOutcome;
    }

    return yield* apiRequestProgram(endpoint, options);
  },
  (program) =>
    Output.use((output) =>
      output.withGutter("Calling Clerk API", program, {
        outro: (outcome: ApiOutcome) => (outcome === "failed" ? "Failed" : "Done"),
      }),
    ),
);

/**
 * Commander action for `clerk api`.
 */
export async function api(
  endpoint: string | undefined,
  filter: string | undefined,
  options: ApiOptions,
): Promise<void> {
  await runCliEffect(apiProgram(endpoint, filter, options), MainLayer);
}
