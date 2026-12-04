import { afterEach, beforeEach, describe, test, expect } from "bun:test";
import { _resetMode } from "../../../startup/mode.ts";
import {
  APP,
  commandLines,
  type InitScenario,
  type InitWorld,
  makeInitWorld,
  runInit,
} from "../../../test/lib/init-platform.ts";
import { PROJECT, planInProject } from "../../../test/lib/scaffold-platform.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
import type { InitOptions } from "../init.ts";
import { android, androidManualSteps } from "./android.ts";
import type { ProjectContext } from "./types.ts";

function makeCtx(): ProjectContext {
  return {
    cwd: "/tmp/android-app",
    framework: {
      dep: "android",
      name: "Android (Kotlin)",
      sdk: "com.clerk:clerk-android-ui",
      envVar: "CLERK_PUBLISHABLE_KEY",
      envFile: ".env" as const,
      ecosystem: "gradle" as const,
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
const scaffold = async (ctx: ProjectContext) => planInProject(android.scaffold(ctx));

test("matches only the android framework", () => {
  const ctx = makeCtx();
  expect(android.matches(ctx)).toBe(true);
  expect(android.matches({ ...ctx, framework: { ...ctx.framework, dep: "ios" } })).toBe(false);
});

test("without an application, points at the continuation that sets the module up", async () => {
  const plan = await scaffold({
    ...makeCtx(),
    nativeContinuation: "clerk init --app <app_id> --json --android-module app",
  });

  expect(plan.actions).toHaveLength(0);
  expect(plan.postInstructions[0]).toContain("once it knows which Clerk application");
  expect(plan.postInstructions.some((i) => i.includes("clerk apps list --json"))).toBe(true);
  expect(
    plan.postInstructions.some((i) =>
      i.includes("`clerk init --app <app_id> --json --android-module app`"),
    ),
  ).toBe(true);
  expect(plan.postInstructions.some((i) => i.includes("clerk env pull"))).toBe(false);
  expect(
    plan.postInstructions.some((i) => i.includes("docs/android/getting-started/quickstart")),
  ).toBe(true);
});

test("when native setup refused the layout, prints the reason and the manual quickstart steps", async () => {
  const plan = await scaffold({
    ...makeCtx(),
    envFile: ".env.local",
    nativeFallback: "the build declares product flavors.",
  });

  expect(plan.actions).toHaveLength(0);
  expect(plan.postInstructions[0]).toContain("the build declares product flavors.");
  expect(plan.postInstructions.slice(1)).toEqual(androidManualSteps(".env.local"));
  expect(plan.postInstructions.some((i) => i.includes("com.clerk:clerk-android-api"))).toBe(true);
  expect(
    plan.postInstructions.some((i) => i.includes("dashboard.clerk.com/~/native-applications")),
  ).toBe(true);
  expect(plan.postInstructions.some((i) => i.includes("Clerk.initialize"))).toBe(true);
  expect(plan.postInstructions.some((i) => i.includes("android.permission.INTERNET"))).toBe(true);
  expect(plan.postInstructions.some((i) => i.includes(".env.local"))).toBe(true);
});

// `clerk init` in an Android project held in memory, over the real service graph.
describe("clerk init in an in-memory Android project", () => {
  const captured = useCaptureLog();
  let world: InitWorld;

  beforeEach(() => {
    world = makeInitWorld();
  });

  afterEach(() => {
    _resetMode();
  });

  const PROJECT_FILES = { "app/src/main/AndroidManifest.xml": "<manifest />\n" };

  const run = async (options: InitOptions = {}, scenario: InitScenario = {}) =>
    runInit(world, options, { mode: "agent", ...scenario });
  const err = () => Bun.stripANSI(captured.err);

  test("a linked run on a layout native setup refuses writes no project files, prints the manual steps, and pulls the key", async () => {
    await world.write(PROJECT_FILES);

    const result = await run({ app: APP.application_id }, { apiKey: "ak_test" });

    expect(result.error).toBeUndefined();
    expect(await world.read("app/src/main/AndroidManifest.xml")).toBe("<manifest />\n");
    expect(await world.read(".env")).toBe("CLERK_PUBLISHABLE_KEY=pk_test_linked\n");
    // A manifest alone applies no Android application plugin, so native setup falls back to the
    // manual steps pinned above.
    const reason =
      "No Android application module was found: nothing applies com.android.application directly or through the version catalog (a convention plugin may apply it).";
    const { postInstructions } = await scaffold({ ...makeCtx(), nativeFallback: reason });
    expect(err()).toBe(
      [
        "Using API key",
        `Linked to My App in ${PROJECT}`,
        `${reason} No Android project files were changed. See https://clerk.com/docs/android/getting-started/quickstart for manual setup.`,
        "Pulling the publishable key into the env file and printing the manual steps instead.",
        "",
        "Detected Android (Kotlin)",
        "",
        "",
        "No files to scaffold, but:",
        ...postInstructions.map((step) => `  • ${step}`),
        "Environment variables written to .env",
      ].join("\n"),
    );
    expect(commandLines(result.spawned)).toEqual([]);
    expect(result.stage).toBe("done");
  });
});
