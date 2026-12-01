import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  APP,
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
import { express } from "./express.ts";
import type { FileAction, ProjectContext } from "./types.ts";

function makeCtx(overrides?: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: PROJECT,
    framework: {
      dep: "express",
      name: "Express",
      sdk: "@clerk/express",
      envVar: "CLERK_PUBLISHABLE_KEY",
      envFile: ".env.local" as const,
    },
    typescript: true,
    srcDir: false,
    packageManager: "npm",
    existingClerk: false,
    deps: { express: "^5.0.0" },
    envFile: ".env",
    ...overrides,
  };
}

/** The plan for `ctx` over a project holding `files`. */
const scaffold = (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(express.scaffold(ctx), files);

const ESM_SERVER = `import express from "express";

const app = express();
const PORT = 3000;

app.get("/", (req, res) => {
  res.send("Hello");
});

app.listen(PORT, () => {
  console.log(\`Listening on \${PORT}\`);
});
`;

const CJS_SERVER = `const express = require("express");

const app = express();

app.listen(3000);
`;

const ENV_STEP = (entry: string) =>
  `Ensure CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY are set in your .env (pulled via \`clerk env pull\`), and load them before Clerk imports — e.g. \`node --env-file=.env ${entry}\``;
const PROTECT_STEP =
  "Protect routes with `getAuth()` and `clerkClient`: https://clerk.com/docs/expressjs/getting-started/quickstart";
const TSCONFIG_STEP =
  "Make sure `types/globals.d.ts` is covered by your tsconfig `include` — otherwise the `req.auth` type augmentation won't apply";
const TYPES_ACTION = {
  type: "create",
  path: "types/globals.d.ts",
  content: '/// <reference types="@clerk/express/env" />\n',
  description: "Add @clerk/express request type augmentation",
} satisfies FileAction;

it.effect("plans the ESM entry wiring, the types reference, and the setup steps", () =>
  Effect.gen(function* () {
    expect(yield* scaffold(makeCtx(), { "index.ts": ESM_SERVER })).toEqual({
      actions: [
        {
          path: "index.ts",
          type: "modify",
          content: [
            'import { clerkMiddleware } from "@clerk/express";',
            'import express from "express";',
            "",
            "const app = express();",
            "app.use(clerkMiddleware());",
            "const PORT = 3000;",
            "",
            'app.get("/", (req, res) => {',
            '  res.send("Hello");',
            "});",
            "",
            "app.listen(PORT, () => {",
            "  console.log(`Listening on ${PORT}`);",
            "});",
            "",
          ].join("\n"),
          description: "Add clerkMiddleware() to Express app",
        },
        TYPES_ACTION,
      ],
      postInstructions: [ENV_STEP("index.ts"), PROTECT_STEP, TSCONFIG_STEP],
    });
  }),
);

it.effect("plans the CommonJS entry wiring with a require beside the attach", () =>
  Effect.gen(function* () {
    expect(yield* scaffold(makeCtx({ typescript: false }), { "index.js": CJS_SERVER })).toEqual({
      actions: [
        {
          path: "index.js",
          type: "modify",
          content: [
            'const express = require("express");',
            "",
            "const app = express();",
            'const { clerkMiddleware } = require("@clerk/express");',
            "app.use(clerkMiddleware());",
            "",
            "app.listen(3000);",
            "",
          ].join("\n"),
          description: "Add clerkMiddleware() to Express app",
        },
      ],
      postInstructions: [ENV_STEP("index.js"), PROTECT_STEP],
    });
  }),
);

it.effect("plans only the types reference and the manual wiring without an entry", () =>
  Effect.gen(function* () {
    expect(yield* scaffold(makeCtx())).toEqual({
      actions: [TYPES_ACTION],
      postInstructions: [
        "Add `app.use(clerkMiddleware())` from @clerk/express to your server entry file. See: https://clerk.com/docs/expressjs/getting-started/quickstart",
        ENV_STEP("index.js"),
        PROTECT_STEP,
        TSCONFIG_STEP,
      ],
    });
  }),
);

it.effect("adds clerkMiddleware() after app creation in index.ts", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "index.ts": ESM_SERVER });

    const entry = findAction(plan.actions, "index.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toMatch(/import \{\s*clerkMiddleware\s*\} from "@clerk\/express"/);
      expect(entry.content).toContain("app.use(clerkMiddleware());");
      // Middleware attaches right after creation, before any routes
      const middlewareIdx = entry.content.indexOf("app.use(clerkMiddleware())");
      const routeIdx = entry.content.indexOf('app.get("/"');
      expect(middlewareIdx).toBeLessThan(routeIdx);
    }
  }),
);

