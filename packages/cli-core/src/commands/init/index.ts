import { Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
import {
  action,
  booleanFlag,
  ModeFlag,
  optional,
  repeatedFlag,
  stringFlag,
  switchFlag,
  idFlag,
} from "../../lib/command.ts";
import { FRAMEWORK_NAMES } from "../../startup/framework.ts";
import { KEYLESS_TEMPLATES } from "../../startup/keyless.ts";
import { setMode } from "../../startup/mode.ts";
import { PACKAGE_MANAGERS } from "../../startup/package-manager.ts";

const choiceFlag = <const C extends readonly string[]>(
  name: string,
  choices: C,
  description: string,
) => optional(Flag.Literals(name, choices).pipe(Flag.withDescription(description)));

const config = {
  framework: choiceFlag(
    "framework",
    [...FRAMEWORK_NAMES, "macos"],
    "Framework to set up (skips auto-detection)",
  ),
  pm: choiceFlag("pm", PACKAGE_MANAGERS, "Package manager to use (skips prompt/auto-detection)"),
  name: stringFlag("name", "Project name for --starter (skips prompt)"),
  app: idFlag("app", "Application ID to link (skips interactive picker)"),
  starter: switchFlag("starter", "Create a new project from a starter template"),
  accountless: switchFlag(
    "accountless",
    "Force accountless development keys, even when logged in (only for supported frameworks)",
  ),
  keyless: switchFlag("keyless", "Deprecated alias for --accountless").pipe(Flag.withHidden),
  login: switchFlag(
    "login",
    "Force the authenticated flow: log in and link a real application instead of accountless keys",
  ),
  template: choiceFlag(
    "template",
    KEYLESS_TEMPLATES,
    "Pre-configure the accountless application from a Clerk application template. Implies --accountless",
  ),
  fresh: switchFlag(
    "fresh",
    "Replace an existing unclaimed accountless application with a new one, instead of keeping it. Only applies when the strategy resolves to accountless — errors otherwise",
  ),
  dryRun: switchFlag(
    "dry-run",
    "Inspect the project and print the setup plan without changing anything (iOS, macOS, and Android)",
  ),
  json: switchFlag("json", "Print the setup result as JSON (iOS, macOS, and Android)"),
  xcodeProject: stringFlag("xcode-project", "Xcode project or workspace to set up"),
  xcodeTarget: stringFlag("xcode-target", "Xcode app target to set up, by name or ID"),
  xcodeConfiguration: stringFlag("xcode-configuration", "Xcode build configuration to inspect"),
  appleSdk: choiceFlag(
    "apple-sdk",
    ["core", "ui"],
    "Clerk SDK products: core (ClerkKit) or ui (ClerkKit + ClerkKitUI)",
  ),
  bundleId: stringFlag(
    "bundle-id",
    "Bundle ID for a new iOS or macOS app with --starter, or to register when Xcode's is ambiguous",
  ),
  appIdPrefix: stringFlag(
    "app-id-prefix",
    "10-character Apple App ID Prefix to register, or to confirm an existing registration's legacy prefix",
  ),
  teamId: stringFlag(
    "team-id",
    "Apple Developer Team ID for a new iOS or macOS app with --starter (skips the team prompt)",
  ),
  signInWithApple: switchFlag("sign-in-with-apple", "Enable native Sign in with Apple"),
  prebuiltAuthUi: switchFlag(
    "prebuilt-auth-ui",
    "Add Clerk's prebuilt sign-in screen to an unchanged SwiftUI (ClerkKitUI) or Compose (clerk-android-ui) starter",
  ),
  androidModule: stringFlag(
    "android-module",
    "Android application module to set up, relative to the project root",
  ),
  androidPackage: stringFlag(
    "android-package",
    "Installed applicationId to register, including any variant suffix",
  ),
  androidFingerprint: repeatedFlag(
    "android-fingerprint",
    "SHA-256 signing certificate fingerprints to register, besides the debug keystore's",
  ).pipe(Flag.map((values) => (values.length > 0 ? values : undefined))),
  androidSdk: choiceFlag(
    "android-sdk",
    ["core", "ui"],
    "Clerk SDK artifact: core (clerk-android-api) or ui (clerk-android-ui)",
  ),
  signInWithGoogle: switchFlag(
    "sign-in-with-google",
    "Enable native Sign in with Google for an Android app (Clerk Google connection with a Web client)",
  ),
  googleClientId: stringFlag("google-client-id", "Google Web client ID for --sign-in-with-google"),
  googleClientSecretFile: stringFlag(
    "google-client-secret-file",
    "File holding the Google Web client secret or the Google Cloud OAuth client JSON download; - reads standard input",
  ),
  relink: switchFlag("relink", "Let --app replace this folder's link to a different application"),
  yes: booleanFlag("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDefault(false),
    Flag.withDescription("Skip confirmation prompts"),
  ),
  skills: booleanFlag("skills").pipe(
    Flag.withDefault(true),
    Flag.withDescription("Skip the optional agent skills install prompt (--no-skills)"),
  ),
};

type InitInput = Command.Command.Config.Infer<typeof config>;

export const initCommand = Command.make("init", config, (input: InitInput) =>
  Effect.flatMap(ModeFlag, (mode) =>
    action("init", async (options: InitInput) => {
      // A --json starter is read by a program, and agent mode is how every prompt in init
      // (sign-in, the app picker, relinking, the starter's questions) knows to stand down, with
      // an input-required or application-required status instead. An explicit --mode or
      // CLERK_MODE still wins, as it does over detection.
      if (options.starter && options.json && Option.isNone(mode) && !process.env.CLERK_MODE) {
        setMode("agent");
      }
      await (await import("./init.ts")).init(options);
    })(input),
  ),
).pipe(
  Command.withDescription("Initialize Clerk in your project"),
  Command.withExamples([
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
  ]),
);
