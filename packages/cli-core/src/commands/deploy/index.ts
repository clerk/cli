import { Command } from "effect/cli";
import { action, stringFlag, switchFlag } from "../../lib/command.ts";
import { DEPLOY_COMMAND_DESCRIPTION, DEPLOY_COMMAND_SUMMARY } from "./copy.ts";

// `summary` is what the root `clerk --help` table shows; `description` is
// the prose on `clerk deploy --help`, which says what the bare command does.
// Bare `clerk deploy` runs the wizard, recorded as `deploy run`; `--domain`
// and `--yes` belong to it, so `deploy status` rejects them as unknown flags.
export const deployCommand = Command.make(
  "deploy",
  {
    domain: stringFlag(
      "domain",
      "Production domain you own (skips the prompt; in agent mode, creates the production instance)",
    ),
    yes: switchFlag("yes", "Skip the confirmations before the production instance is created"),
  },
  action("deploy run", async (input) => (await import("./run.ts")).deploy(input)),
).pipe(
  Command.withShortDescription(DEPLOY_COMMAND_SUMMARY),
  Command.withDescription(DEPLOY_COMMAND_DESCRIPTION),
  Command.withExamples([
    { command: "clerk deploy", description: "Interactive production setup" },
    {
      command: "clerk deploy --domain example.com",
      description: "Use this domain without prompting",
    },
    {
      command: "clerk deploy status --wait",
      description: "Verify DNS, SSL, email DNS, and OAuth",
    },
  ]),
  Command.withSubcommands([
    Command.make(
      "status",
      { wait: switchFlag("wait", "Wait for DNS, SSL, and email DNS verification with retries") },
      action("deploy status", async (input) =>
        (await import("./status-command.ts")).deployStatus(input),
      ),
    ).pipe(Command.withDescription("Show production deploy status (read-only)")),
  ]),
);
