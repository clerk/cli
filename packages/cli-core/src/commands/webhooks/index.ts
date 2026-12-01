import type { Program } from "../../cli-program.ts";
import { command, option, repeatableOption } from "../../startup/command-spec.ts";
import type { Example } from "../../startup/help.ts";
import type { WebhooksListenOptions } from "./listen.ts";
import type { WebhooksTokenOptions } from "./token.ts";
import type { WebhooksVerifyOptions } from "./verify.ts";

// The canonical "right way" to run `listen`, where a concrete, runnable URL is
// the most useful.
const LISTEN_FORWARD_EXAMPLE: Example = {
  command: "clerk webhooks listen --forward-to http://localhost:3000/api/webhooks",
  description: "Forward webhook events to a local handler",
};

export const webhooksCommand = command("webhooks", {
  description: "Stream webhook events to a local handler and verify their signatures",
  examples: [
    {
      command: "clerk webhooks token",
      description: "1. Generate a stable relay token",
    },
    {
      command:
        'clerk webhooks listen --token "$(clerk webhooks token)" --forward-to http://localhost:3000/api/webhooks',
      description: "2. Stream events to a local handler on a pinned URL",
    },
    {
      command: "clerk webhooks verify --secret whsec_... --delivery @event.json",
      description: "3. Verify a delivery's signature offline",
    },
  ],
  subcommands: [
    command("token", {
      description: "Generate a relay token (c_ + 10 base62 chars) for `listen --token`",
      options: { json: option("--json", 'Output as JSON ({ "token": "c_..." })') },
      examples: [
        { command: "clerk webhooks token", description: "Print a fresh relay token" },
        {
          command:
            'clerk webhooks listen --token "$(clerk webhooks token)" --forward-to http://localhost:3000/api/webhooks',
          description: "Generate and pin a token in one step",
        },
      ],
      action: async (_args, _options, context) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { webhooksToken } = await import("./token.ts");
        await webhooksToken(context.options as WebhooksTokenOptions);
      },
    }),
    command("listen", {
      description: "Stream webhook events to your terminal and forward them to a local handler",
      options: {
        forwardTo: option("--forward-to <url>", "Local URL to POST deliveries to (required)"),
        token: option(
          "--token <c_token>",
          "Pin the relay token so the inbox URL stays fixed across machines. Format: c_ + 10 base62 chars (generate with `clerk webhooks token`)",
        ),
        header: repeatableOption(
          "-H, --header <key:value>",
          "Extra header for the forwarded request (key:value); repeat for multiple headers (svix-* can't be overridden)",
        ),
        json: option("--json", "Output as NDJSON (agent/pipe mode)"),
      },
      examples: [
        LISTEN_FORWARD_EXAMPLE,
        {
          command:
            'clerk webhooks listen --token "$(clerk webhooks token)" --forward-to http://localhost:3000/api/webhooks',
          description: "Pin a stable, shareable relay URL",
        },
        {
          command: "clerk webhooks listen --forward-to http://localhost:3000/api/webhooks --json",
          description:
            "Emit NDJSON event lines (pipe into a file for `webhooks verify --delivery`)",
        },
      ],
      action: async (_args, _options, context) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { webhooksListen } = await import("./listen.ts");
        await webhooksListen(context.options as WebhooksListenOptions);
      },
    }),
    command("verify", {
      description: "Verify a webhook signature locally (offline, no auth required)",
      options: {
        secret: option("--secret <whsec>", "Signing secret (whsec_...), always required"),
        delivery: option(
          "--delivery <file>",
          "One `listen` event NDJSON line as @file or - for stdin (alternative to the four explicit flags)",
        ),
        payload: option("--payload <file>", "Raw request body as @file or - for stdin"),
        id: option("--id <msg_id>", "The svix-id header value"),
        timestamp: option(
          "--timestamp <seconds>",
          "The svix-timestamp header value (Unix epoch seconds)",
        ),
        signature: option(
          "--signature <sig>",
          "The raw svix-signature header value (may hold multiple entries)",
        ),
        json: option("--json", "Output as JSON"),
      },
      examples: [
        {
          command: "clerk webhooks verify --secret whsec_... --delivery @event.json",
          description: "Verify a saved `listen` event line",
        },
        {
          command:
            "clerk webhooks verify --secret whsec_... --payload @body.json --id msg_2xyz --timestamp 1717935000 --signature v1,abc...",
          description: "Verify from the four header values",
        },
      ],
      action: async (_args, _options, context) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { webhooksVerify } = await import("./verify.ts");
        await webhooksVerify(context.options as WebhooksVerifyOptions);
      },
    }),
  ],
});

