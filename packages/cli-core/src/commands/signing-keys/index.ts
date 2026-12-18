import type { Program } from "../../cli-program.ts";
import { list, move, type Options } from "./rotation.ts";

export function registerSigningKeys(program: Program): void {
  const keys = program
    .command("signing-keys")
    .description("Inspect and rotate instance signing keys")
    .option("--app <id>", "Application ID to target")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .option("--secret-key <key>", "Backend API secret key to use")
    .option("--json", "Output as JSON")
    .setExamples([
      { command: "clerk signing-keys list", description: "Check rotation availability" },
      {
        command: "clerk signing-keys promote <id> --dry-run",
        description: "Preview a switch to RSA-3072",
      },
    ]);

  const subcommand = (name: string) =>
    keys
      .command(name)
      .addHelpText(
        "after",
        "\nShared options: --app <id>, --instance <dev|prod|id>, --secret-key <key>, --json",
      );

  subcommand("list")
    .description("Show signing keys, SDK requirements, and available actions")
    .setExamples([
      {
        command: "clerk signing-keys list --json",
        description: "Include public keys in PEM format",
      },
    ])
    .action(async (_opts, cmd) => list(cmd.optsWithGlobals() as Options));

  for (const [action, description] of [
    ["promote", "Switch signing to the available RSA-3072 key"],
    ["rollback", "Restore the retired RSA-2048 key before revocation"],
    ["revoke", "Permanently revoke the retired RSA-2048 key"],
  ] as const) {
    subcommand(action)
      .description(description)
      .argument("<id>", "Signing key ID (jwk_...) from clerk signing-keys list")
      .option("--dry-run", "Check the current keys and preview the change without applying it")
      .option("--yes", "Confirm the change (required in agent mode)")
      .setExamples([
        {
          command: `clerk signing-keys ${action} <id> --dry-run`,
          description: "Check the target key and review the impact",
        },
      ])
      .action(async (id, _opts, cmd) => move(action, id, cmd.optsWithGlobals() as Options));
  }
}
