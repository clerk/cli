/**
 * Switch the active Clerk CLI environment (e.g. production, staging).
 *
 * Persists the choice in the CLI config file so all subsequent commands
 * use the selected environment's API endpoints and OAuth credentials.
 * Auth tokens are stored per-environment, so switching back does not
 * require re-authentication.
 */

import { Effect, Layer, Option } from "effect";
import { Mode } from "../../lib/mode.ts";
import { CliConfig } from "../../lib/config.ts";
import { CredentialStore } from "../../lib/credential-store.ts";
import { Environment } from "../../lib/environment.ts";
import { InvalidEnvironmentError, NoInteractiveTerminalError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import { Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";

/**
 * Whether `envName` has credentials stored. Auth tokens are stored per
 * environment, so this reads that environment's store, not the active one's.
 */
const hasStoredCredentials = (envName: string) =>
  CredentialStore.use((store) => store.read).pipe(
    Effect.map(Option.isSome),
    // Fresh, or the memo map hands back the active environment's store.
    Effect.provide(
      Layer.fresh(CredentialStore.layer.pipe(Layer.provide(Environment.layerFor(envName)))),
    ),
  );

/**
 * `clerk switch-env` as an Effect program. Resolves with the next steps to
 * close the frame with, or `undefined` for a plain "Done".
 */
export const switchEnvProgram = Effect.fn("switch-env")(
  function* (environmentArg: string | undefined) {
    const { envName: current, availableEnvs: available } = yield* Environment;
    const log = yield* Log;

    // No argument: show interactive picker (human) or print info (non-interactive)
    let target = environmentArg;
    if (target === undefined) {
      const { isHuman } = yield* Mode;
      const prompts = yield* Prompts;
      if (isHuman && available.length > 1 && prompts.stdinIsTerminal) {
        target = yield* prompts.select({
          message: "Switch to environment:",
          choices: available.map((env) => ({
            name: env === current ? `${env} (current)` : env,
            value: env,
          })),
          default: current,
        });
      } else if (isHuman && available.length > 1) {
        return yield* new NoInteractiveTerminalError({
          message:
            "No interactive terminal available — pass an environment name explicitly: `clerk switch-env <name>`",
        });
      } else if (available.length <= 1) {
        yield* log.info(`Current environment: ${current}`);
        yield* log.info("Only one environment configured — nothing to switch to.");
        return undefined;
      } else {
        yield* log.info(`Current environment: ${current}`);
        yield* log.info(`Available environments: ${available.join(", ")}`);
        return undefined;
      }
    }

    if (!available.includes(target)) {
      return yield* new InvalidEnvironmentError({
        message: `Unknown environment "${target}". Available environments: ${available.join(", ")}`,
      });
    }

    if (current === target) {
      yield* log.data(`Already on ${target} environment.`);
      return undefined;
    }

    yield* (yield* CliConfig).setEnvironment(target);
    yield* log.data(`Switched from ${current} to ${target}.`);

    if (!(yield* hasStoredCredentials(target))) {
      yield* log.data(`No credentials found for ${target}.`);
      return NEXT_STEPS.SWITCH_ENV_NO_TOKEN;
    }
    return NEXT_STEPS.SWITCH_ENV;
  },
  (program) =>
    Output.use((output) =>
      output.withGutter("Switching environment", program, {
        nextSteps: (steps) => steps,
        leaveOpen: true,
      }),
    ),
);

/**
 * Commander action for `clerk switch-env`.
 */
export async function switchEnv(environment: string | undefined): Promise<void> {
  await runCliEffect(switchEnvProgram(environment), MainLayer);
}
