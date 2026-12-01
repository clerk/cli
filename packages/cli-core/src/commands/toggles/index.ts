import { command, option, repeatableOption } from "../../startup/command-spec.ts";

const TARGET_OPTIONS = {
  app: option("--app <id>", "Application ID to target"),
  instance: option("--instance <id>", "Instance to target (dev, prod, or instance ID)"),
};

const BILLING_FOR = repeatableOption(
  "--for <targets>",
  "Billing targets (orgs and/or users), comma-separated or repeated (e.g. orgs,users). Defaults to both when omitted.",
);

export const enableCommand = command("enable", {
  description: "Enable Clerk features on the linked instance",
  examples: [
    { command: "clerk enable orgs", description: "Enable organizations" },
    {
      command: "clerk enable orgs --force-selection --max-members 10",
      description: "Enable organizations with options",
    },
    {
      command: "clerk enable billing --for orgs",
      description: "Enable billing for organizations only",
    },
    {
      command: "clerk enable billing",
      description: "Enable billing for organizations and users",
    },
  ],
  subcommands: [
    command("orgs", {
      aliases: ["organizations"],
      description: "Enable organizations on the linked instance",
      options: {
        ...TARGET_OPTIONS,
        forceSelection: option("--force-selection", "Force organization selection on login"),
        autoCreate: option("--auto-create", "Auto-create an organization for new users"),
        maxMembers: option("--max-members <n>", "Maximum members per organization"),
        domains: option("--domains", "Enable verified domains"),
        yes: option("--yes", "Skip confirmation prompts"),
        dryRun: option("--dry-run", "Show the patch that would be sent without applying it"),
      },
      examples: [
        { command: "clerk enable orgs", description: "Enable organizations" },
        {
          command: "clerk enable orgs --force-selection",
          description: "Enable and force org selection",
        },
        {
          command: "clerk enable orgs --auto-create --max-members 10",
          description: "Enable with auto-creation and member limit",
        },
        {
          command: "clerk enable orgs --dry-run",
          description: "Preview the patch without applying it",
        },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { orgsEnable } = await import("../orgs/orgs.ts");
        await orgsEnable(options);
      },
    }),
    command("billing", {
      description: "Enable billing for organizations and/or users",
      options: {
        for: BILLING_FOR,
        ...TARGET_OPTIONS,
        yes: option("--yes", "Skip confirmation prompts"),
        dryRun: option("--dry-run", "Show the patch that would be sent without applying it"),
        skills: option("--no-skills", "Skip the optional `clerk-billing` agent skill install"),
      },
      examples: [
        {
          command: "clerk enable billing",
          description: "Enable billing for organizations and users",
        },
        {
          command: "clerk enable billing --for orgs",
          description: "Enable billing for organizations only",
        },
        {
          command: "clerk enable billing --for users",
          description: "Enable billing for users only",
        },
        {
          command: "clerk enable billing --for orgs,users",
          description: "Enable billing for both targets",
        },
        {
          command: "clerk enable billing --no-skills",
          description: "Enable without installing the agent skill",
        },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { billingEnable } = await import("../billing/billing.ts");
        await billingEnable(options);
      },
    }),
  ],
});

export const disableCommand = command("disable", {
  description: "Disable Clerk features on the linked instance",
  examples: [
    { command: "clerk disable orgs", description: "Disable organizations" },
    {
      command: "clerk disable billing --for orgs",
      description: "Disable billing for organizations only (leaves organizations enabled)",
    },
    {
      command: "clerk disable billing",
      description: "Disable billing for organizations and users",
    },
  ],
  subcommands: [
    command("orgs", {
      aliases: ["organizations"],
      description: "Disable organizations on the linked instance",
      options: {
        ...TARGET_OPTIONS,
        yes: option("--yes", "Skip confirmation prompts"),
        dryRun: option("--dry-run", "Show the patch that would be sent without applying it"),
      },
      examples: [
        { command: "clerk disable orgs", description: "Disable organizations" },
        {
          command: "clerk disable orgs --dry-run",
          description: "Preview without applying",
        },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { orgsDisable } = await import("../orgs/orgs.ts");
        await orgsDisable(options);
      },
    }),
    command("billing", {
      description:
        "Disable billing for organizations and/or users (does not disable organizations themselves)",
      options: {
        for: BILLING_FOR,
        ...TARGET_OPTIONS,
        yes: option("--yes", "Skip confirmation prompts"),
        dryRun: option("--dry-run", "Show the patch that would be sent without applying it"),
      },
      examples: [
        {
          command: "clerk disable billing",
          description: "Disable billing for organizations and users",
        },
        {
          command: "clerk disable billing --for orgs",
          description: "Disable billing for organizations only",
        },
        {
          command: "clerk disable billing --for users",
          description: "Disable billing for users only",
        },
      ],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { billingDisable } = await import("../billing/billing.ts");
        await billingDisable(options);
      },
    }),
  ],
});
