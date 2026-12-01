import { command, option, repeatableOption } from "../../startup/command-spec.ts";

export const doctorCommand = command("doctor", {
  description: "Check your project's Clerk integration health",
  options: {
    verbose: option("--verbose", "Show detailed output for each check"),
    json: option("--json", "Output results as JSON"),
    spotlight: option("--spotlight", "Only show warnings and failures"),
    fix: option("--fix", "Attempt to auto-fix issues"),
    xcodeProject: option("--xcode-project <path>", "Xcode project or workspace to check"),
    xcodeTarget: option("--xcode-target <name-or-id>", "Xcode app target to check, by name or ID"),
    xcodeConfiguration: option(
      "--xcode-configuration <name>",
      "Xcode build configuration to check",
    ),
    appIdPrefix: option(
      "--app-id-prefix <prefix>",
      "Apple App ID Prefix to check the native registration against, such as a legacy prefix",
    ),
    androidModule: option(
      "--android-module <path>",
      "Android application module to check, relative to the project",
    ),
    androidPackage: option(
      "--android-package <id>",
      "Installed applicationId to check, including any variant suffix",
    ),
    androidFingerprint: repeatableOption(
      "--android-fingerprint <sha256>",
      "SHA-256 signing certificate fingerprints to check against the registration",
    ),
  },
  examples: [
    { command: "clerk doctor", description: "Run all health checks" },
    { command: "clerk doctor --verbose", description: "Show detailed output for each check" },
    { command: "clerk doctor --json", description: "Output results as machine-readable JSON" },
    { command: "clerk doctor --fix", description: "Auto-fix detected issues" },
    { command: "clerk doctor --spotlight", description: "Only show warnings and failures" },
  ],
  action: async (_args, options) => {
    // Loaded on demand so other commands don't pay Effect's startup cost.
    const { doctor } = await import("./doctor.ts");
    await doctor(options);
  },
});
