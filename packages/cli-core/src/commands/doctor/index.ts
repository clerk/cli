import type { Program } from "../../cli-program.ts";
import type { DoctorOptions } from "./types.ts";

export function registerDoctor(program: Program): void {
  program
    .command("doctor")
    .description("Check your project's Clerk integration health")
    .option("--verbose", "Show detailed output for each check")
    .option("--json", "Output results as JSON")
    .option("--spotlight", "Only show warnings and failures")
    .option("--fix", "Attempt to auto-fix issues")
    .option("--xcode-project <path>", "Xcode project or workspace to check")
    .option("--xcode-target <name-or-id>", "Xcode app target to check, by name or ID")
    .option("--xcode-configuration <name>", "Xcode build configuration to check")
    .option(
      "--app-id-prefix <prefix>",
      "Apple App ID Prefix to check the native registration against, such as a legacy prefix",
    )
    .option(
      "--android-module <path>",
      "Android application module to check, relative to the project",
    )
    .option(
      "--android-package <id>",
      "Installed applicationId to check, including any variant suffix",
    )
    .option(
      "--android-fingerprint <sha256...>",
      "SHA-256 signing certificate fingerprints to check against the registration",
    )
    .setExamples([
      { command: "clerk doctor", description: "Run all health checks" },
      { command: "clerk doctor --verbose", description: "Show detailed output for each check" },
      { command: "clerk doctor --json", description: "Output results as machine-readable JSON" },
      { command: "clerk doctor --fix", description: "Auto-fix detected issues" },
      { command: "clerk doctor --spotlight", description: "Only show warnings and failures" },
    ])
    .action(async (options: DoctorOptions) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { doctor } = await import("./doctor.ts");
      await doctor(options);
    });
}
