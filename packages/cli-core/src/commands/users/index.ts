import { createOption, createArgument } from "@commander-js/extra-typings";
import type { Program } from "../../cli-program.ts";
import {
  argument,
  command,
  option,
  parsedOption,
  repeatableOption,
} from "../../startup/command-spec.ts";
import { parseIntegerOption, collectOptionValues } from "../../startup/option-parsers.ts";
import type { CreateUserOptions } from "./create.ts";
import type { UsersListOptions } from "./list.ts";
import type { UsersActionTargeting } from "./menu.ts";
import type { UsersOpenOptions } from "./open.ts";

// Every handler runs on Effect, so each is loaded on demand and other
// commands don't pay Effect's startup cost.
const users = {
  create: async (options: CreateUserOptions) => (await import("./create.ts")).create(options),
  list: async (options: UsersListOptions) => (await import("./list.ts")).list(options),
  menu: async (targeting: UsersActionTargeting) => (await import("./menu.ts")).usersMenu(targeting),
  open: async (options: UsersOpenOptions) => (await import("./open.ts")).open(options),
};

const USER_LIST_ORDER_BY_FIELDS = [
  "created_at",
  "email_address",
  "first_name",
  "last_name",
  "phone_number",
  "username",
  "last_sign_in_at",
] as const;

const USER_LIST_ORDER_BY_CHOICES = USER_LIST_ORDER_BY_FIELDS.flatMap((field) => [
  field,
  `+${field}`,
  `-${field}`,
]);

const targetingOptions = () => ({
  secretKey: option("--secret-key <key>", "Backend API secret key to use"),
  app: option("--app <id>", "Application ID to target (works from any directory)"),
  instance: option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)"),
});

const USERS_CREATE_EXAMPLES = [
  {
    command: "clerk users create --email alice@example.com --first-name Alice --yes",
    description: "Create a user from curated flags",
  },
  {
    command: 'clerk users create -d \'{"email_address":["alice@example.com"]}\' --yes',
    description: "Create a user from an inline BAPI request body",
  },
];

export const usersCommand = command("users", {
  description: "Manage Clerk users",
  options: targetingOptions(),
  examples: [{ command: "clerk users list", description: "List users" }, ...USERS_CREATE_EXAMPLES],
  helpText: `
To bring users in from another provider (Auth0, Firebase, Supabase, and more),
use \`clerk migrate\`.`,
  action: async (_args, _options, context) =>
    users.menu(context.options as Parameters<typeof users.menu>[0]),
  subcommands: [
    command("list", {
      description: "List users",
      options: {
        json: option("--json", "Output as JSON"),
        limit: parsedOption(
          "--limit <number>",
          "Maximum users to return (1-250, default 100)",
          (value) => parseIntegerOption(value, "--limit", { min: 1, max: 250 }),
        ),
        offset: parsedOption(
          "--offset <number>",
          "Users to skip before returning results (0+)",
          (value) => parseIntegerOption(value, "--offset", { min: 0 }),
        ),
        query: option("--query <query>", "Search across common user fields"),
        emailAddress: repeatableOption(
          "--email-address <email>",
          "Filter by email address (repeat or comma-separate)",
          { default: [] },
        ),
        phoneNumber: repeatableOption(
          "--phone-number <phone>",
          "Filter by phone number (repeat or comma-separate)",
          { default: [] },
        ),
        username: repeatableOption(
          "--username <username>",
          "Filter by username (repeat or comma-separate)",
          { default: [] },
        ),
        userId: repeatableOption(
          "--user-id <user-id>",
          "Filter by user ID (repeat or comma-separate)",
          { default: [] },
        ),
        externalId: repeatableOption(
          "--external-id <external-id>",
          "Filter by external ID (repeat or comma-separate)",
          { default: [] },
        ),
        orderBy: option(
          "--order-by <field>",
          "Order by a supported field, optionally prefixed with + or -",
          { choices: USER_LIST_ORDER_BY_CHOICES },
        ),
        ...targetingOptions(),
      },
      examples: [
        { command: "clerk users list", description: "List users with the default ordering" },
        {
          command: "clerk users list --query alice --limit 20",
          description: "Search across common user fields with pagination",
        },
        {
          command:
            "clerk users list --email-address alice@example.com --external-id crm_123 --order-by -last_sign_in_at",
          description: "Filter by common identifiers and sort by recent sign-in",
        },
      ],
      action: async (_args, _options, context) =>
        users.list(context.options as Parameters<typeof users.list>[0]),
    }),
    command("create", {
      description: "Create a user",
      options: {
        json: option("--json", "Output as JSON"),
        email: option("--email <email>", "Email address"),
        phone: option("--phone <phone>", "Phone number"),
        username: option("--username <username>", "Username"),
        password: option("--password <password>", "Password"),
        firstName: option("--first-name <first-name>", "First name"),
        lastName: option("--last-name <last-name>", "Last name"),
        externalId: option("--external-id <external-id>", "External ID"),
        data: option("-d, --data <json>", "Inline BAPI request body"),
        file: option("--file <path>", "Read BAPI request body from a file"),
        dryRun: option("--dry-run", "Show the request without executing it"),
        yes: option("--yes", "Skip confirmation prompt"),
      },
      examples: [
        ...USERS_CREATE_EXAMPLES,
        {
          command: "clerk users create --file user.json --dry-run",
          description: "Preview a request from a file without executing",
        },
      ],
      action: async (_args, _options, context) =>
        users.create(context.options as Parameters<typeof users.create>[0]),
    }),
    command("open", {
      description: "Open a user's dashboard page in your browser",
      arguments: { userId: argument("[user-id]", "User ID to open. Omit to pick interactively.") },
      options: {
        print: option("--print", "Print the URL without opening the browser"),
        ...targetingOptions(),
      },
      examples: [
        {
          command: "clerk users open",
          description: "Pick app (if not linked) and user, then open",
        },
        {
          command: "clerk users open user_2x9k",
          description: "Open a specific user (pick app if not linked)",
        },
        {
          command: "clerk users open user_2x9k --app app_123",
          description: "Open a specific user against an explicit app",
        },
        {
          command: "clerk users open user_2x9k --print",
          description: "Print the dashboard URL instead of opening",
        },
      ],
      action: async ({ userId }, _options, context) =>
        users.open({ ...(context.options as Parameters<typeof users.open>[0]), userId }),
    }),
  ],
});

