import { afterEach, beforeEach, describe, test, expect } from "bun:test";
import { _resetMode } from "../../../startup/mode.ts";
import {
  commandLines,
  type InitScenario,
  type InitWorld,
  makeInitWorld,
  runInit,
} from "../../../test/lib/init-platform.ts";
import { failureOf } from "../../../test/lib/platform.ts";
import { PROJECT, planInProject, runInProject } from "../../../test/lib/scaffold-platform.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
import type { InitOptions } from "../init.ts";
import { javascriptVite } from "./javascript.ts";
import type { ProjectContext } from "./types.ts";

function makeCtx(overrides?: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: PROJECT,
    framework: {
      dep: "vite",
      name: "JavaScript",
      sdk: "@clerk/clerk-js",
      envVar: "VITE_CLERK_PUBLISHABLE_KEY",
      envFile: ".env.local" as const,
    },
    typescript: true,
    srcDir: true,
    packageManager: "npm",
    existingClerk: false,
    deps: { vite: "^6.0.0" },
    envFile: ".env",
    ...overrides,
  };
}

/** The plan for `ctx` over a project holding `files`. */
const scaffold = async (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(javascriptVite.scaffold(ctx), files);

const ENV_STEP =
  "Ensure VITE_CLERK_PUBLISHABLE_KEY is set in your .env (pulled via `clerk env pull`)";

/** The Clerk JS entry, with `cast` after each element lookup. */
const clerkEntry = (cast: string) =>
  [
    'import { Clerk } from "@clerk/clerk-js";',
    "",
    "const publishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;",
    "",
    "if (!publishableKey) {",
    '  throw new Error("Missing VITE_CLERK_PUBLISHABLE_KEY. Add your key to .env.local.\\nRun: 1) clerk auth login  2) clerk link  3) clerk env pull — then restart the dev server.");',
    "}",
    "",
    "const clerk = new Clerk(publishableKey);",
    "await clerk.load();",
    "",
    "// Static string literals with no user input — safe to use as markup",
    "if (clerk.user) {",
    `  const div = document.getElementById("app")${cast};`,
    `  div.innerHTML = '<div id="user-button"></div>';`,
    `  clerk.mountUserButton(document.getElementById("user-button")${cast});`,
    "} else {",
    `  const div = document.getElementById("app")${cast};`,
    `  div.innerHTML = '<div id="sign-in"></div>';`,
    `  clerk.mountSignIn(document.getElementById("sign-in")${cast});`,
    "}",
    "",
  ].join("\n");

test("matches only the vite framework", () => {
  const ctx = makeCtx();
  expect(javascriptVite.matches(ctx)).toBe(true);
  expect(javascriptVite.matches({ ...ctx, framework: { ...ctx.framework, dep: "react" } })).toBe(
    false,
  );
});

test("replaces a TypeScript entry with the Clerk JS initialization", async () => {
  expect(
    await scaffold(makeCtx(), {
      "src/main.ts": `import "./style.css";\n\ndocument.querySelector("#app")!.textContent = "Hello";\n`,
    }),
  ).toEqual({
    actions: [
      {
        path: "src/main.ts",
        type: "modify",
        content: clerkEntry(" as HTMLDivElement"),
        description: "Replace with Clerk JS initialization",
      },
    ],
    postInstructions: [ENV_STEP],
  });
});

test("replaces a JavaScript entry without the element casts", async () => {
  expect(
    await scaffold(makeCtx({ typescript: false }), { "src/main.js": `import "./style.css";\n` }),
  ).toEqual({
    actions: [
      {
        path: "src/main.js",
        type: "modify",
        content: clerkEntry(""),
        description: "Replace with Clerk JS initialization",
      },
    ],
    postInstructions: [ENV_STEP],
  });
});

test("finds a root main.ts when srcDir is false", async () => {
  const plan = await scaffold(makeCtx({ srcDir: false }), { "main.ts": `import "./style.css";\n` });

  expect(plan.actions.map((a) => a.path)).toEqual(["main.ts"]);
});

test("skips an entry that already uses Clerk JS", async () => {
  expect(
    await scaffold(makeCtx(), { "src/main.ts": `import { Clerk } from "@clerk/clerk-js";\n` }),
  ).toEqual({
    actions: [{ type: "skip", path: "src/main.ts", skipReason: "Already has Clerk JS" }],
    postInstructions: [ENV_STEP],
  });
});

test("tells the user to initialize Clerk when there is no entry", async () => {
  expect(await scaffold(makeCtx())).toEqual({
    actions: [],
    postInstructions: [
      "Initialize Clerk in your entry file (e.g., src/main.ts). See: https://clerk.com/docs/js-frontend/getting-started/quickstart",
      ENV_STEP,
    ],
  });
});

test("an entry file that can't be read fails the plan with the file's error", async () => {
  const exit = await runInProject(
    javascriptVite.scaffold(makeCtx()),
    { "src/main.ts": `import "./style.css";\n` },
    { unreadable: ["src/main.ts"] },
  );

  expect(failureOf(exit)).toMatchObject({
    _tag: "ProjectFileError",
    path: `${PROJECT}/src/main.ts`,
  });
});

// `clerk init` in a plain JavaScript (Vite) project held in memory, over the
// real service graph.
describe("clerk init in an in-memory JavaScript (Vite) project", () => {
  const captured = useCaptureLog();
  let world: InitWorld;

  beforeEach(() => {
    world = makeInitWorld();
  });

  afterEach(() => {
    _resetMode();
  });

  const PACKAGE_JSON = JSON.stringify({ name: "web", dependencies: { vite: "6.0.0" } });
  const ENTRY = `import "./style.css";\n`;
  const DETECTED = [
    "",
    "Detected JavaScript",
    "",
    "Installing @clerk/clerk-js for JavaScript...",
    "",
  ];

  const run = async (options: InitOptions = {}, scenario: InitScenario = {}) =>
    runInit(world, options, { mode: "agent", onPath: ["npm"], ...scenario });
  const err = () => Bun.stripANSI(captured.err);

  test("an agent's run replaces the entry with the Clerk JS initialization", async () => {
    await world.write({
      "package.json": PACKAGE_JSON,
      "tsconfig.json": "{}",
      "src/main.ts": ENTRY,
    });

    const result = await run();

    expect(result.error).toBeUndefined();
    expect(await world.read("src/main.ts")).toBe(clerkEntry(" as HTMLDivElement"));
    expect(captured.out).toBe("");
    expect(err()).toBe(
      [
        ...DETECTED,
        "clerk init will make the following changes:",
        "",
        "  MODIFY  src/main.ts — Replace with Clerk JS initialization",
        "",
        "  After scaffolding, you'll need to:",
        "  • Ensure VITE_CLERK_PUBLISHABLE_KEY is set in your .env.local (pulled via `clerk env pull`)",
        "",
        "",
        "✓ Clerk has been set up in your project",
        "",
        "  ~ src/main.ts",
        "",
        "",
        "  Set up Clerk for JavaScript:",
        "    JavaScript requires API keys — set them up manually:",
        "    clerk init --app <app_id>",
        "    clerk env pull",
        "",
        "No package runner found on PATH (looked for bunx, npx, pnpm, yarn). Install one and run `npx skills add <source>` manually.",
      ].join("\n"),
    );
    expect(commandLines(result.spawned)).toEqual(["npm install --ignore-scripts @clerk/clerk-js"]);
    expect(result.stage).toBe("done");
  });

  test("an entry that already uses Clerk JS is left alone", async () => {
    const entry = `import { Clerk } from "@clerk/clerk-js";\n`;
    await world.write({
      "package.json": PACKAGE_JSON,
      "tsconfig.json": "{}",
      "src/main.ts": entry,
    });

    const result = await run();

    expect(result.error).toBeUndefined();
    expect(await world.read("src/main.ts")).toBe(entry);
    expect(result.stage).toBe("done");
  });

  test("an entry file that can't be read fails at the scaffold stage", async () => {
    await world.write({ "package.json": PACKAGE_JSON, "src/main.js": ENTRY });
    const entry = `${PROJECT}/src/main.js`;

    const result = await run({}, { unreadable: [entry] });

    expect(result.error).toEqual({
      kind: "unexpected",
      message: `PermissionDenied: FileSystem.readFileString (${entry})`,
    });
    expect(err()).toBe(DETECTED.slice(0, -1).join("\n"));
    expect(result.stage).toBe("scaffold");
  });
});
