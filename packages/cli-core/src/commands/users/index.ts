import { Argument, Command, Flag } from "effect/cli";
import {
  action,
  actionWith,
  HelpText,
  integerFlag,
  optional,
  optionalArgument,
  repeatedFlag,
  stringFlag,
  switchFlag,
  idFlag,
} from "../../lib/command.ts";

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

/** Which app and instance every `users` command targets; shared with each subcommand. */
const targeting = {
  secretKey: stringFlag("secret-key", "Backend API secret key to use"),
  app: idFlag("app", "Application ID to target (works from any directory)"),
  instance: idFlag("instance", "Instance to target (dev, prod, or a full instance ID)"),
};

const usersBase = Command.make(
  "users",
  {},
  action("users", async (input) => (await import("./menu.ts")).usersMenu(input)),
).pipe(Command.withSharedFlags(targeting));

const list = Command.make(
  "list",
  {
    json: switchFlag("json", "Output as JSON"),
    limit: integerFlag("limit", "Maximum users to return (1-250, default 100)", {
      min: 1,
      max: 250,
    }),
    offset: integerFlag("offset", "Users to skip before returning results (0+)", { min: 0 }),
    query: stringFlag("query", "Search across common user fields"),
    emailAddress: repeatedFlag(
      "email-address",
      "Filter by email address (repeat or comma-separate)",
    ),
    phoneNumber: repeatedFlag("phone-number", "Filter by phone number (repeat or comma-separate)"),
    username: repeatedFlag("username", "Filter by username (repeat or comma-separate)"),
    userId: repeatedFlag("user-id", "Filter by user ID (repeat or comma-separate)"),
    externalId: repeatedFlag("external-id", "Filter by external ID (repeat or comma-separate)"),
    orderBy: optional(
      Flag.Literals("order-by", USER_LIST_ORDER_BY_CHOICES).pipe(
        Flag.withDescription("Order by a supported field, optionally prefixed with + or -"),
      ),
    ),
  },
  actionWith("users list", usersBase, async (input) => (await import("./list.ts")).list(input)),
).pipe(
  Command.withDescription("List users"),
  Command.withExamples([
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
  ]),
);

const create = Command.make(
  "create",
  {
    json: switchFlag("json", "Output as JSON"),
    email: stringFlag("email", "Email address"),
    phone: stringFlag("phone", "Phone number"),
    username: stringFlag("username", "Username"),
    password: stringFlag("password", "Password"),
    firstName: stringFlag("first-name", "First name"),
    lastName: stringFlag("last-name", "Last name"),
    externalId: stringFlag("external-id", "External ID"),
    data: optional(
      Flag.String("data").pipe(
        Flag.withAlias("d"),
        Flag.withDescription("Inline BAPI request body"),
      ),
    ),
    file: stringFlag("file", "Read BAPI request body from a file"),
    dryRun: switchFlag("dry-run", "Show the request without executing it"),
    yes: switchFlag("yes", "Skip confirmation prompt"),
  },
  actionWith("users create", usersBase, async (input) =>
    (await import("./create.ts")).create(input),
  ),
).pipe(
  Command.withDescription("Create a user"),
  Command.withExamples([
    ...USERS_CREATE_EXAMPLES,
    {
      command: "clerk users create --file user.json --dry-run",
      description: "Preview a request from a file without executing",
    },
  ]),
);

const open = Command.make(
  "open",
  {
    userId: optionalArgument(
      Argument.String("user-id").pipe(
        Argument.withDescription("User ID to open. Omit to pick interactively."),
      ),
    ),
    print: switchFlag("print", "Print the URL without opening the browser"),
  },
  actionWith("users open", usersBase, async (input) => (await import("./open.ts")).open(input)),
).pipe(
  Command.withDescription("Open a user's dashboard page in your browser"),
  Command.withExamples([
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
  ]),
);

export const usersCommand = usersBase.pipe(
  Command.withDescription("Manage Clerk users"),
  Command.withExamples([
    { command: "clerk users list", description: "List users" },
    ...USERS_CREATE_EXAMPLES,
  ]),
  Command.annotate(
    HelpText,
    "To bring users in from another provider (Auth0, Firebase, Supabase, and more),\nuse `clerk migrate`.",
  ),
  Command.withSubcommands([list, create, open]),
);
