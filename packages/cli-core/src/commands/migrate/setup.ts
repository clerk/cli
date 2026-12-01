/**
 * What every `clerk migrate` command shares: the flags several of them
 * declare, and the setup that runs ahead of each handler.
 */

import { Effect, Option } from "effect";
import { Flag } from "effect/cli";
import {
  action,
  booleanFlag,
  ModeFlag,
  optional,
  stringFlag,
  switchFlag,
  idFlag,
} from "../../lib/command.ts";
import { markMigrateRequests } from "../../startup/fetch.ts";
import { setMode } from "../../startup/mode.ts";
import { setTelemetryTarget } from "../../startup/telemetry.ts";
import { setAssumeYes } from "./lib/assume-yes.ts";
import { RUNS_DIR_DESCRIPTION } from "./lib/runs-dir.ts";

/** `-y, --yes`. */
export const yesFlag = (description: string) =>
  booleanFlag("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDefault(false),
    Flag.withDescription(description),
  );

/** `-o, --output <path>`. */
export const outputFlag = () =>
  optional(
    Flag.String("output").pipe(
      Flag.withAlias("o"),
      Flag.withDescription("Write the export here instead of the run folder"),
    ),
  );

export const runsDirFlag = () => stringFlag("runs-dir", RUNS_DIR_DESCRIPTION);
export const jsonFlag = (description: string) => switchFlag("json", description);

/** Which app and instance a command targets. */
export const targetingFlags = () => ({
  secretKey: stringFlag("secret-key", "Backend API secret key to use"),
  app: idFlag("app", "Application ID to target (works from any directory)"),
  instance: idFlag("instance", "Instance to target (dev, prod, or a full instance ID)"),
});

/** The flags the setup reads; a command that declares none of them reads as absent. */
export interface SetupFlags {
  readonly yes?: boolean;
  readonly json?: boolean;
  readonly app?: string;
  readonly instance?: string;
}

/**
 * `-y` is read several layers down (by the credential-retry loop and the
 * import), so it is resolved once here rather than threaded through every
 * call; a command that declares no `-y` resolves to false.
 *
 * `--json` means nobody is reading a prompt, so it runs the command in agent
 * mode: every prompt in this tree already stands down for an agent, with the
 * usage error naming what to pass instead. An explicit `--mode` still wins.
 */
function setup(input: SetupFlags, mode: "human" | "agent" | undefined): void {
  // So the Backend API logs can tell a migration's creates from `clerk users create`.
  markMigrateRequests();
  setAssumeYes(Boolean(input.yes));
  if (input.json && !mode) setMode("agent");
  // A hint, so a run that fails before its target resolves still names it.
  // Aliases like `--instance dev` and app labels are dropped.
  setTelemetryTarget({ appId: input.app, instanceId: input.instance });
}

/** {@link action} for a `migrate` command: the migrate setup, then `run`. */
export const migrateAction =
  <A extends SetupFlags>(path: string, run: (input: A) => void | Promise<void>) =>
  (input: A) =>
    Effect.gen(function* () {
      const mode = Option.getOrUndefined(yield* ModeFlag);
      return yield* action(path, async (given: A) => {
        setup(given, mode);
        await run(given);
      })(input);
    });
