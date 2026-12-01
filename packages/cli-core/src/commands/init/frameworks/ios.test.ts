import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  APP,
  commandLines,
  type InitScenario,
  makeInitWorld,
  runInit,
} from "../../../test/lib/init-platform.ts";
import { PROJECT, planInProject } from "../../../test/lib/scaffold-platform.ts";
import { captureLog } from "../../../test/lib/effect.ts";
import type { InitOptions } from "../init.ts";
import { ios } from "./ios.ts";
import type { ProjectContext } from "./types.ts";

function makeCtx(): ProjectContext {
  return {
    cwd: "/tmp/ios-app",
    framework: {
      dep: "ios",
      name: "iOS (Swift)",
      sdk: "ClerkKit",
      envVar: "CLERK_PUBLISHABLE_KEY",
      envFile: ".env" as const,
      ecosystem: "swift" as const,
    },
    typescript: false,
    srcDir: false,
    packageManager: "npm",
    existingClerk: false,
    deps: {},
    envFile: ".env",
  };
}

/** The plan for `ctx`; it reads no project files. */
const scaffold = (ctx: ProjectContext) => planInProject(ios.scaffold(ctx));

it("matches only the ios framework", () => {
  const ctx = makeCtx();
  expect(ios.matches(ctx)).toBe(true);
  expect(ios.matches({ ...ctx, framework: { ...ctx.framework, dep: "android" } })).toBe(false);
});

it.effect("with Xcode, writes no files and explains how to choose an application", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold({ ...makeCtx(), xcode: true });
    const text = plan.postInstructions.join("\n");

    expect(plan.actions).toHaveLength(0);
    expect(text).toContain("clerk apps list --json");
    expect(text).toContain("clerk apps create");
    expect(text).toContain("clerk auth login");
    expect(text).toContain("clerk init --app <app_id> --json");
    expect(text).toContain("docs/ios/getting-started/quickstart");
    expect(text).not.toContain("clerk env pull");
  }),
);

it.effect("with Xcode, points at the continuation that carries this run's setup options", () =>
  Effect.gen(function* () {
    const command = "clerk init --app <app_id> --json --apple-sdk core --app-id-prefix LEGACY0001";
    const plan = yield* scaffold({ ...makeCtx(), xcode: true, nativeContinuation: command });
    expect(plan.postInstructions.join("\n")).toContain(`Then run \`${command}\``);
  }),
);

it.effect("without Xcode, prints the manual quickstart and points at the env file", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold({ ...makeCtx(), xcode: false, envFile: ".env.local" });
    const text = plan.postInstructions.join("\n");

    expect(plan.actions).toHaveLength(0);
    expect(text).toContain("github.com/clerk/clerk-ios");
    expect(text).toContain("Clerk.configure");
    expect(text).toContain(".env.local");
  }),
);

it.effect("with Xcode, plans exactly the choose-an-application guidance", () =>
  Effect.gen(function* () {
    expect(yield* scaffold({ ...makeCtx(), xcode: true })).toEqual({
      actions: [],
      postInstructions: [
        "clerk init sets up this Xcode project once it knows which Clerk application to use.",
        'Run `clerk apps list --json` and ask the user which application to use, or create one with `clerk apps create "<name>"`. If listing fails because you are not signed in, run `clerk auth login` first.',
        "Then run `clerk init --app <app_id> --json` to link it, configure the Xcode project, and register the app with Clerk.",
        "Full setup guide: https://clerk.com/docs/ios/getting-started/quickstart",
      ],
    });
  }),
);

