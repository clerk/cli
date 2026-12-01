import { createOption } from "@commander-js/extra-typings";
import type { Program } from "../../cli-program.ts";
import { collectOptionValues } from "../../startup/option-parsers.ts";
import { argument, command, option, repeatableOption } from "../../startup/command-spec.ts";
import type { AuditOptions, FixOptions } from "./types.ts";
import { findCheck } from "./catalog.ts";

const decisionValues = (id: string): string[] =>
  findCheck(id)!.decision!.options.map((o) => o.value);
const PASSWORDLESS_STRATEGIES = decisionValues("passwordless-auth");

export const securityCommand = command("security", {
  description: "Audit an instance against Clerk's security recommendations",
  examples: [
    { command: "clerk security", description: "Audit the linked development instance" },
    {
      command: "clerk security audit --instance prod --json",
      description: "Machine-readable audit of production",
    },
    { command: "clerk security fix --all", description: "Apply every fixable recommendation" },
    {
      command: "clerk security checks",
      description: "List the recommendations the audit checks",
    },
  ],
  defaultSubcommand: "audit",
  subcommands: [
    command("audit", {
      description: "Evaluate the instance and report unmet recommendations",
      options: {
        app: option("--app <id>", "Application ID to target (works from any directory)"),
        instance: option(
          "--instance <id>",
          "Instance to target (dev, prod, or a full instance ID)",
        ),
        json: option("--json", "Output the report as JSON"),
      },
      examples: [
        { command: "clerk security audit", description: "Audit the linked development instance" },
        { command: "clerk security audit --instance prod", description: "Audit production" },
        { command: "clerk security audit --json", description: "Emit the report as JSON" },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { securityAudit } = await import("./audit.ts");
        await securityAudit(options as AuditOptions);
      },
    }),
    command("fix", {
      description: "Apply the config patch for one or more recommendations",
      arguments: {
        ids: argument(
          "[ids...]",
          "Recommendation ids to fix (shown in the audit); omit to pick interactively",
        ),
      },
      options: {
        all: option(
          "--all",
          "Fix every unmet critical and recommended check that has an inline patch, plus what those fixes unlock",
        ),
        goodToHave: option("--good-to-have", "With --all, also apply the good-to-have tier"),
        factors: repeatableOption(
          "--factors <list>",
          `Second factors for \`mfa\`: ${decisionValues("mfa").join(", ")} (comma-separated; asked interactively when omitted)`,
        ),
        strategy: option(
          "--strategy <name>",
          "Sign-in method for `passwordless-auth` (asked interactively when omitted)",
          { choices: PASSWORDLESS_STRATEGIES },
        ),
        app: option("--app <id>", "Application ID to target (works from any directory)"),
        instance: option(
          "--instance <id>",
          "Instance to target (dev, prod, or a full instance ID)",
        ),
        dryRun: option(
          "--dry-run",
          "Validate server-side and preview the diff without applying it",
        ),
        yes: option("--yes", "Skip the confirmation prompt (required in agent mode)"),
        json: option("--json", "Output the result summary as JSON"),
      },
      examples: [
        { command: "clerk security fix", description: "Pick the recommendations to apply" },
        {
          command: "clerk security fix user-lockout device-trust",
          description: "Fix two recommendations by id",
        },
        {
          command: "clerk security fix mfa --factors authenticator,backup-code",
          description: "Enable two-factor authentication with the given factors",
        },
        {
          command: "clerk security fix --all --dry-run",
          description: "Preview every fixable change",
        },
        {
          command: "clerk security fix --all --instance prod --yes",
          description: "Fix production without prompting",
        },
        {
          command: "clerk security fix --all --good-to-have",
          description: "Include the good-to-have tier",
        },
      ],
      action: async ({ ids }, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { securityFix } = await import("./fix.ts");
        await securityFix(ids, options as FixOptions);
      },
    }),
    command("checks", {
      description: "List the recommendations the audit checks, without contacting Clerk",
      options: { json: option("--json", "Output the catalog as JSON") },
      examples: [
        { command: "clerk security checks", description: "List recommendation ids by severity" },
        { command: "clerk security checks --json", description: "Emit the catalog as JSON" },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { securityChecks } = await import("./list-checks.ts");
        await securityChecks(options);
      },
    }),
  ],
});

export function registerSecurity(program: Program): void {
  const security = program
    .command("security")
    .description("Audit an instance against Clerk's security recommendations")
    .setExamples([
      { command: "clerk security", description: "Audit the linked development instance" },
      {
        command: "clerk security audit --instance prod --json",
        description: "Machine-readable audit of production",
      },
      { command: "clerk security fix --all", description: "Apply every fixable recommendation" },
      {
        command: "clerk security checks",
        description: "List the recommendations the audit checks",
      },
    ]);

  security
    .command("audit", { isDefault: true })
    .description("Evaluate the instance and report unmet recommendations")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .option("--json", "Output the report as JSON")
    .setExamples([
      { command: "clerk security audit", description: "Audit the linked development instance" },
      { command: "clerk security audit --instance prod", description: "Audit production" },
      { command: "clerk security audit --json", description: "Emit the report as JSON" },
    ])
    .action(async (options: AuditOptions) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { securityAudit } = await import("./audit.ts");
      await securityAudit(options);
    });

  security
    .command("fix")
    .description("Apply the config patch for one or more recommendations")
    .argument(
      "[ids...]",
      "Recommendation ids to fix (shown in the audit); omit to pick interactively",
    )
    .option(
      "--all",
      "Fix every unmet critical and recommended check that has an inline patch, plus what those fixes unlock",
    )
    .option("--good-to-have", "With --all, also apply the good-to-have tier")
    .option(
      "--factors <list>",
      `Second factors for \`mfa\`: ${decisionValues("mfa").join(", ")} (comma-separated; asked interactively when omitted)`,
      collectOptionValues,
    )
    .addOption(
      createOption(
        "--strategy <name>",
        "Sign-in method for `passwordless-auth` (asked interactively when omitted)",
      ).choices(PASSWORDLESS_STRATEGIES),
    )
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .option("--dry-run", "Validate server-side and preview the diff without applying it")
    .option("--yes", "Skip the confirmation prompt (required in agent mode)")
    .option("--json", "Output the result summary as JSON")
    .setExamples([
      { command: "clerk security fix", description: "Pick the recommendations to apply" },
      {
        command: "clerk security fix user-lockout device-trust",
        description: "Fix two recommendations by id",
      },
      {
        command: "clerk security fix mfa --factors authenticator,backup-code",
        description: "Enable two-factor authentication with the given factors",
      },
      {
        command: "clerk security fix --all --dry-run",
        description: "Preview every fixable change",
      },
      {
        command: "clerk security fix --all --instance prod --yes",
        description: "Fix production without prompting",
      },
      {
        command: "clerk security fix --all --good-to-have",
        description: "Include the good-to-have tier",
      },
    ])
    .action(async (ids, options) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { securityFix } = await import("./fix.ts");
      await securityFix(ids, options as FixOptions);
    });

  security
    .command("checks")
    .description("List the recommendations the audit checks, without contacting Clerk")
    .option("--json", "Output the catalog as JSON")
    .setExamples([
      { command: "clerk security checks", description: "List recommendation ids by severity" },
      { command: "clerk security checks --json", description: "Emit the catalog as JSON" },
    ])
    .action(async (options) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { securityChecks } = await import("./list-checks.ts");
      await securityChecks(options);
    });
}
