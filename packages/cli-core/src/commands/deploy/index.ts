import type { Program } from "../../cli-program.ts";
import { command, option } from "../../startup/command-spec.ts";
import { throwUsageError } from "../../startup/errors.ts";
import { DEPLOY_COMMAND_DESCRIPTION, DEPLOY_COMMAND_SUMMARY } from "./copy.ts";
import type { DeployOptions } from "./run.ts";

// `summary` is what the root `clerk --help` table shows; `description` is
// the prose on `clerk deploy --help`, where the hidden default subcommand
// would otherwise leave no trace of what the bare command does.
export const deployCommand = command("deploy", {
  summary: DEPLOY_COMMAND_SUMMARY,
  description: DEPLOY_COMMAND_DESCRIPTION,
  options: {
    domain: option(
      "--domain <domain>",
      "Production domain you own (skips the prompt; in agent mode, creates the production instance)",
    ),
    yes: option("--yes", "Skip the confirmations before the production instance is created"),
  },
  examples: [
    { command: "clerk deploy", description: "Interactive production setup" },
    {
      command: "clerk deploy --domain example.com",
      description: "Use this domain without prompting",
    },
    {
      command: "clerk deploy status --wait",
      description: "Verify DNS, SSL, email DNS, and OAuth",
    },
  ],
  defaultSubcommand: "run",
  subcommands: [
    command("run", {
      description: "",
      hidden: true,
      action: async (_args, _options, context) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { deploy } = await import("./run.ts");
        await deploy(context.options as DeployOptions);
      },
    }),
    command("status", {
      description: "Show production deploy status (read-only)",
      options: {
        wait: option("--wait", "Wait for DNS, SSL, and email DNS verification with retries"),
      },
      action: async (_args, options, context) => {
        // The group's flags parse wherever they appear, so `deploy status --domain x`
        // would otherwise report as if it had been used.
        const { domain, yes } = context.options as DeployOptions;
        if (domain !== undefined || yes) {
          throwUsageError("--domain and --yes apply to `clerk deploy`, not `clerk deploy status`.");
        }
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { deployStatus } = await import("./status-command.ts");
        await deployStatus(options);
      },
    }),
  ],
});

export function registerDeploy(program: Program): void {
  // `summary` is what the root `clerk --help` table shows; `description` is
  // the prose on `clerk deploy --help`, where the hidden default subcommand
  // would otherwise leave no trace of what the bare command does.
  const deployCmd = program
    .command("deploy")
    .summary(DEPLOY_COMMAND_SUMMARY)
    .description(DEPLOY_COMMAND_DESCRIPTION)
    .option(
      "--domain <domain>",
      "Production domain you own (skips the prompt; in agent mode, creates the production instance)",
    )
    .option("--yes", "Skip the confirmations before the production instance is created")
    .setExamples([
      { command: "clerk deploy", description: "Interactive production setup" },
      {
        command: "clerk deploy --domain example.com",
        description: "Use this domain without prompting",
      },
      {
        command: "clerk deploy status --wait",
        description: "Verify DNS, SSL, email DNS, and OAuth",
      },
    ]);
  deployCmd.command("run", { isDefault: true, hidden: true }).action(async (_options, cmd) => {
    // Loaded on demand so other commands don't pay Effect's startup cost.
    const { deploy } = await import("./run.ts");
    await deploy(cmd.optsWithGlobals() as DeployOptions);
  });
  deployCmd
    .command("status")
    .description("Show production deploy status (read-only)")
    .option("--wait", "Wait for DNS, SSL, and email DNS verification with retries")
    .action(async (options: { wait?: boolean }, cmd) => {
      // Commander hands the parent's flags to `deploy` wherever they appear, so
      // `deploy status --domain x` would otherwise report as if it had been used.
      const { domain, yes } = cmd.optsWithGlobals() as DeployOptions;
      if (domain !== undefined || yes) {
        throwUsageError("--domain and --yes apply to `clerk deploy`, not `clerk deploy status`.");
      }
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { deployStatus } = await import("./status-command.ts");
      await deployStatus(options);
    });
}
