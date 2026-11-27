import { Effect } from "effect";
import type { AppContextOptions } from "../../startup/config.ts";
import { keylessCopy } from "../../lib/copy.ts";
import { withApiContext } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { resolveInstanceTarget } from "../../lib/keyless-target.ts";
import { Plapi } from "../../lib/plapi.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { pullKeylessConfig } from "./keyless.ts";
import { printOrWriteJson } from "./output.ts";

interface ConfigPullOptions extends AppContextOptions {
  output?: string;
  keys?: string[];
}

/**
 * `clerk config pull` as an Effect program: prints the targeted instance's
 * config, or writes it to `--output`.
 */
export const configPullProgram = Effect.fn("config.pull")(
  function* (options: ConfigPullOptions) {
    const output = yield* Output;
    const plapi = yield* Plapi;
    const target = yield* resolveInstanceTarget({ ...options, cwd: options.cwd ?? process.cwd() });

    const config = yield* output.withSpinner(
      `Pulling config from ${target.label}...`,
      Effect.gen(function* () {
        if (target.kind === "keyless") {
          return yield* pullKeylessConfig(target.keyless, options.keys);
        }
        return yield* plapi
          .fetchInstanceConfig(target.ctx.appId, target.ctx.instanceId, options.keys)
          .pipe(withApiContext("Failed to fetch config"));
      }),
    );

    // A claimed application's key reads only these groups, and a default pull
    // looks complete: say what it left out. It always reads the instance
    // group, which already says whether it is claimed.
    if (target.kind === "keyless" && !options.keys?.length) {
      const workspaceId = (config.instance as { workspace_id?: unknown } | undefined)?.workspace_id;
      if (typeof workspaceId === "string" && workspaceId.length > 0) {
        yield* (yield* Log).warn(
          keylessCopy.pullCoversLessForClaimed(Object.keys(config), target.keyless.source),
        );
      }
    }

    yield* printOrWriteJson(config, options.output, "Config");
  },
  (program) => Output.use((output) => output.withGutter("Pulling configuration", program)),
);

/**
 * Commander action for `clerk config pull`.
 */
export async function configPull(options: ConfigPullOptions): Promise<void> {
  await runCliEffect(configPullProgram(options), MainLayer);
}