it.effect("without Xcode, plans exactly the manual quickstart", () =>
  Effect.gen(function* () {
    expect(yield* scaffold({ ...makeCtx(), xcode: false })).toEqual({
      actions: [],
      postInstructions: [
        "Add the Clerk iOS SDK via Swift Package Manager: https://github.com/clerk/clerk-ios (add both ClerkKit and ClerkKitUI to your target)",
        "Enable the Native API and register your iOS app (App ID Prefix + Bundle ID) on the Native Applications page: https://dashboard.clerk.com/~/native-applications",
        "In Xcode, add the Associated Domains capability with `webcredentials:<your-frontend-api-url>`",
        'Configure Clerk in your @main App struct: `Clerk.configure(publishableKey: "<publishable key>")` — copy CLERK_PUBLISHABLE_KEY from .env after `clerk env pull`',
        "Inject Clerk into the SwiftUI environment so views can read it via `@Environment(Clerk.self)`: `ContentView().environment(Clerk.shared)`",
        "On a Mac with Xcode, `clerk init` can do these steps for you.",
        "Full setup guide: https://clerk.com/docs/ios/getting-started/quickstart",
      ],
    });
  }),
);

// `clerk init` in an iOS project held in memory, over the real service graph.
// Native Xcode setup itself reads the disk and is covered by init-ios.test.ts.
describe("clerk init in an in-memory iOS project", () => {
  const PROJECT_FILES = { "MyApp.xcodeproj/project.pbxproj": "// !$*UTF8*$!\n" };

  /** A fresh in-memory project to run `clerk init` in, with `log.*` output captured. */
  const setup = Effect.gen(function* () {
    const captured = yield* captureLog;
    const world = makeInitWorld();
    return {
      captured,
      world,
      run: (options: InitOptions = {}, scenario: InitScenario = {}) =>
        runInit(world, options, { mode: "agent", ...scenario }),
      err: () => Bun.stripANSI(captured.err),
    };
  });

  it.effect("without Xcode, a linked run prints the manual quickstart and pulls the key", () =>
    Effect.gen(function* () {
      const { world, run, err } = yield* setup;
      world.write(PROJECT_FILES);

      const result = yield* run({ app: APP.application_id }, { apiKey: "ak_test" });

      expect(result.error).toBeUndefined();
      expect(world.read(".env")).toBe("CLERK_PUBLISHABLE_KEY=pk_test_linked\n");
      // The plan's steps are pinned above.
      const { postInstructions } = yield* scaffold({ ...makeCtx(), xcode: false });
      expect(err()).toBe(
        [
          "Using API key",
          `Linked to My App in ${PROJECT}`,
          "",
          "Detected iOS (Swift)",
          "",
          "",
          "No files to scaffold, but:",
          ...postInstructions.map((step) => `  • ${step}`),
          "Environment variables written to .env",
        ].join("\n"),
      );
      expect(commandLines(result.spawned)).toEqual([]);
      expect(result.stage).toBe("done");
    }),
  );

  it.effect(
    "with Xcode, an agent with no app is told how to choose one instead of native setup",
    () =>
      Effect.gen(function* () {
        const { world, run, err } = yield* setup;
        world.write(PROJECT_FILES);

        const result = yield* run({}, { xcode: true, session: "valid" });

        expect(result.error).toBeUndefined();
        expect(err()).toBe(
          [
            "",
            "Detected iOS (Swift)",
            "",
            "",
            "No files to scaffold, but:",
            "  • clerk init sets up this Xcode project once it knows which Clerk application to use.",
            '  • Run `clerk apps list --json` and ask the user which application to use, or create one with `clerk apps create "<name>"`. If listing fails because you are not signed in, run `clerk auth login` first.',
            "  • Then run `clerk init --app <app_id> --json` to link it, configure the Xcode project, and register the app with Clerk.",
            "  • Full setup guide: https://clerk.com/docs/ios/getting-started/quickstart",
            "",
            "  Set up Clerk for iOS (Swift):",
            "    iOS (Swift) requires API keys — set them up manually:",
            "    clerk init --app <app_id> --json",
          ].join("\n"),
        );
        expect(commandLines(result.spawned)).toEqual([]);
        expect(result.stage).toBe("done");
      }),
  );
});
