import { Argument, Command, Flag } from "effect/cli";
import {
  action,
  idFlag,
  optional,
  optionalArgument,
  stringFlag,
  switchFlag,
} from "../../lib/command.ts";

export const apiCommand = Command.make(
  "api",
  {
    endpoint: optionalArgument(
      Argument.String("endpoint").pipe(
        Argument.withDescription(
          "API endpoint path, 'ls' to list endpoints, or omit for interactive mode",
        ),
      ),
    ),
    filter: optionalArgument(
      Argument.String("filter").pipe(
        Argument.withDescription(
          "Filter keyword, or an endpoint path to also show its request body fields (used with 'ls')",
        ),
      ),
    ),
    method: optional(
      Flag.String("method").pipe(
        Flag.withAlias("X"),
        Flag.withDescription("HTTP method (default: GET, or POST if body provided)"),
      ),
    ),
    data: optional(
      Flag.String("data").pipe(Flag.withAlias("d"), Flag.withDescription("JSON request body")),
    ),
    file: stringFlag("file", "Read request body from a file"),
    include: switchFlag("include", "Show response headers"),
    app: idFlag("app", "Application ID to target when resolving keys"),
    secretKey: stringFlag("secret-key", "Override the secret key"),
    instance: idFlag("instance", "Instance to target (dev, prod, or instance ID)"),
    platform: switchFlag(
      "platform",
      "Use the Platform API (applications and instances) instead of the Backend API; has its own endpoint list",
    ),
    fapi: switchFlag(
      "fapi",
      "Use the instance's public Frontend API (unauthenticated endpoints only; host derived from the publishable key)",
    ),
    dryRun: switchFlag("dry-run", "Show the request without executing it"),
    yes: switchFlag("yes", "Skip confirmation for mutating requests"),
  },
  action("api", async ({ endpoint, filter, ...options }) =>
    (await import("./api.ts")).api(endpoint, filter, options),
  ),
).pipe(
  Command.withShortDescription("Call any Clerk API endpoint (200+; `clerk api ls` to browse)"),
  Command.withDescription(
    "Call any endpoint in the Clerk API directly.\n\n" +
      "The other commands cover common operations. This one reaches everything " +
      "else — invitations and waitlist entries, billing subscriptions and credits, " +
      "organization roles and permissions, enterprise SSO connections.",
  ),
  Command.withExamples([
    { command: "clerk api ls", description: "List Backend API endpoints" },
    { command: "clerk api ls users", description: 'List Backend API endpoints matching "users"' },
    {
      command: "clerk api ls /users",
      description: "List the endpoints at /users with their request body fields",
    },
    {
      command: "clerk api ls --platform",
      description: "List Platform API endpoints (applications, instances)",
    },
    { command: "clerk api /users", description: "GET /v1/users" },
    {
      command: 'clerk api /users -d \'{"first_name":"Alice"}\'',
      description: "POST with a JSON body",
    },
    {
      command: "clerk api /users --file body.json",
      description:
        "POST a body from a file — no shell quoting, so it works the same in PowerShell and cmd.exe",
    },
    {
      command: "clerk api --fapi /environment --app <id> --instance dev",
      description: "GET the public FAPI environment payload",
    },
  ]),
);
