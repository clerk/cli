import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { ERROR_CODE, EXIT_CODE } from "../../../startup/errors.ts";
import {
  commandLines,
  type InitScenario,
  makeInitWorld,
  runInit,
} from "../../../test/lib/init-platform.ts";
import { failureOf } from "../../../test/lib/platform.ts";
import {
  findAction,
  PROJECT,
  planInProject,
  runInProject,
} from "../../../test/lib/scaffold-platform.ts";
import { captureLog } from "../../../test/lib/effect.ts";
import type { InitOptions } from "../init.ts";
import { reactVite } from "./react.ts";
import type { ProjectContext } from "./types.ts";

const STRICT_MODE_ENTRY = `import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import App from "./App";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`;

function makeCtx(overrides?: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: PROJECT,
    framework: {
      dep: "react",
      name: "React",
      sdk: "@clerk/react",
      envVar: "VITE_CLERK_PUBLISHABLE_KEY",
      envFile: ".env.local" as const,
    },
    typescript: true,
    srcDir: true,
    packageManager: "npm",
    existingClerk: false,
    deps: {},
    envFile: ".env",
    ...overrides,
  };
}

/** The plan for `ctx` over a project holding `files`. */
const plan = (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(reactVite.scaffold(ctx), files);

it.effect("wraps inside StrictMode when present", () =>
  Effect.gen(function* () {
    const { actions } = yield* plan(makeCtx(), {
      "src/main.tsx": `import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`,
    });

    const entry = findAction(actions, "src/main.tsx");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain("ClerkProvider");
      expect(entry.content).toContain("@clerk/react");
      expect(entry.content).toContain('afterSignOutUrl="/"');
      expect(entry.content).toContain("</ClerkProvider>");
      expect(entry.content).toContain("StrictMode");
    }
  }),
);

it.effect("plans exactly one entry modify and the env reminder", () =>
  Effect.gen(function* () {
    expect(yield* plan(makeCtx(), { "src/main.tsx": STRICT_MODE_ENTRY })).toEqual({
      actions: [
        {
          path: "src/main.tsx",
          type: "modify",
          content: [
            'import { ClerkProvider } from "@clerk/react";',
            'import { StrictMode } from "react";',
            'import ReactDOM from "react-dom/client";',
            'import App from "./App";',
            "",
            'ReactDOM.createRoot(document.getElementById("root")!).render(',
            "  <StrictMode>",
            '    <ClerkProvider afterSignOutUrl="/">',
            "<App />",
            "</ClerkProvider>",
            "  </StrictMode>,",
            ");",
            "",
          ].join("\n"),
          description: "Add ClerkProvider import and wrap app root",
        },
      ],
      postInstructions: [
        "Ensure VITE_CLERK_PUBLISHABLE_KEY is set in your .env (pulled via `clerk env pull`)",
      ],
    });
  }),
);

it.effect("wraps App when no StrictMode present", () =>
  Effect.gen(function* () {
    const { actions } = yield* plan(makeCtx(), {
      "src/main.tsx": `import ReactDOM from "react-dom/client";
import App from "./App";

ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
`,
    });

    const entry = findAction(actions, "src/main.tsx");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain('<ClerkProvider afterSignOutUrl="/">');
      expect(entry.content).toContain("<App />");
      expect(entry.content).not.toContain("StrictMode");
    }
  }),
);

it.effect("skips when entry already has ClerkProvider", () =>
  Effect.gen(function* () {
    const { actions } = yield* plan(makeCtx(), {
      "src/main.tsx": `import { ClerkProvider } from "@clerk/react";
import App from "./App";
ReactDOM.createRoot(document.getElementById("root")!).render(
  <ClerkProvider><App /></ClerkProvider>
);
`,
    });

    expect(findAction(actions, "src/main.tsx")).toMatchObject({
      type: "skip",
      skipReason: "Already has ClerkProvider",
    });
  }),
);

it.effect("returns empty actions with post-instruction when no entry file found", () =>
  Effect.gen(function* () {
    const { actions, postInstructions } = yield* plan(makeCtx());

    expect(actions).toHaveLength(0);
    expect(postInstructions.some((i) => i.includes("ClerkProvider"))).toBe(true);
    expect(postInstructions.some((i) => i.includes("@clerk/react"))).toBe(true);
  }),
);

