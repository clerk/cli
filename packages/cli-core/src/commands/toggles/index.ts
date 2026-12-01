import { Command, Flag } from "effect/cli";
import {
  action,
  idFlag,
  booleanFlag,
  repeatedFlag,
  stringFlag,
  switchFlag,
} from "../../lib/command.ts";

const target = () => ({
  app: idFlag("app", "Application ID to target"),
  instance: idFlag("instance", "Instance to target (dev, prod, or instance ID)"),
});

const billingFor = () =>
  repeatedFlag(
    "for",
    "Billing targets (orgs and/or users), comma-separated or repeated (e.g. orgs,users). Defaults to both when omitted.",
  );

const yes = () => switchFlag("yes", "Skip confirmation prompts");
const dryRun = () => switchFlag("dry-run", "Show the patch that would be sent without applying it");

const enableOrgs = Command.make(
  "orgs",
  {
    ...target(),
    forceSelection: switchFlag("force-selection", "Force organization selection on login"),
    autoCreate: switchFlag("auto-create", "Auto-create an organization for new users"),
    maxMembers: stringFlag("max-members", "Maximum members per organization"),
    domains: switchFlag("domains", "Enable verified domains"),
    yes: yes(),
    dryRun: dryRun(),
  },
  action("enable orgs", async (input) => (await import("../orgs/orgs.ts")).orgsEnable(input)),
).pipe(
  Command.withAlias("organizations"),
  Command.withDescription("Enable organizations on the linked instance"),
  Command.withExamples([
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
  ]),
);

const enableBilling = Command.make(
  "billing",
  {
    for: billingFor(),
    ...target(),
    yes: yes(),
    dryRun: dryRun(),
    skills: booleanFlag("skills").pipe(
      Flag.withDefault(true),
      Flag.withDescription("Skip the optional `clerk-billing` agent skill install"),
    ),
  },
  action("enable billing", async (input) =>
    (await import("../billing/billing.ts")).billingEnable(input),
  ),
).pipe(
  Command.withDescription("Enable billing for organizations and/or users"),
  Command.withExamples([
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
  ]),
);

export const enableCommand = Command.make("enable").pipe(
  Command.withDescription("Enable Clerk features on the linked instance"),
  Command.withExamples([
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
  ]),
  Command.withSubcommands([enableOrgs, enableBilling]),
);

const disableOrgs = Command.make(
  "orgs",
  { ...target(), yes: yes(), dryRun: dryRun() },
  action("disable orgs", async (input) => (await import("../orgs/orgs.ts")).orgsDisable(input)),
).pipe(
  Command.withAlias("organizations"),
  Command.withDescription("Disable organizations on the linked instance"),
  Command.withExamples([
    { command: "clerk disable orgs", description: "Disable organizations" },
    {
      command: "clerk disable orgs --dry-run",
      description: "Preview without applying",
    },
  ]),
);

const disableBilling = Command.make(
  "billing",
  { for: billingFor(), ...target(), yes: yes(), dryRun: dryRun() },
  action("disable billing", async (input) =>
    (await import("../billing/billing.ts")).billingDisable(input),
  ),
).pipe(
  Command.withDescription(
    "Disable billing for organizations and/or users (does not disable organizations themselves)",
  ),
  Command.withExamples([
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
  ]),
);

export const disableCommand = Command.make("disable").pipe(
  Command.withDescription("Disable Clerk features on the linked instance"),
  Command.withExamples([
    { command: "clerk disable orgs", description: "Disable organizations" },
    {
      command: "clerk disable billing --for orgs",
      description: "Disable billing for organizations only (leaves organizations enabled)",
    },
    {
      command: "clerk disable billing",
      description: "Disable billing for organizations and users",
    },
  ]),
  Command.withSubcommands([disableOrgs, disableBilling]),
);
