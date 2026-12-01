import { Argument, Command } from "effect/cli";
import {
  action,
  actionWith,
  integerFlag,
  optionalArgument,
  stringFlag,
  switchFlag,
} from "../../lib/command.ts";

/** Which app and instance `impersonate` and `impersonate revoke` target; shared with `revoke`. */
const targeting = {
  secretKey: stringFlag("secret-key", "Backend API secret key to use"),
  app: stringFlag("app", "Application ID to target (works from any directory)"),
  instance: stringFlag("instance", "Instance to target (dev, prod, or a full instance ID)"),
};

const impersonateBase = Command.make(
  "impersonate",
  {
    user: optionalArgument(
      Argument.String("user").pipe(
        Argument.withDescription(
          "User ID (user_...), exact email, or search term to impersonate. Omit to pick interactively.",
        ),
      ),
    ),
    actor: stringFlag("actor", "Extra context appended to the actor stamp: cli:<email>+<context>"),
    expiresIn: integerFlag("expires-in", "Actor token lifetime in seconds (default 3600)", {
      min: 1,
    }),
    open: switchFlag(
      "open",
      "Open the sign-in URL in your browser immediately, skipping the prompt",
    ),
    print: switchFlag("print", "Print the sign-in URL only — no prompt, no browser"),
    yes: switchFlag("yes", "Skip the impersonation confirmation prompt"),
  },
  action("impersonate", async (options) => (await import("./impersonate.ts")).impersonate(options)),
).pipe(Command.withSharedFlags(targeting));

const revoke = Command.make(
  "revoke",
  {
    actorTokenId: Argument.String("actorTokenId").pipe(
      Argument.withDescription("Actor token ID to revoke"),
    ),
    user: stringFlag(
      "user",
      "Impersonated user's ID (user_...) — required to end the session once the token was accepted",
    ),
  },
  actionWith("impersonate revoke", impersonateBase, async (options) =>
    (await import("./revoke.ts")).revoke(options),
  ),
).pipe(
  Command.withDescription(
    "Revoke an actor token, or its impersonation session if already accepted",
  ),
  Command.withExamples([
    { command: "clerk imp revoke act_29w9...", description: "Revoke a pending actor token" },
    {
      command: "clerk imp revoke act_29w9... --user user_2x9k",
      description: "Also end the live impersonation session if the token was already accepted",
    },
  ]),
);

export const impersonateCommand = impersonateBase.pipe(
  Command.withAlias("imp"),
  Command.withDescription("Impersonate a Clerk user"),
  Command.withExamples([
    { command: "clerk imp", description: "Pick a user interactively and impersonate" },
    { command: "clerk imp user_2x9k", description: "Impersonate a specific user" },
    {
      command: "clerk imp alice@example.com --open",
      description: "Impersonate by exact email and open the session in your browser",
    },
    { command: "clerk imp revoke act_29w9...", description: "Revoke a pending actor token" },
  ]),
  Command.withSubcommands([revoke]),
);