it.effect("finds the entry under src/", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "src/server.ts": ESM_SERVER });

    expect(findAction(plan.actions, "src/server.ts").type).toBe("modify");
  }),
);

it.effect("prefers the package.json main entry", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ typescript: false }), {
      "package.json": JSON.stringify({ main: "custom-entry.js" }),
      "custom-entry.js": ESM_SERVER,
      "index.js": ESM_SERVER,
    });

    expect(findAction(plan.actions, "custom-entry.js").type).toBe("modify");
  }),
);

it.effect("ignores a package.json main pointing at build output", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ typescript: false }), {
      "package.json": JSON.stringify({ main: "dist/index.js" }),
      "dist/index.js": ESM_SERVER,
      "index.js": ESM_SERVER,
    });

    expect(findAction(plan.actions, "index.js").type).toBe("modify");
    expect(plan.actions.some((a) => a.path === "dist/index.js")).toBe(false);
  }),
);

it.effect("uses require() style for CommonJS files", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ typescript: false }), {
      "index.js": `const express = require("express");

const app = express();

app.listen(3000);
`,
    });

    const entry = findAction(plan.actions, "index.js");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain('const { clerkMiddleware } = require("@clerk/express");');
      expect(entry.content).not.toContain("import {");
      expect(entry.content).toContain("app.use(clerkMiddleware());");
    }
  }),
);

it.effect("handles the inline-require creation form", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ typescript: false }), {
      "index.js": `const app = require("express")();

app.listen(3000);
`,
    });

    const entry = findAction(plan.actions, "index.js");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain('const { clerkMiddleware } = require("@clerk/express");');
      expect(entry.content).toContain("app.use(clerkMiddleware());");
    }
  }),
);

it.effect("ignores a commented-out app creation and attaches to the real one", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `import express from "express";

// Previously: const app = express();
const server = express();

server.get("/", (req, res) => res.send("hi"));
server.listen(3000);
`,
    });

    const entry = findAction(plan.actions, "index.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain("server.use(clerkMiddleware());");
      expect(entry.content).not.toContain("app.use(clerkMiddleware());");
      // Attaches after the real creation statement, not after the comment
      const attachIdx = entry.content.indexOf("server.use(clerkMiddleware())");
      const creationIdx = entry.content.indexOf("const server = express();");
      expect(attachIdx).toBeGreaterThan(creationIdx);
    }
  }),
);

it.effect("wires the app when an earlier line has an unpaired quote", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `import express from "express";

const strip = (s: string) => s.replace(/"/g, "");

const app = express();

app.listen(3000);
`,
    });

    const entry = findAction(plan.actions, "index.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain("app.use(clerkMiddleware());");
    }
  }),
);

it.effect("ignores an app creation that only appears inside a string literal", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `const example = "const app = express();";
console.log(example);
`,
    });

    expect(findAction(plan.actions, "index.ts").type).toBe("skip");
  }),
);

it.effect("scaffolds when the entry imports an unrelated @clerk package", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `import { verifyToken } from "@clerk/backend";
import express from "express";

const app = express();

app.listen(3000);
`,
    });

    const entry = findAction(plan.actions, "index.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain("app.use(clerkMiddleware());");
    }
  }),
);

it.effect("matches a type-annotated creation statement", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `import express, { type Express } from "express";

const app: Express = express();

app.listen(3000);
`,
    });

    const entry = findAction(plan.actions, "index.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain("app.use(clerkMiddleware());");
    }
  }),
);

it.effect("adds the ESM import with the codebase's brace spacing", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "index.ts": ESM_SERVER });

    const entry = findAction(plan.actions, "index.ts");
    if (entry.type === "modify") {
      expect(entry.content).toContain('import { clerkMiddleware } from "@clerk/express"');
    }
  }),
);

