import type { Program } from "../../cli-program.ts";
import { printBanner } from "../../startup/banner.ts";
import { command, option } from "../../startup/command-spec.ts";
import type { LoginOptions } from "./login.ts";

async function loginAction(opts: LoginOptions): Promise<void> {
  printBanner();
  // Loaded on demand so other commands don't pay Effect's startup cost.
  const { login } = await import("./login.ts");
  // Only these commands check the folder's keys after a claim; `clerk init`,
  // `clerk migrate` and `clerk doctor` sign in without the check.
  await login({ ...opts, checkClaimKeys: true });
}

async function logoutAction(): Promise<void> {
  // Loaded on demand so other commands don't pay Effect's startup cost.
  const { logout } = await import("./logout.ts");
  await logout();
}

const LOGIN_DESCRIPTION = "Log in to your Clerk account";
const LOGOUT_DESCRIPTION = "Log out of your Clerk account";
const yesOption = () =>
  option("-y, --yes", "Proceed with OAuth without prompting when already logged in");

export const authCommand = command("auth", {
  description: "Manage authentication",
  examples: [
    { command: "clerk auth login", description: "Log in via browser (OAuth)" },
    { command: "clerk auth logout", description: "Remove stored credentials" },
  ],
  subcommands: [
    command("login", {
      description: LOGIN_DESCRIPTION,
      aliases: ["signup", "signin", "sign-in"],
      options: { yes: yesOption() },
      examples: [
        { command: "clerk auth login", description: "Log in via browser (OAuth)" },
        {
          command: "clerk auth login -y",
          description: "Re-authenticate via OAuth without confirmation when already signed in",
        },
      ],
      action: async (_args, options) => loginAction(options),
    }),
    command("logout", {
      description: LOGOUT_DESCRIPTION,
      aliases: ["signout", "sign-out"],
      examples: [{ command: "clerk auth logout", description: "Remove stored credentials" }],
      action: logoutAction,
    }),
  ],
});

export const loginCommand = command("login", {
  description: LOGIN_DESCRIPTION,
  hidden: true,
  options: { yes: yesOption() },
  action: async (_args, options) => loginAction(options),
});

export const logoutCommand = command("logout", {
  description: LOGOUT_DESCRIPTION,
  hidden: true,
  action: logoutAction,
});

export function registerAuth(program: Program): void {
  const auth = program
    .command("auth")
    .description("Manage authentication")
    .setExamples([
      { command: "clerk auth login", description: "Log in via browser (OAuth)" },
      { command: "clerk auth logout", description: "Remove stored credentials" },
    ]);

  auth
    .command("login")
    .aliases(["signup", "signin", "sign-in"])
    .description("Log in to your Clerk account")
    .option("-y, --yes", "Proceed with OAuth without prompting when already logged in")
    .setExamples([
      { command: "clerk auth login", description: "Log in via browser (OAuth)" },
      {
        command: "clerk auth login -y",
        description: "Re-authenticate via OAuth without confirmation when already signed in",
      },
    ])
    .action(loginAction);

  auth
    .command("logout")
    .aliases(["signout", "sign-out"])
    .description("Log out of your Clerk account")
    .setExamples([{ command: "clerk auth logout", description: "Remove stored credentials" }])
    .action(logoutAction);

  program
    .command("login", { hidden: true })
    .description("Log in to your Clerk account")
    .option("-y, --yes", "Proceed with OAuth without prompting when already logged in")
    .action(loginAction);

  program
    .command("logout", { hidden: true })
    .description("Log out of your Clerk account")
    .action(logoutAction);
}
