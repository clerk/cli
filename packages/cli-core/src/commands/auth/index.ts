import { Command, Flag } from "effect/cli";
import { action, booleanFlag } from "../../lib/command.ts";
import { printBanner } from "../../startup/banner.ts";

const LOGIN_DESCRIPTION = "Log in to your Clerk account";
const LOGOUT_DESCRIPTION = "Log out of your Clerk account";

const loginConfig = {
  yes: booleanFlag("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDefault(false),
    Flag.withDescription("Proceed with OAuth without prompting when already logged in"),
  ),
};

const loginAction = (path: string) =>
  action(path, async (options: { yes: boolean }) => {
    printBanner();
    const { login } = await import("./login.ts");
    // Only these commands check the folder's keys after a claim; `clerk init`,
    // `clerk migrate` and `clerk doctor` sign in without the check.
    await login({ ...options, checkClaimKeys: true });
  });

const logoutAction = (path: string) =>
  action(path, async () => (await import("./logout.ts")).logout());

const login = Command.make("login", loginConfig, loginAction("auth login")).pipe(
  Command.withAlias("signin"),
  Command.withDescription(LOGIN_DESCRIPTION),
  Command.withExamples([
    { command: "clerk auth login", description: "Log in via browser (OAuth)" },
    {
      command: "clerk auth login -y",
      description: "Re-authenticate via OAuth without confirmation when already signed in",
    },
  ]),
);

const logout = Command.make("logout", {}, logoutAction("auth logout")).pipe(
  Command.withAlias("signout"),
  Command.withDescription(LOGOUT_DESCRIPTION),
  Command.withExamples([
    { command: "clerk auth logout", description: "Remove stored credentials" },
  ]),
);

export const authCommand = Command.make("auth").pipe(
  Command.withDescription("Manage authentication"),
  Command.withExamples([
    { command: "clerk auth login", description: "Log in via browser (OAuth)" },
    { command: "clerk auth logout", description: "Remove stored credentials" },
  ]),
  Command.withSubcommands([login, logout]),
);

export const loginCommand = Command.make("login", loginConfig, loginAction("login")).pipe(
  Command.withDescription(LOGIN_DESCRIPTION),
  Command.unlisted,
);

export const logoutCommand = Command.make("logout", {}, logoutAction("logout")).pipe(
  Command.withDescription(LOGOUT_DESCRIPTION),
  Command.unlisted,
);
