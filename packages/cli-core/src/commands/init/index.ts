import { createOption } from "@commander-js/extra-typings";
import type { Program } from "../../cli-program.ts";
import { setMode } from "../../startup/mode.ts";
import { FRAMEWORK_NAMES } from "../../startup/framework.ts";
import { KEYLESS_TEMPLATES } from "../../startup/keyless.ts";
import { PACKAGE_MANAGERS } from "../../startup/package-manager.ts";
import type { InitOptions } from "./init.ts";

export function registerInit(program: Program): void {
  program
    .command("init")
    .description("Initialize Clerk in your project")
    .addOption(
      createOption("--framework <name>", "Framework to set up (skips auto-detection)").choices([
        ...FRAMEWORK_NAMES,
        "macos",
      ]),
    )
    .addOption(
      createOption(
        "--pm <manager>",
        "Package manager to use (skips prompt/auto-detection)",
      ).choices(PACKAGE_MANAGERS),
    )
    .option("--name <project-name>", "Project name for --starter (skips prompt)")
    .option("--app <id>", "Application ID to link (skips interactive picker)")
    .option("--starter", "Create a new project from a starter template")
    .option(
      "--accountless",
      "Force accountless development keys, even when logged in (only for supported frameworks)",
    )
    .addOption(createOption("--keyless", "Deprecated alias for --accountless").hideHelp())
    .option(
      "--login",
      "Force the authenticated flow: log in and link a real application instead of accountless keys",
    )
    .addOption(
      createOption(
        "--template <name>",
        "Pre-configure the accountless application from a Clerk application template. Implies --accountless",
      ).choices(KEYLESS_TEMPLATES),
    )
    .option(
      "--fresh",
      "Replace an existing unclaimed accountless application with a new one, instead of keeping it. Only applies when the strategy resolves to accountless — errors otherwise",
    )
    .option(
      "--dry-run",
      "Inspect the project and print the setup plan without changing anything (iOS, macOS, and Android)",
    )
    .option("--json", "Print the setup result as JSON (iOS, macOS, and Android)")
    .option("--xcode-project <path>", "Xcode project or workspace to set up")
    .option("--xcode-target <name-or-id>", "Xcode app target to set up, by name or ID")
    .option("--xcode-configuration <name>", "Xcode build configuration to inspect")
    .addOption(
      createOption(
        "--apple-sdk <products>",
        "Clerk SDK products: core (ClerkKit) or ui (ClerkKit + ClerkKitUI)",
      ).choices(["core", "ui"]),
    )
    .option(
      "--bundle-id <id>",
      "Bundle ID for a new iOS or macOS app with --starter, or to register when Xcode's is ambiguous",
    )
    .option(
      "--app-id-prefix <prefix>",
      "10-character Apple App ID Prefix to register, or to confirm an existing registration's legacy prefix",
    )
    .option(
      "--team-id <id>",
      "Apple Developer Team ID for a new iOS or macOS app with --starter (skips the team prompt)",
    )
    .option("--sign-in-with-apple", "Enable native Sign in with Apple")
    .option(
      "--prebuilt-auth-ui",
      "Add Clerk's prebuilt sign-in screen to an unchanged SwiftUI (ClerkKitUI) or Compose (clerk-android-ui) starter",
    )
    .option(
      "--android-module <path>",
      "Android application module to set up, relative to the project root",
    )
    .option(
      "--android-package <id>",
      "Installed applicationId to register, including any variant suffix",
    )
    .option(
      "--android-fingerprint <sha256...>",
      "SHA-256 signing certificate fingerprints to register, besides the debug keystore's",
    )
    .addOption(
      createOption(
        "--android-sdk <artifact>",
        "Clerk SDK artifact: core (clerk-android-api) or ui (clerk-android-ui)",
      ).choices(["core", "ui"]),
    )
    .option(
      "--sign-in-with-google",
      "Enable native Sign in with Google for an Android app (Clerk Google connection with a Web client)",
    )
    .option("--google-client-id <id>", "Google Web client ID for --sign-in-with-google")
    .option(
      "--google-client-secret-file <path>",
      "File holding the Google Web client secret or the Google Cloud OAuth client JSON download; - reads standard input",
    )
    .option("--relink", "Let --app replace this folder's link to a different application")
    .option("-y, --yes", "Skip confirmation prompts")
    .option("--no-skills", "Skip the optional agent skills install prompt")
    .setExamples([
      { command: "clerk init", description: "Auto-detect framework and set up Clerk" },
      {
        command: "clerk init --framework next",
        description: "Set up for Next.js (skips detection)",
      },
      {
        command: "clerk init --app app_123",
        description: "Link to a specific Clerk application",
      },
      { command: "clerk init --starter", description: "Create a new project with Clerk" },
      {
        command: "clerk init --starter --framework next --pm bun",
        description: "Bootstrap with Bun",
      },
      {
        command: "clerk init --starter --framework next --accountless",
        description: "Bootstrap with temporary dev keys, even when logged in",
      },
      {
        command: "clerk init --starter --framework ios",
        description: "Create a SwiftUI iOS app in Xcode and set up Clerk",
      },
      {
        command: "clerk init --login",
        description: "Log in and link a real application instead of accountless keys",
      },
      {
        command: "clerk init --template b2b-saas",
        description: "Set up an accountless app pre-configured for B2B SaaS, even when logged in",
      },
      {
        command: "clerk init --accountless --fresh",
        description: "Replace an existing unclaimed accountless app with a new one",
      },
      {
        command: "clerk init --dry-run --json",
        description: "Inspect an Xcode or Android project and print its setup plan as JSON",
      },
      {
        command: "clerk init --android-sdk ui --android-fingerprint <sha256>",
        description: "Set up an Android app with Clerk's UI and register a release certificate",
      },
      { command: "clerk init -y", description: "Skip all confirmation prompts" },
      { command: "clerk init --no-skills", description: "Skip the agent skills install prompt" },
    ])
    // A --json starter is read by a program, and agent mode is how every prompt in init (sign-in,
    // the app picker, relinking, the starter's questions) knows to stand down, with an
    // input-required or application-required status instead. An explicit --mode or CLERK_MODE
    // still wins, as it does over detection.
    .hook("preAction", (_command, actionCommand) => {
      const opts = actionCommand.optsWithGlobals();
      if (opts.starter && opts.json && !opts.mode && !process.env.CLERK_MODE) setMode("agent");
    })
    .action(async (options: InitOptions) => {
      // Loaded on demand so other commands don't pay Effect's startup cost.
      const { init } = await import("./init.ts");
      await init(options);
    });
}