it.effect("prints the wiring post-instruction when no creation call is found", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "index.ts": `console.log("not a server");\n` });

    expect(plan.postInstructions.some((i) => i.includes("app.use(clerkMiddleware())"))).toBe(true);
  }),
);

it.effect("omits the wiring post-instruction when the entry is already scaffolded", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `import { clerkMiddleware } from "@clerk/express";
import express from "express";
const app = express();
app.use(clerkMiddleware());
`,
    });

    expect(plan.postInstructions.some((i) => i.includes("server entry file"))).toBe(false);
  }),
);

it.effect("skips when the entry already uses @clerk/express", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `import { clerkMiddleware } from "@clerk/express";
import express from "express";
const app = express();
app.use(clerkMiddleware());
`,
    });

    expect(findAction(plan.actions, "index.ts")).toMatchObject({ type: "skip" });
  }),
);

it.effect("skips with reason when no express() creation is found", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "index.ts": `console.log("not a server");\n` });

    const entry = findAction(plan.actions, "index.ts");
    expect(entry.type).toBe("skip");
    if (entry.type === "skip") {
      expect(entry.skipReason).toContain("express");
    }
  }),
);

it.effect("creates types/globals.d.ts for TypeScript projects", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "index.ts": ESM_SERVER });

    const types = findAction(plan.actions, "types/globals.d.ts");
    expect(types.type).toBe("create");
    if (types.type === "create") {
      expect(types.content).toContain('<reference types="@clerk/express/env" />');
    }
  }),
);

it.effect("skips the types file when it already exists", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": ESM_SERVER,
      "types/globals.d.ts": "// existing\n",
    });

    expect(findAction(plan.actions, "types/globals.d.ts").type).toBe("skip");
  }),
);

it.effect("does not create the types file for JavaScript projects", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ typescript: false }), { "index.js": ESM_SERVER });

    expect(plan.actions.some((a) => a.path === "types/globals.d.ts")).toBe(false);
  }),
);

it.effect("prints post-instruction when no entry file exists", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx());

    expect(plan.postInstructions.some((i) => i.includes("clerkMiddleware"))).toBe(true);
  }),
);

it.effect("includes env and route-protection post-instructions", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "index.ts": ESM_SERVER });

    expect(plan.postInstructions.some((i) => i.includes("CLERK_SECRET_KEY"))).toBe(true);
    expect(plan.postInstructions.some((i) => i.includes("--env-file"))).toBe(true);
    expect(plan.postInstructions.some((i) => i.includes("getAuth"))).toBe(true);
  }),
);

// Grouping every `src/` candidate ahead of every root candidate let an
// unrelated module outrank the project's real entry, so the middleware landed
// in a file that never runs.
it.effect("prefers a root index.js over an unrelated src/app.ts", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ typescript: false }), {
      "src/app.ts": "export const helper = 1;\n",
      "index.js": ESM_SERVER,
    });

    expect(findAction(plan.actions, "index.js").type).toBe("modify");
    expect(plan.actions.some((a) => a.path === "src/app.ts")).toBe(false);
  }),
);

it.effect("names the resolved entry file in the --env-file example", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "src/server.ts": ESM_SERVER });

    const envInstruction = plan.postInstructions.find((i) => i.includes("--env-file"))!;
    expect(envInstruction).toContain("src/server.ts");
    expect(envInstruction).not.toContain("index.js");
  }),
);

// The reference file is inert unless tsconfig actually loads it, and the
// failure is silent — `req.auth` just stops type-checking.
it.effect("warns that the types file must be covered by tsconfig include", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "index.ts": ESM_SERVER });

    expect(plan.postInstructions.some((i) => i.includes("tsconfig `include`"))).toBe(true);
  }),
);

it.effect("does not warn about tsconfig include for JavaScript projects", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ typescript: false }), { "index.js": ESM_SERVER });

    expect(plan.postInstructions.some((i) => i.includes("tsconfig `include`"))).toBe(false);
  }),
);

it.effect("an entry file that can't be read fails the plan with the file's error", () =>
  Effect.gen(function* () {
    const exit = yield* runInProject(
      express.scaffold(makeCtx()),
      { "index.ts": ESM_SERVER },
      { unreadable: ["index.ts"] },
    );

    expect(failureOf(exit)).toMatchObject({
      _tag: "ProjectFileError",
      path: `${PROJECT}/index.ts`,
    });
  }),
);