it.effect("an entry file that can't be read fails the plan with the file's error", () =>
  Effect.gen(function* () {
    const exit = yield* runInProject(
      reactVite.scaffold(makeCtx()),
      { "src/main.tsx": STRICT_MODE_ENTRY },
      { unreadable: ["src/main.tsx"] },
    );

    expect(failureOf(exit)).toMatchObject({
      _tag: "ProjectFileError",
      path: `${PROJECT}/src/main.tsx`,
    });
  }),
);

it.effect("uses .jsx extension when typescript is false", () =>
  Effect.gen(function* () {
    const { actions } = yield* plan(makeCtx({ typescript: false }), {
      "src/main.jsx": `import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";

ReactDOM.createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`,
    });

    const entry = findAction(actions, "src/main.jsx");
    expect(entry.type).toBe("modify");
  }),
);

it.effect("finds root main.tsx when srcDir is false", () =>
  Effect.gen(function* () {
    const { actions } = yield* plan(makeCtx({ srcDir: false }), {
      "main.tsx": `import ReactDOM from "react-dom/client";
import App from "./App";

ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
`,
    });

    const entry = findAction(actions, "main.tsx");
    expect(entry.type).toBe("modify");
  }),
);

it.effect("adds auth header in entry during bootstrap with Tailwind", () =>
  Effect.gen(function* () {
    const { actions } = yield* plan(
      makeCtx({ isBootstrap: true, deps: { tailwindcss: "4.0.0" } }),
      {
        "src/main.tsx": STRICT_MODE_ENTRY,
      },
    );
    const entry = findAction(actions, "src/main.tsx");

    expect(entry.type).toBe("modify");
    if (entry.type !== "modify") throw new Error("Expected modify action");

    expect(entry.content).toContain('<Show when="signed-out">');
    expect(entry.content).toContain("<SignInButton />");
    expect(entry.content).toContain("<SignUpButton />");
    expect(entry.content).toContain('<Show when="signed-in">');
    expect(entry.content).toContain("<UserButton />");
    expect(entry.content).toContain(
      'className="flex h-16 items-center justify-end gap-4 border-b px-4"',
    );
    expect(entry.description).toContain("auth header");
  }),
);

it.effect("does not add auth header for non-bootstrap init", () =>
  Effect.gen(function* () {
    const { actions } = yield* plan(makeCtx(), { "src/main.tsx": STRICT_MODE_ENTRY });
    const entry = findAction(actions, "src/main.tsx");

    expect(entry.type).toBe("modify");
    if (entry.type !== "modify") throw new Error("Expected modify action");

    expect(entry.content).toContain("ClerkProvider");
    expect(entry.content).not.toContain("<Show");
    expect(entry.content).not.toContain("<SignInButton");
    expect(entry.content).not.toContain("<UserButton");
  }),
);

it.effect("uses plain styles for auth header when no Tailwind", () =>
  Effect.gen(function* () {
    const { actions } = yield* plan(makeCtx({ isBootstrap: true, deps: {} }), {
      "src/main.tsx": STRICT_MODE_ENTRY,
    });
    const entry = findAction(actions, "src/main.tsx");

    expect(entry.type).toBe("modify");
    if (entry.type !== "modify") throw new Error("Expected modify action");

    expect(entry.content).toContain("style={{");
    expect(entry.content).toContain("justifyContent");
    expect(entry.content).not.toContain('className="flex');
  }),
);

it.effect("includes env var post-instruction", () =>
  Effect.gen(function* () {
    const { postInstructions } = yield* plan(makeCtx(), {
      "src/main.tsx": `import ReactDOM from "react-dom/client";
import App from "./App";
ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
`,
    });

    expect(postInstructions.some((i) => i.includes("VITE_CLERK_PUBLISHABLE_KEY"))).toBe(true);
  }),
);