export function registerUsers(program: Program): void {
  const usersCommand = program
    .command("users")
    .description("Manage Clerk users")
    .option("--secret-key <key>", "Backend API secret key to use")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .setExamples([
      { command: "clerk users list", description: "List users" },
      {
        command: "clerk users create --email alice@example.com --first-name Alice --yes",
        description: "Create a user from curated flags",
      },
      {
        command: 'clerk users create -d \'{"email_address":["alice@example.com"]}\' --yes',
        description: "Create a user from an inline BAPI request body",
      },
    ])
    .addHelpText(
      "after",
      `
To bring users in from another provider (Auth0, Firebase, Supabase, and more),
use \`clerk migrate\`.`,
    )
    .action(async (_opts, cmd) =>
      users.menu(cmd.optsWithGlobals() as Parameters<typeof users.menu>[0]),
    );

  usersCommand
    .command("list")
    .description("List users")
    .option("--json", "Output as JSON")
    .option("--limit <number>", "Maximum users to return (1-250, default 100)", (value) =>
      parseIntegerOption(value, "--limit", { min: 1, max: 250 }),
    )
    .option("--offset <number>", "Users to skip before returning results (0+)", (value) =>
      parseIntegerOption(value, "--offset", { min: 0 }),
    )
    .option("--query <query>", "Search across common user fields")
    .option(
      "--email-address <email>",
      "Filter by email address (repeat or comma-separate)",
      collectOptionValues,
      [],
    )
    .option(
      "--phone-number <phone>",
      "Filter by phone number (repeat or comma-separate)",
      collectOptionValues,
      [],
    )
    .option(
      "--username <username>",
      "Filter by username (repeat or comma-separate)",
      collectOptionValues,
      [],
    )
    .option(
      "--user-id <user-id>",
      "Filter by user ID (repeat or comma-separate)",
      collectOptionValues,
      [],
    )
    .option(
      "--external-id <external-id>",
      "Filter by external ID (repeat or comma-separate)",
      collectOptionValues,
      [],
    )
    .addOption(
      createOption(
        "--order-by <field>",
        "Order by a supported field, optionally prefixed with + or -",
      ).choices(USER_LIST_ORDER_BY_CHOICES),
    )
    .option("--secret-key <key>", "Backend API secret key to use")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .setExamples([
      { command: "clerk users list", description: "List users with the default ordering" },
      {
        command: "clerk users list --query alice --limit 20",
        description: "Search across common user fields with pagination",
      },
      {
        command:
          "clerk users list --email-address alice@example.com --external-id crm_123 --order-by -last_sign_in_at",
        description: "Filter by common identifiers and sort by recent sign-in",
      },
    ])
    .action(async (_opts, cmd) =>
      users.list(cmd.optsWithGlobals() as Parameters<typeof users.list>[0]),
    );

  usersCommand
    .command("create")
    .description("Create a user")
    .option("--json", "Output as JSON")
    .option("--email <email>", "Email address")
    .option("--phone <phone>", "Phone number")
    .option("--username <username>", "Username")
    .option("--password <password>", "Password")
    .option("--first-name <first-name>", "First name")
    .option("--last-name <last-name>", "Last name")
    .option("--external-id <external-id>", "External ID")
    .option("-d, --data <json>", "Inline BAPI request body")
    .option("--file <path>", "Read BAPI request body from a file")
    .option("--dry-run", "Show the request without executing it")
    .option("--yes", "Skip confirmation prompt")
    .setExamples([
      {
        command: "clerk users create --email alice@example.com --first-name Alice --yes",
        description: "Create a user from curated flags",
      },
      {
        command: 'clerk users create -d \'{"email_address":["alice@example.com"]}\' --yes',
        description: "Create a user from an inline BAPI request body",
      },
      {
        command: "clerk users create --file user.json --dry-run",
        description: "Preview a request from a file without executing",
      },
    ])
    .action(async (_opts, cmd) =>
      users.create(cmd.optsWithGlobals() as Parameters<typeof users.create>[0]),
    );

  usersCommand
    .command("open")
    .description("Open a user's dashboard page in your browser")
    .addArgument(createArgument("[user-id]", "User ID to open. Omit to pick interactively."))
    .option("--print", "Print the URL without opening the browser")
    .option("--secret-key <key>", "Backend API secret key to use")
    .option("--app <id>", "Application ID to target (works from any directory)")
    .option("--instance <id>", "Instance to target (dev, prod, or a full instance ID)")
    .setExamples([
      { command: "clerk users open", description: "Pick app (if not linked) and user, then open" },
      {
        command: "clerk users open user_2x9k",
        description: "Open a specific user (pick app if not linked)",
      },
      {
        command: "clerk users open user_2x9k --app app_123",
        description: "Open a specific user against an explicit app",
      },
      {
        command: "clerk users open user_2x9k --print",
        description: "Print the dashboard URL instead of opening",
      },
    ])
    .action(async (userId, _opts, cmd) =>
      users.open({
        ...(cmd.optsWithGlobals() as Parameters<typeof users.open>[0]),
        userId,
      }),
    );
}
