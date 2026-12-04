import { Command, Flag } from "effect/cli";
import {
  action,
  optional,
  repeatedFlag,
  restArguments,
  stringFlag,
  switchFlag,
} from "../../lib/command.ts";
import { findCheck } from "./catalog.ts";
import type { AuditOptions } from "./types.ts";

const decisionValues = (id: string): string[] =>
  findCheck(id)!.decision!.options.map((o) => o.value);
const PASSWORDLESS_STRATEGIES = decisionValues("passwordless-auth");

const app = () => stringFlag("app", "Application ID to target (works from any directory)");
const instance = () =>
  stringFlag("instance", "Instance to target (dev, prod, or a full instance ID)");

/** `audit`'s flags and handler, which bare `clerk security` runs too. */
const auditConfig = {
  app: app(),
  instance: instance(),
  json: switchFlag("json", "Output the report as JSON"),
};
const runAudit = action("security audit", async (input: AuditOptions) =>
  (await import("./audit.ts")).securityAudit(input),
);

const audit = Command.make("audit", auditConfig, runAudit).pipe(
  Command.withDescription("Evaluate the instance and report unmet recommendations"),
  Command.withExamples([
    { command: "clerk security audit", description: "Audit the linked development instance" },
    { command: "clerk security audit --instance prod", description: "Audit production" },
    { command: "clerk security audit --json", description: "Emit the report as JSON" },
  ]),
);

const fix = Command.make(
  "fix",
  {
    ids: restArguments(
      "ids",
      "Recommendation ids to fix (shown in the audit); omit to pick interactively",
    ),
    all: switchFlag(
      "all",
      "Fix every unmet critical and recommended check that has an inline patch, plus what those fixes unlock",
    ),
    goodToHave: switchFlag("good-to-have", "With --all, also apply the good-to-have tier"),
    factors: repeatedFlag(
      "factors",
      `Second factors for \`mfa\`: ${decisionValues("mfa").join(", ")} (comma-separated; asked interactively when omitted)`,
    ),
    strategy: optional(
      Flag.Literals("strategy", PASSWORDLESS_STRATEGIES).pipe(
        Flag.withDescription(
          "Sign-in method for `passwordless-auth` (asked interactively when omitted)",
        ),
      ),
    ),
    app: app(),
    instance: instance(),
    dryRun: switchFlag("dry-run", "Validate server-side and preview the diff without applying it"),
    yes: switchFlag("yes", "Skip the confirmation prompt (required in agent mode)"),
    json: switchFlag("json", "Output the result summary as JSON"),
  },
  action("security fix", async ({ ids, ...options }) =>
    (await import("./fix.ts")).securityFix(ids, options),
  ),
).pipe(
  Command.withDescription("Apply the config patch for one or more recommendations"),
  Command.withExamples([
    { command: "clerk security fix", description: "Pick the recommendations to apply" },
    {
      command: "clerk security fix user-lockout device-trust",
      description: "Fix two recommendations by id",
    },
    {
      command: "clerk security fix mfa --factors authenticator,backup-code",
      description: "Enable two-factor authentication with the given factors",
    },
    { command: "clerk security fix --all --dry-run", description: "Preview every fixable change" },
    {
      command: "clerk security fix --all --instance prod --yes",
      description: "Fix production without prompting",
    },
    {
      command: "clerk security fix --all --good-to-have",
      description: "Include the good-to-have tier",
    },
  ]),
);

const checks = Command.make(
  "checks",
  { json: switchFlag("json", "Output the catalog as JSON") },
  action("security checks", async (input) =>
    (await import("./list-checks.ts")).securityChecks(input),
  ),
).pipe(
  Command.withDescription("List the recommendations the audit checks, without contacting Clerk"),
  Command.withExamples([
    { command: "clerk security checks", description: "List recommendation ids by severity" },
    { command: "clerk security checks --json", description: "Emit the catalog as JSON" },
  ]),
);

// Bare `clerk security` runs the audit: the group carries audit's flags and
// handler (recorded as `security audit`).
export const securityCommand = Command.make("security", auditConfig, runAudit).pipe(
  Command.withDescription("Audit an instance against Clerk's security recommendations"),
  Command.withExamples([
    { command: "clerk security", description: "Audit the linked development instance" },
    {
      command: "clerk security audit --instance prod --json",
      description: "Machine-readable audit of production",
    },
    { command: "clerk security fix --all", description: "Apply every fixable recommendation" },
    { command: "clerk security checks", description: "List the recommendations the audit checks" },
  ]),
  Command.withSubcommands([audit, fix, checks]),
);
