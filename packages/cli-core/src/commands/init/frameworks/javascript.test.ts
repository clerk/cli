import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  commandLines,
  type InitScenario,
  makeInitWorld,
  runInit,
} from "../../../test/lib/init-platform.ts";
import { failureOf } from "../../../test/lib/platform.ts";
import { PROJECT, planInProject, runInProject } from "../../../test/lib/scaffold-platform.ts";
import { captureLog } from "../../../test/lib/effect.ts";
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
const scaffold = (ctx: ProjectContext, files: Record<string, string> = {}) =>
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

it("matches only the vite framework", () => {
  const ctx = makeCtx();
  expect(javascriptVite.matches(ctx)).toBe(true);
  expect(javascriptVite.matches({ ...ctx, framework: { ...ctx.framework, dep: "react" } })).toBe(
    false,
  );
});

it.effect("replaces a TypeScript entry with the Clerk JS initialization", () =>
  Effect.gen(function* () {
    expect(
      yield* scaffold(makeCtx(), {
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
  }),
);

it.effect("replaces a JavaScript entry without the element casts", () =>
  Effect.gen(function* () {
    expect(
      yield* scaffold(makeCtx({ typescript: false }), { "src/main.js": `import "./style.css";\n` }),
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
  }),
);

it.effect("finds a root main.ts when srcDir is false", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ srcDir: false }), {
      "main.ts": `import "./style.css";\n`,
    });

    expect(plan.actions.map((a) => a.path)).toEqual(["main.ts"]);
  }),
);

it.effect("skips an entry that already uses Clerk JS", () =>
  Effect.gen(function* () {
    expect(
      yield* scaffold(makeCtx(), { "src/main.ts": `import { Clerk } from "@clerk/clerk-js";\n` }),
    ).toEqual({
      actions: [{ type: "skip", path: "src/main.ts", skipReason: "Already has Clerk JS" }],
      postInstructions: [ENV_STEP],
    });
  }),
);

it.effect("tells the user to initialize Clerk when there is no entry", () =>
  Effect.gen(function* () {
    expect(yield* scaffold(makeCtx())).toEqual({
      actions: [],
      postInstructions: [
        "Initialize Clerk in your entry file (e.g., src/main.ts). See: https://clerk.com/docs/js-frontend/getting-started/quickstart",
        ENV_STEP,
      ],
    });
  }),
);

it.effect("an entry file that can't be read fails the plan with the file's error", () =>
  Effect.gen(function* () {
    const exit = yield* runInProject(
      javascriptVite.scaffold(makeCtx()),
      { "src/main.ts": `import "./style.css";\n` },
      { unreadable: ["src/main.ts"] },
    );

    expect(failureOf(exit)).toMatchObject({
      _tag: "ProjectFileError",
      path: `${PROJECT}/src/main.ts`,
    });
  }),
);

// `clerk init` in a plain JavaScript (Vite) project held in memory, over the
// real service graph.
describe("clerk init in an in-memory JavaScript (Vite) project", () => {
  const PACKAGE_JSON = JSON.stringify({ name: "web", dependencies: { vite: "6.0.0" } });
  const ENTRY = `import "./style.css";\n`;
  const DETECTED = [
    "",
    "Detected JavaScript",
    "",
    "Installing @clerk/clerk-js for JavaScript...",
    "",
  ];

  /** A fresh in-memory project to run `clerk init` in, with `log.*` output captured. */
  const setup = Effect.gen(function* () {
    const captured = yield* captureLog;
    const world = makeInitWorld();
    return {
      captured,
      world,
      run: (options: InitOptions = {}, scenario: InitScenario = {}) =>
        runInit(world, options, { mode: "agent", onPath: ["npm"], ...scenario }),
      err: () => Bun.stripANSI(captured.err),
    };
  });

  it.effect("an agent's run replaces the entry with the Clerk JS initialization", () =>
    Effect.gen(function* () {
      const { captured, world, run, err } = yield* setup;
      world.write({
        "package.json": PACKAGE_JSON,
        "tsconfig.json": "{}",
        "src/main.ts": ENTRY,
      });

      const result = yield* run();

      expect(result.error).toBeUndefined();
      expect(world.read("src/main.ts")).toBe(clerkEntry(" as HTMLDivElement"));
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
      expect(commandLines(result.spawned)).toEqual([
        "npm install --ignore-scripts @clerk/clerk-js",
      ]);
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("an entry that already uses Clerk JS is left alone", () =>
    Effect.gen(function* () {
      const { world, run } = yield* setup;
      const entry = `import { Clerk } from "@clerk/clerk-js";\n`;
      world.write({
        "package.json": PACKAGE_JSON,
        "tsconfig.json": "{}",
        "src/main.ts": entry,
      });

      const result = yield* run();

      expect(result.error).toBeUndefined();
      expect(world.read("src/main.ts")).toBe(entry);
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("an entry file that can't be read fails at the scaffold stage", () =>
    Effect.gen(function* () {
      const { world, run, err } = yield* setup;
      world.write({ "package.json": PACKAGE_JSON, "src/main.js": ENTRY });
      const entry = `${PROJECT}/src/main.js`;

      const result = yield* run({}, { unreadable: [entry] });

      expect(result.error).toEqual({
        kind: "unexpected",
        message: `PermissionDenied: FileSystem.readFileString (${entry})`,
      });
      expect(err()).toBe(DETECTED.slice(0, -1).join("\n"));
      expect(result.stage).toBe("scaffold");
    }),
  );
});
