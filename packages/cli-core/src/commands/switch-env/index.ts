import type { Program } from "../../cli-program.ts";

export function registerSwitchEnv(program: Program): void {
  program
    .command("switch-env", { hidden: true })
    .description("Switch the active Clerk CLI environment")
    .argument("[environment]", "Environment to switch to (e.g. production, staging)")
    .setExamples([
      { command: "clerk switch-env", description: "Show current environment" },
      { command: "clerk switch-env staging", description: "Switch to staging" },
      { command: "clerk switch-env production", description: "Switch back to production" },
    ])
    .action(async (environment: string | undefined) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { switchEnv } = await import("./switch-env.ts");
      await switchEnv(environment);
    });
}
