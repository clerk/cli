import { Effect } from "effect";
import { UsageError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import { usersCreateProgram } from "./create.ts";
import { usersListProgram } from "./list.ts";
import { usersOpenProgram } from "./open.ts";

export type UsersActionTargeting = {
  app?: string;
  instance?: string;
  secretKey?: string;
};

/**
 * The entries of the interactive `clerk users` menu, in display order.
 */
const USERS_ACTIONS = [
  {
    key: "create",
    label: "Create user",
    description: "Create a new user",
    run: (targeting: UsersActionTargeting) => usersCreateProgram(targeting),
  },
  {
    key: "list",
    label: "List users",
    description: "List users with filters and pagination",
    run: (targeting: UsersActionTargeting) => usersListProgram(targeting),
  },
  {
    key: "open",
    label: "Open user in dashboard",
    description: "Open a user's profile page in the Clerk dashboard",
    run: (targeting: UsersActionTargeting) => usersOpenProgram(targeting),
  },
];

/**
 * `clerk users` with no subcommand as an Effect program: a menu of the users
 * actions in human mode, and the list of them in agent mode.
 */
export const usersMenuProgram = Effect.fn("users.menu")(function* (
  targeting: UsersActionTargeting = {},
) {
  if ((yield* Mode).isAgent) {
    const log = yield* Log;
    yield* log.info("clerk users requires a subcommand. Available actions:");
    for (const action of USERS_ACTIONS) {
      yield* log.info(`  ${action.key.padEnd(16)} ${action.description}`);
    }
    return yield* new UsageError({ message: "Pass a subcommand. Example: clerk users list" });
  }

  yield* (yield* Output).withGutter(
    "Managing users",
    Effect.gen(function* () {
      const chosenKey = yield* (yield* Prompts).select({
        message: "What would you like to do?",
        choices: USERS_ACTIONS.map((action) => ({
          value: action.key,
          name: action.label,
          description: action.description,
        })),
      });
      const chosen = USERS_ACTIONS.find((action) => action.key === chosenKey);
      if (!chosen) return yield* new UsageError({ message: `Unknown action: ${chosenKey}` });
      yield* chosen.run(targeting);
    }),
    { leaveOpen: true },
  );
});

/**
 * Commander action for `clerk users`.
 */
export async function usersMenu(targeting: UsersActionTargeting = {}): Promise<void> {
  await runCliEffect(usersMenuProgram(targeting), MainLayer);
}
