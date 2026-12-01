import { Argument, Command } from "effect/cli";
import { action, optionalArgument, switchFlag } from "../../lib/command.ts";

const dashboardConfig = {
  subpath: optionalArgument(
    Argument.String("subpath").pipe(
      Argument.withDescription("Optional dashboard subpath (e.g. users, api-keys, settings)"),
    ),
  ),
  print: switchFlag("print", "Print the URL without opening the browser"),
};

const openDashboard = action(
  "open dashboard",
  async ({ subpath, ...options }: { subpath: string | undefined; print: true | undefined }) =>
    (await import("./dashboard.ts")).openDashboard(subpath, options),
);

const DASHBOARD_EXAMPLES = [
  { command: "clerk open", description: "Open the linked app's dashboard" },
  { command: "clerk open users", description: "Open the users page" },
  { command: "clerk open api-keys", description: "Open the API keys page" },
  { command: "clerk open --print", description: "Print the dashboard URL" },
];

const dashboard = Command.make("dashboard", dashboardConfig, openDashboard).pipe(
  Command.withDescription("Open the linked app's dashboard in your browser"),
  Command.withExamples(DASHBOARD_EXAMPLES),
);

// `dashboard` is the default: `clerk open [subpath]` takes its argument and
// flags and runs it. A first word that names a subcommand (`dashboard`) runs
// that subcommand instead of opening it as a subpath.
export const openCommand = Command.make("open", dashboardConfig, openDashboard).pipe(
  Command.withDescription("Open Clerk resources in your browser"),
  Command.withExamples(DASHBOARD_EXAMPLES),
  Command.withSubcommands([dashboard]),
);
