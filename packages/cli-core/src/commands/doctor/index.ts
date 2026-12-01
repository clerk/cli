import { Command, Flag } from "effect/cli";
import { action, repeatedFlag, stringFlag, switchFlag } from "../../lib/command.ts";

export const doctorCommand = Command.make(
  "doctor",
  {
    verbose: switchFlag("verbose", "Show detailed output for each check"),
    json: switchFlag("json", "Output results as JSON"),
    spotlight: switchFlag("spotlight", "Only show warnings and failures"),
    fix: switchFlag("fix", "Attempt to auto-fix issues"),
    xcodeProject: stringFlag("xcode-project", "Xcode project or workspace to check"),
    xcodeTarget: stringFlag("xcode-target", "Xcode app target to check, by name or ID"),
    xcodeConfiguration: stringFlag("xcode-configuration", "Xcode build configuration to check"),
    appIdPrefix: stringFlag(
      "app-id-prefix",
      "Apple App ID Prefix to check the native registration against, such as a legacy prefix",
    ),
    androidModule: stringFlag(
      "android-module",
      "Android application module to check, relative to the project",
    ),
    androidPackage: stringFlag(
      "android-package",
      "Installed applicationId to check, including any variant suffix",
    ),
    // `undefined` when absent: the Android check runs when any Android flag is given.
    androidFingerprint: repeatedFlag(
      "android-fingerprint",
      "SHA-256 signing certificate fingerprints to check against the registration",
    ).pipe(Flag.map((values) => (values.length ? values : undefined))),
  },
  action("doctor", async (input) => (await import("./doctor.ts")).doctor(input)),
).pipe(
  Command.withDescription("Check your project's Clerk integration health"),
  Command.withExamples([
    { command: "clerk doctor", description: "Run all health checks" },
    { command: "clerk doctor --verbose", description: "Show detailed output for each check" },
    { command: "clerk doctor --json", description: "Output results as machine-readable JSON" },
    { command: "clerk doctor --fix", description: "Auto-fix detected issues" },
    { command: "clerk doctor --spotlight", description: "Only show warnings and failures" },
  ]),
);
