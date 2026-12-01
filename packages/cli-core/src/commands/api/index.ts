import type { Program } from "../../cli-program.ts";
import type { ApiOptions } from "./request.ts";
import { argument, command, option } from "../../startup/command-spec.ts";

export const apiCommand = command("api", {
  summary: "Call any Clerk API endpoint (200+; `clerk api ls` to browse)",
  description:
    "Call any endpoint in the Clerk API directly.\n\n" +
    "The other commands cover common operations. This one reaches everything " +
    "else — invitations and waitlist entries, billing subscriptions and credits, " +
    "organization roles and permissions, enterprise SSO connections.",
  arguments: {
    endpoint: argument(
      "[endpoint]",
      "API endpoint path, 'ls' to list endpoints, or omit for interactive mode",
    ),
    filter: argument(
      "[filter]",
      "Filter keyword, or an endpoint path to also show its request body fields (used with 'ls')",
    ),
  },
  options: {
    method: option("-X, --method <method>", "HTTP method (default: GET, or POST if body provided)"),
    data: option("-d, --data <json>", "JSON request body"),
    file: option("--file <path>", "Read request body from a file"),
    include: option("--include", "Show response headers"),
    app: option("--app <id>", "Application ID to target when resolving keys"),
    secretKey: option("--secret-key <key>", "Override the secret key"),
    instance: option("--instance <id>", "Instance to target (dev, prod, or instance ID)"),
    platform: option(
      "--platform",
      "Use the Platform API (applications and instances) instead of the Backend API; has its own endpoint list",
    ),
    fapi: option(
      "--fapi",
      "Use the instance's public Frontend API (unauthenticated endpoints only; host derived from the publishable key)",
    ),
    dryRun: option("--dry-run", "Show the request without executing it"),
    yes: option("--yes", "Skip confirmation for mutating requests"),
  },
  examples: [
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
  ],
  action: async ({ endpoint, filter }, options) => {
    // Loaded on demand so other commands don't pay Effect's startup cost.
    const { api } = await import("./api.ts");
    await api(endpoint, filter, options);
  },
});

export function registerApi(program: Program): void {
  program
    .command("api")
    .summary("Call any Clerk API endpoint (200+; `clerk api ls` to browse)")
    .description(
      "Call any endpoint in the Clerk API directly.\n\n" +
        "The other commands cover common operations. This one reaches everything " +
        "else — invitations and waitlist entries, billing subscriptions and credits, " +
        "organization roles and permissions, enterprise SSO connections.",
    )
    .argument(
      "[endpoint]",
      "API endpoint path, 'ls' to list endpoints, or omit for interactive mode",
    )
    .argument(
      "[filter]",
      "Filter keyword, or an endpoint path to also show its request body fields (used with 'ls')",
    )
    .option("-X, --method <method>", "HTTP method (default: GET, or POST if body provided)")
    .option("-d, --data <json>", "JSON request body")
    .option("--file <path>", "Read request body from a file")
    .option("--include", "Show response headers")
    .option("--app <id>", "Application ID to target when resolving keys")
    .option("--secret-key <key>", "Override the secret key")
    .option("--instance <id>", "Instance to target (dev, prod, or instance ID)")
    .option(
      "--platform",
      "Use the Platform API (applications and instances) instead of the Backend API; has its own endpoint list",
    )
    .option(
      "--fapi",
      "Use the instance's public Frontend API (unauthenticated endpoints only; host derived from the publishable key)",
    )
    .option("--dry-run", "Show the request without executing it")
    .option("--yes", "Skip confirmation for mutating requests")
    .setExamples([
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
    ])
    .action(
      async (endpoint: string | undefined, filter: string | undefined, options: ApiOptions) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { api } = await import("./api.ts");
        await api(endpoint, filter, options);
      },
    );
}
