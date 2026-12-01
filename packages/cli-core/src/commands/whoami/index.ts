import { command, option } from "../../startup/command-spec.ts";

export const whoamiCommand = command("whoami", {
  description: "Show the current logged-in user and linked application",
  options: { json: option("--json", "Output JSON") },
  examples: [
    { command: "clerk whoami", description: "Show your email and linked app" },
    { command: "clerk whoami --json", description: "Emit a structured payload on stdout" },
  ],
  action: async (_args, options) => {
    // Loaded on demand so other commands don't pay Effect's startup cost.
    const { whoami } = await import("./whoami.ts");
    await whoami({ json: options.json });
  },
});