// `clerk init` in a React project held in memory, over the real service graph.
describe("clerk init in an in-memory React project", () => {
  const PACKAGE_JSON = JSON.stringify({
    name: "web",
    dependencies: { react: "19.0.0", vite: "6.0.0" },
  });
  const ENV_STEP =
    "Ensure VITE_CLERK_PUBLISHABLE_KEY is set in your .env.local (pulled via `clerk env pull`)";
  const DETECTED = ["", "Detected React", "", "Installing @clerk/react for React...", ""];
  const MANUAL_KEY_STEPS = [
    "",
    "  Set up Clerk for React:",
    "    React requires API keys — set them up manually:",
    "    clerk init --app <app_id>",
    "    clerk env pull",
    "",
    "No package runner found on PATH (looked for bunx, npx, pnpm, yarn). Install one and run `npx skills add <source>` manually.",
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

  it.effect("an agent's run wraps the entry in ClerkProvider and prints the manual key steps", () =>
    Effect.gen(function* () {
      const { captured, world, run, err } = yield* setup;
      world.write({
        "package.json": PACKAGE_JSON,
        "tsconfig.json": "{}",
        "src/main.tsx": STRICT_MODE_ENTRY,
      });

      const result = yield* run();

      expect(result.error).toBeUndefined();
      const plan = yield* planInProject(reactVite.scaffold(makeCtx({ envFile: ".env.local" })), {
        "src/main.tsx": STRICT_MODE_ENTRY,
      });
      expect(world.read("src/main.tsx")).toBe(
        plan.actions[0]?.type === "modify" ? plan.actions[0].content : undefined,
      );
      expect(captured.out).toBe("");
      expect(err()).toBe(
        [
          ...DETECTED,
          "clerk init will make the following changes:",
          "",
          "  MODIFY  src/main.tsx — Add ClerkProvider import and wrap app root",
          "",
          "  After scaffolding, you'll need to:",
          `  • ${ENV_STEP}`,
          "",
          "",
          "✓ Clerk has been set up in your project",
          "",
          "  ~ src/main.tsx",
          "",
          ...MANUAL_KEY_STEPS,
        ].join("\n"),
      );
      expect(commandLines(result.spawned)).toEqual(["npm install --ignore-scripts @clerk/react"]);
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("an entry that already has ClerkProvider is left alone", () =>
    Effect.gen(function* () {
      const { world, run, err } = yield* setup;
      const entry = 'import { ClerkProvider } from "@clerk/react";\n';
      world.write({
        "package.json": PACKAGE_JSON,
        "tsconfig.json": "{}",
        "src/main.tsx": entry,
      });

      const result = yield* run();

      expect(result.error).toBeUndefined();
      expect(world.read("src/main.tsx")).toBe(entry);
      expect(err()).toBe(
        [...DETECTED, "No files to scaffold, but:", `  • ${ENV_STEP}`, ...MANUAL_KEY_STEPS].join(
          "\n",
        ),
      );
      expect(commandLines(result.spawned)).toEqual(["npm install --ignore-scripts @clerk/react"]);
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("a project without an entry file is told to add ClerkProvider itself", () =>
    Effect.gen(function* () {
      const { world, run, err } = yield* setup;
      world.write({ "package.json": PACKAGE_JSON });

      const result = yield* run();

      expect(result.error).toBeUndefined();
      expect(err()).toBe(
        [
          ...DETECTED,
          "No files to scaffold, but:",
          "  • Wrap your app root with <ClerkProvider> from @clerk/react in your entry file (e.g., main.tsx). See: https://clerk.com/docs/react/getting-started/quickstart",
          `  • ${ENV_STEP}`,
          ...MANUAL_KEY_STEPS,
        ].join("\n"),
      );
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("an entry file that can't be read fails at the scaffold stage", () =>
    Effect.gen(function* () {
      const { world, run, err } = yield* setup;
      world.write({ "package.json": PACKAGE_JSON, "src/main.jsx": "" });
      const entry = `${PROJECT}/src/main.jsx`;

      const result = yield* run({}, { unreadable: [entry] });

      expect(result.error).toEqual({
        kind: "unexpected",
        message: `PermissionDenied: FileSystem.readFileString (${entry})`,
      });
      expect(err()).toBe(DETECTED.slice(0, -1).join("\n"));
      expect(result.stage).toBe("scaffold");
    }),
  );

  it.effect.each([
    [{ dryRun: true }, "--dry-run isn't supported for React yet."],
    [{ json: true }, "--json isn't supported for React yet."],
  ] satisfies [InitOptions, string][])(
    "%o is a usage error before anything runs",
    ([options, message]) =>
      Effect.gen(function* () {
        const { captured, world, run } = yield* setup;
        world.write({
          "package.json": PACKAGE_JSON,
          "tsconfig.json": "{}",
          "src/main.tsx": STRICT_MODE_ENTRY,
        });

        const result = yield* run(options);

        expect(result.error).toEqual({
          kind: "cli",
          message,
          code: ERROR_CODE.USAGE_ERROR,
          exitCode: EXIT_CODE.USAGE,
        });
        expect(captured.out).toBe("");
        expect(captured.err).toBe("");
        expect(world.read("src/main.tsx")).toBe(STRICT_MODE_ENTRY);
        expect(result.stage).toBe("detect");
      }),
  );
});