/**
 * V1 webhooks group: the PLAPI-free slice. `listen` is a standalone Svix relay
 * tunnel and `verify` is offline HMAC — both run with no auth, no instance
 * context, and no backend, so the group has no `preAction` auth gate.
 */
export function registerWebhooks(program: Program): void {
  const webhooks = program
    .command("webhooks")
    .description("Stream webhook events to a local handler and verify their signatures")
    .setExamples([
      {
        command: "clerk webhooks token",
        description: "1. Generate a stable relay token",
      },
      {
        command:
          'clerk webhooks listen --token "$(clerk webhooks token)" --forward-to http://localhost:3000/api/webhooks',
        description: "2. Stream events to a local handler on a pinned URL",
      },
      {
        command: "clerk webhooks verify --secret whsec_... --delivery @event.json",
        description: "3. Verify a delivery's signature offline",
      },
    ]);

  webhooks
    .command("token")
    .description("Generate a relay token (c_ + 10 base62 chars) for `listen --token`")
    .option("--json", 'Output as JSON ({ "token": "c_..." })')
    .setExamples([
      { command: "clerk webhooks token", description: "Print a fresh relay token" },
      {
        command:
          'clerk webhooks listen --token "$(clerk webhooks token)" --forward-to http://localhost:3000/api/webhooks',
        description: "Generate and pin a token in one step",
      },
    ])
    .action(async (_opts, cmd) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { webhooksToken } = await import("./token.ts");
      await webhooksToken(cmd.optsWithGlobals() as WebhooksTokenOptions);
    });

  webhooks
    .command("listen")
    .description("Stream webhook events to your terminal and forward them to a local handler")
    .option("--forward-to <url>", "Local URL to POST deliveries to (required)")
    .option(
      "--token <c_token>",
      "Pin the relay token so the inbox URL stays fixed across machines. Format: c_ + 10 base62 chars (generate with `clerk webhooks token`)",
    )
    .option(
      "-H, --header <key:value>",
      "Extra header for the forwarded request (key:value); repeat for multiple headers (svix-* can't be overridden)",
      (val: string, prev: string[] = []) => [...prev, val],
    )
    .option("--json", "Output as NDJSON (agent/pipe mode)")
    .setExamples([
      LISTEN_FORWARD_EXAMPLE,
      {
        command:
          'clerk webhooks listen --token "$(clerk webhooks token)" --forward-to http://localhost:3000/api/webhooks',
        description: "Pin a stable, shareable relay URL",
      },
      {
        command: "clerk webhooks listen --forward-to http://localhost:3000/api/webhooks --json",
        description: "Emit NDJSON event lines (pipe into a file for `webhooks verify --delivery`)",
      },
    ])
    .action(async (_opts, cmd) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { webhooksListen } = await import("./listen.ts");
      await webhooksListen(cmd.optsWithGlobals() as WebhooksListenOptions);
    });

  webhooks
    .command("verify")
    .description("Verify a webhook signature locally (offline, no auth required)")
    .option("--secret <whsec>", "Signing secret (whsec_...), always required")
    .option(
      "--delivery <file>",
      "One `listen` event NDJSON line as @file or - for stdin (alternative to the four explicit flags)",
    )
    .option("--payload <file>", "Raw request body as @file or - for stdin")
    .option("--id <msg_id>", "The svix-id header value")
    .option("--timestamp <seconds>", "The svix-timestamp header value (Unix epoch seconds)")
    .option("--signature <sig>", "The raw svix-signature header value (may hold multiple entries)")
    .option("--json", "Output as JSON")
    .setExamples([
      {
        command: "clerk webhooks verify --secret whsec_... --delivery @event.json",
        description: "Verify a saved `listen` event line",
      },
      {
        command:
          "clerk webhooks verify --secret whsec_... --payload @body.json --id msg_2xyz --timestamp 1717935000 --signature v1,abc...",
        description: "Verify from the four header values",
      },
    ])
    .action(async (_opts, cmd) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { webhooksVerify } = await import("./verify.ts");
      await webhooksVerify(cmd.optsWithGlobals() as WebhooksVerifyOptions);
    });
}