it.effect("a package.json that can't be read falls back to the conventional entries", () =>
  Effect.gen(function* () {
    const { actions } = yield* planInProject(
      express.scaffold(makeCtx({ typescript: false })),
      { "package.json": JSON.stringify({ main: "custom-entry.js" }), "index.js": ESM_SERVER },
      { unreadable: ["package.json"] },
    );

    expect(actions.map((a) => a.path)).toEqual(["index.js"]);
  }),
);

it.effect("a package.json main that isn't a string falls back to the conventional entries", () =>
  Effect.gen(function* () {
    const { actions } = yield* scaffold(makeCtx({ typescript: false }), {
      "package.json": JSON.stringify({ main: 1 }),
      "index.js": ESM_SERVER,
    });

    expect(actions.map((a) => a.path)).toEqual(["index.js"]);
  }),
);

// `clerk init` in an Express project held in memory, over the real service graph.
describe("clerk init in an in-memory Express project", () => {
  const PACKAGE_JSON = JSON.stringify({ name: "api", dependencies: { express: "5.0.0" } });
  const DETECTED = ["", "Detected Express", "", "Installing @clerk/express for Express...", ""];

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

  it.effect("an agent's run wires the entry and adds the types reference", () =>
    Effect.gen(function* () {
      const { captured, world, run, err } = yield* setup;
      world.write({
        "package.json": PACKAGE_JSON,
        "tsconfig.json": "{}",
        "index.ts": ESM_SERVER,
      });

      const result = yield* run();

      expect(result.error).toBeUndefined();
      const plan = yield* planInProject(express.scaffold(makeCtx({ envFile: ".env.local" })), {
        "index.ts": ESM_SERVER,
      });
      expect(world.read("index.ts")).toBe(
        plan.actions[0]?.type === "modify" ? plan.actions[0].content : undefined,
      );
      expect(world.read("types/globals.d.ts")).toBe(
        '/// <reference types="@clerk/express/env" />\n',
      );
      expect(captured.out).toBe("");
      expect(err()).toBe(
        [
          ...DETECTED,
          "clerk init will make the following changes:",
          "",
          "  MODIFY  index.ts — Add clerkMiddleware() to Express app",
          "  CREATE  types/globals.d.ts",
          "",
          "  After scaffolding, you'll need to:",
          "  • Ensure CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY are set in your .env.local (pulled via `clerk env pull`), and load them before Clerk imports — e.g. `node --env-file=.env.local index.ts`",
          `  • ${PROTECT_STEP}`,
          `  • ${TSCONFIG_STEP}`,
          "",
          "",
          "✓ Clerk has been set up in your project",
          "",
          "  ~ index.ts",
          "  + types/globals.d.ts",
          "",
          "",
          "  Set up Clerk for Express:",
          "    Express requires API keys — set them up manually:",
          "    clerk init --app <app_id>",
          "    clerk env pull",
          "",
          "No package runner found on PATH (looked for bunx, npx, pnpm, yarn). Install one and run `npx skills add <source>` manually.",
        ].join("\n"),
      );
      expect(commandLines(result.spawned)).toEqual(["npm install --ignore-scripts @clerk/express"]);
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("a linked run pulls the keys into the env file", () =>
    Effect.gen(function* () {
      const { world, run } = yield* setup;
      world.write({ "package.json": PACKAGE_JSON, "index.js": CJS_SERVER });

      const result = yield* run({ app: APP.application_id }, { apiKey: "ak_test" });

      expect(result.error).toBeUndefined();
      expect(world.read("index.js")).toContain("app.use(clerkMiddleware());");
      expect(world.read(".env.local")).toBe(
        "CLERK_PUBLISHABLE_KEY=pk_test_linked\nCLERK_SECRET_KEY=sk_test_linked\n",
      );
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("an entry file that can't be read fails at the scaffold stage", () =>
    Effect.gen(function* () {
      const { world, run, err } = yield* setup;
      world.write({ "package.json": PACKAGE_JSON, "index.js": CJS_SERVER });
      const entry = `${PROJECT}/index.js`;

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
