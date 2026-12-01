import { command, option, repeatableOption } from "../../startup/command-spec.ts";
import { setMode } from "../../startup/mode.ts";
import { FRAMEWORK_NAMES } from "../../startup/framework.ts";
import { KEYLESS_TEMPLATES } from "../../startup/keyless.ts";
import { PACKAGE_MANAGERS } from "../../startup/package-manager.ts";

export const initCommand = command("init", {
  description: "Initialize Clerk in your project",
  options: {
    framework: option("--framework <name>", "Framework to set up (skips auto-detection)", {
      choices: [...FRAMEWORK_NAMES, "macos"],
    }),
    pm: option("--pm <manager>", "Package manager to use (skips prompt/auto-detection)", {
      choices: PACKAGE_MANAGERS,
    }),
    name: option("--name <project-name>", "Project name for --starter (skips prompt)"),
    app: option("--app <id>", "Application ID to link (skips interactive picker)"),
    starter: option("--starter", "Create a new project from a starter template"),
    accountless: option(
      "--accountless",
      "Force accountless development keys, even when logged in (only for supported frameworks)",
    ),
    keyless: option("--keyless", "Deprecated alias for --accountless", { hidden: true }),
    login: option(
      "--login",
      "Force the authenticated flow: log in and link a real application instead of accountless keys",
    ),
    template: option(
      "--template <name>",
      "Pre-configure the accountless application from a Clerk application template. Implies --accountless",
      { choices: KEYLESS_TEMPLATES },
    ),
    fresh: option(
      "--fresh",
      "Replace an existing unclaimed accountless application with a new one, instead of keeping it. Only applies when the strategy resolves to accountless — errors otherwise",
    ),
    dryRun: option(
      "--dry-run",
      "Inspect the project and print the setup plan without changing anything (iOS, macOS, and Android)",
    ),
    json: option("--json", "Print the setup result as JSON (iOS, macOS, and Android)"),
    xcodeProject: option("--xcode-project <path>", "Xcode project or workspace to set up"),
    xcodeTarget: option("--xcode-target <name-or-id>", "Xcode app target to set up, by name or ID"),
    xcodeConfiguration: option(
      "--xcode-configuration <name>",
      "Xcode build configuration to inspect",
    ),
    appleSdk: option(
      "--apple-sdk <products>",
      "Clerk SDK products: core (ClerkKit) or ui (ClerkKit + ClerkKitUI)",
      { choices: ["core", "ui"] },
    ),
    bundleId: option(
      "--bundle-id <id>",
      "Bundle ID for a new iOS or macOS app with --starter, or to register when Xcode's is ambiguous",
    ),
    appIdPrefix: option(
      "--app-id-prefix <prefix>",
      "10-character Apple App ID Prefix to register, or to confirm an existing registration's legacy prefix",
    ),
    teamId: option(
      "--team-id <id>",
      "Apple Developer Team ID for a new iOS or macOS app with --starter (skips the team prompt)",
    ),
    signInWithApple: option("--sign-in-with-apple", "Enable native Sign in with Apple"),
    prebuiltAuthUi: option(
      "--prebuilt-auth-ui",
      "Add Clerk's prebuilt sign-in screen to an unchanged SwiftUI (ClerkKitUI) or Compose (clerk-android-ui) starter",
    ),
    androidModule: option(
      "--android-module <path>",
      "Android application module to set up, relative to the project root",
    ),
    androidPackage: option(
      "--android-package <id>",
      "Installed applicationId to register, including any variant suffix",
    ),
    androidFingerprint: repeatableOption(
      "--android-fingerprint <sha256>",
      "SHA-256 signing certificate fingerprints to register, besides the debug keystore's",
    ),
    androidSdk: option(
      "--android-sdk <artifact>",
      "Clerk SDK artifact: core (clerk-android-api) or ui (clerk-android-ui)",
      { choices: ["core", "ui"] },
    ),
    signInWithGoogle: option(
      "--sign-in-with-google",
      "Enable native Sign in with Google for an Android app (Clerk Google connection with a Web client)",
    ),
    googleClientId: option(
      "--google-client-id <id>",
      "Google Web client ID for --sign-in-with-google",
    ),
    googleClientSecretFile: option(
      "--google-client-secret-file <path>",
      "File holding the Google Web client secret or the Google Cloud OAuth client JSON download; - reads standard input",
    ),
    relink: option("--relink", "Let --app replace this folder's link to a different application"),
    yes: option("-y, --yes", "Skip confirmation prompts"),
    skills: option("--no-skills", "Skip the optional agent skills install prompt"),
  },
  examples: [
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
  ],
  // A --json starter is read by a program, and agent mode is how every prompt in init (sign-in,
  // the app picker, relinking, the starter's questions) knows to stand down, with an
  // input-required or application-required status instead. An explicit --mode or CLERK_MODE
  // still wins, as it does over detection.
  before: ({ options: opts }) => {
    if (opts.starter && opts.json && !opts.mode && !process.env.CLERK_MODE) setMode("agent");
  },
  action: async (_args, options) => {
    // Loaded on demand so other commands don't pay Effect's startup cost.
    const { init } = await import("./init.ts");
    await init(options);
  },
});
