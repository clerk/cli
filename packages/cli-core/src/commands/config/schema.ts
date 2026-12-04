import { Effect } from "effect";
import type { AppContextOptions } from "../../startup/config.ts";
import { keylessCopy } from "../../lib/copy.ts";
import { ClaimRequiredError, withApiContext } from "../../lib/errors.ts";
import { keyAccess, resolveInstanceTarget } from "../../lib/keyless-target.ts";
import { Plapi } from "../../lib/plapi.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { printOrWriteJson } from "./output.ts";

interface ConfigSchemaOptions extends AppContextOptions {
  output?: string;
  keys?: string[];
}

/**
 * `clerk config schema` as an Effect program: prints the targeted instance's
 * config schema, or writes it to `--output`.
 */
export const configSchemaProgram = Effect.fn("config.schema")(
  function* (options: ConfigSchemaOptions) {
    const output = yield* Output;
    const plapi = yield* Plapi;

    // Same shape as config push/put: resolve the target once, branch on kind.
    const target = yield* resolveInstanceTarget({ ...options, cwd: options.cwd ?? process.cwd() });
    if (target.kind === "keyless") {
      return yield* new ClaimRequiredError({
        message: keylessCopy.schemaNeedsClaimedApplication(yield* keyAccess(target.keyless)),
      });
    }

    const ctx = target.ctx;

    yield* output.info(`Pulling config schema from ${ctx.appLabel} (${ctx.instanceLabel})...`);

    const schema = yield* plapi
      .fetchInstanceConfigSchema(ctx.appId, ctx.instanceId, options.keys)
      .pipe(withApiContext("Failed to fetch config schema"));

    yield* printOrWriteJson(schema, options.output, "Schema");
  },
  (program) => Output.use((output) => output.withGutter("Fetching configuration schema", program)),
);

/**
 * Commander action for `clerk config schema`.
 */
export async function configSchema(options: ConfigSchemaOptions): Promise<void> {
  await runCliEffect(configSchemaProgram(options), MainLayer);
}
