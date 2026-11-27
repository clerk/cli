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
import { failureOf } from "../../../test/lib/platform.ts";
import {
  findAction,
  PROJECT,
  planInProject,
  runInProject,
} from "../../../test/lib/scaffold-platform.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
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
const scaffold = async (ctx: ProjectContext, files: Record<string, string> = {}) =>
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

test("plans the ESM entry wiring, the types reference, and the setup steps", async () => {
  expect(await scaffold(makeCtx(), { "index.ts": ESM_SERVER })).toEqual({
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
});

test("plans the CommonJS entry wiring with a require beside the attach", async () => {
  expect(await scaffold(makeCtx({ typescript: false }), { "index.js": CJS_SERVER })).toEqual({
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
});

test("plans only the types reference and the manual wiring without an entry", async () => {
  expect(await scaffold(makeCtx())).toEqual({
    actions: [TYPES_ACTION],
    postInstructions: [
      "Add `app.use(clerkMiddleware())` from @clerk/express to your server entry file. See: https://clerk.com/docs/expressjs/getting-started/quickstart",
      ENV_STEP("index.js"),
      PROTECT_STEP,
      TSCONFIG_STEP,
    ],
  });
});

test("adds clerkMiddleware() after app creation in index.ts", async () => {
  const plan = await scaffold(makeCtx(), { "index.ts": ESM_SERVER });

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
});

test("finds the entry under src/", async () => {
  const plan = await scaffold(makeCtx(), { "src/server.ts": ESM_SERVER });

  expect(findAction(plan.actions, "src/server.ts").type).toBe("modify");
});

test("prefers the package.json main entry", async () => {
  const plan = await scaffold(makeCtx({ typescript: false }), {
    "package.json": JSON.stringify({ main: "custom-entry.js" }),
    "custom-entry.js": ESM_SERVER,
    "index.js": ESM_SERVER,
  });

  expect(findAction(plan.actions, "custom-entry.js").type).toBe("modify");
});

test("ignores a package.json main pointing at build output", async () => {
  const plan = await scaffold(makeCtx({ typescript: false }), {
    "package.json": JSON.stringify({ main: "dist/index.js" }),
    "dist/index.js": ESM_SERVER,
    "index.js": ESM_SERVER,
  });

  expect(findAction(plan.actions, "index.js").type).toBe("modify");
  expect(plan.actions.some((a) => a.path === "dist/index.js")).toBe(false);
});

test("uses require() style for CommonJS files", async () => {
  const plan = await scaffold(makeCtx({ typescript: false }), {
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
});

test("handles the inline-require creation form", async () => {
  const plan = await scaffold(makeCtx({ typescript: false }), {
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
});

test("ignores a commented-out app creation and attaches to the real one", async () => {
  const plan = await scaffold(makeCtx(), {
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
});

test("wires the app when an earlier line has an unpaired quote", async () => {
  const plan = await scaffold(makeCtx(), {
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
});

test("ignores an app creation that only appears inside a string literal", async () => {
  const plan = await scaffold(makeCtx(), {
    "index.ts": `const example = "const app = express();";
console.log(example);
`,
  });

  expect(findAction(plan.actions, "index.ts").type).toBe("skip");
});

test("scaffolds when the entry imports an unrelated @clerk package", async () => {
  const plan = await scaffold(makeCtx(), {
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
});

test("matches a type-annotated creation statement", async () => {
  const plan = await scaffold(makeCtx(), {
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
});

test("adds the ESM import with the codebase's brace spacing", async () => {
  const plan = await scaffold(makeCtx(), { "index.ts": ESM_SERVER });

  const entry = findAction(plan.actions, "index.ts");
  if (entry.type === "modify") {
    expect(entry.content).toContain('import { clerkMiddleware } from "@clerk/express"');
  }
});

test("prints the wiring post-instruction when no creation call is found", async () => {
  const plan = await scaffold(makeCtx(), { "index.ts": `console.log("not a server");\n` });

  expect(plan.postInstructions.some((i) => i.includes("app.use(clerkMiddleware())"))).toBe(true);
});

test("omits the wiring post-instruction when the entry is already scaffolded", async () => {
  const plan = await scaffold(makeCtx(), {
    "index.ts": `import { clerkMiddleware } from "@clerk/express";
import express from "express";
const app = express();
app.use(clerkMiddleware());
`,
  });

  expect(plan.postInstructions.some((i) => i.includes("server entry file"))).toBe(false);
});

test("skips when the entry already uses @clerk/express", async () => {
  const plan = await scaffold(makeCtx(), {
    "index.ts": `import { clerkMiddleware } from "@clerk/express";
import express from "express";
const app = express();
app.use(clerkMiddleware());
`,
  });

  expect(findAction(plan.actions, "index.ts")).toMatchObject({ type: "skip" });
});

test("skips with reason when no express() creation is found", async () => {
  const plan = await scaffold(makeCtx(), { "index.ts": `console.log("not a server");\n` });

  const entry = findAction(plan.actions, "index.ts");
  expect(entry.type).toBe("skip");
  if (entry.type === "skip") {
    expect(entry.skipReason).toContain("express");
  }
});

test("creates types/globals.d.ts for TypeScript projects", async () => {
  const plan = await scaffold(makeCtx(), { "index.ts": ESM_SERVER });

  const types = findAction(plan.actions, "types/globals.d.ts");
  expect(types.type).toBe("create");
  if (types.type === "create") {
    expect(types.content).toContain('<reference types="@clerk/express/env" />');
  }
});

test("skips the types file when it already exists", async () => {
  const plan = await scaffold(makeCtx(), {
    "index.ts": ESM_SERVER,
    "types/globals.d.ts": "// existing\n",
  });

  expect(findAction(plan.actions, "types/globals.d.ts").type).toBe("skip");
});

test("does not create the types file for JavaScript projects", async () => {
  const plan = await scaffold(makeCtx({ typescript: false }), { "index.js": ESM_SERVER });

  expect(plan.actions.some((a) => a.path === "types/globals.d.ts")).toBe(false);
});

test("prints post-instruction when no entry file exists", async () => {
  const plan = await scaffold(makeCtx());

  expect(plan.postInstructions.some((i) => i.includes("clerkMiddleware"))).toBe(true);
});

test("includes env and route-protection post-instructions", async () => {
  const plan = await scaffold(makeCtx(), { "index.ts": ESM_SERVER });

  expect(plan.postInstructions.some((i) => i.includes("CLERK_SECRET_KEY"))).toBe(true);
  expect(plan.postInstructions.some((i) => i.includes("--env-file"))).toBe(true);
  expect(plan.postInstructions.some((i) => i.includes("getAuth"))).toBe(true);
});

// Grouping every `src/` candidate ahead of every root candidate let an
// unrelated module outrank the project's real entry, so the middleware landed
// in a file that never runs.
test("prefers a root index.js over an unrelated src/app.ts", async () => {
  const plan = await scaffold(makeCtx({ typescript: false }), {
    "src/app.ts": "export const helper = 1;\n",
    "index.js": ESM_SERVER,
  });

  expect(findAction(plan.actions, "index.js").type).toBe("modify");
  expect(plan.actions.some((a) => a.path === "src/app.ts")).toBe(false);
});

test("names the resolved entry file in the --env-file example", async () => {
  const plan = await scaffold(makeCtx(), { "src/server.ts": ESM_SERVER });

  const envInstruction = plan.postInstructions.find((i) => i.includes("--env-file"))!;
  expect(envInstruction).toContain("src/server.ts");
  expect(envInstruction).not.toContain("index.js");
});

// The reference file is inert unless tsconfig actually loads it, and the
// failure is silent — `req.auth` just stops type-checking.
test("warns that the types file must be covered by tsconfig include", async () => {
  const plan = await scaffold(makeCtx(), { "index.ts": ESM_SERVER });

  expect(plan.postInstructions.some((i) => i.includes("tsconfig `include`"))).toBe(true);
});

test("does not warn about tsconfig include for JavaScript projects", async () => {
  const plan = await scaffold(makeCtx({ typescript: false }), { "index.js": ESM_SERVER });

  expect(plan.postInstructions.some((i) => i.includes("tsconfig `include`"))).toBe(false);
});

test("an entry file that can't be read fails the plan with the file's error", async () => {
  const exit = await runInProject(
    express.scaffold(makeCtx()),
    { "index.ts": ESM_SERVER },
    { unreadable: ["index.ts"] },
  );

  expect(failureOf(exit)).toMatchObject({
    _tag: "ProjectFileError",
    path: `${PROJECT}/index.ts`,
  });
});

test("a package.json that can't be read falls back to the conventional entries", async () => {
  const { actions } = await planInProject(
    express.scaffold(makeCtx({ typescript: false })),
    { "package.json": JSON.stringify({ main: "custom-entry.js" }), "index.js": ESM_SERVER },
    { unreadable: ["package.json"] },
  );

  expect(actions.map((a) => a.path)).toEqual(["index.js"]);
});

test("a package.json main that isn't a string falls back to the conventional entries", async () => {
  const { actions } = await scaffold(makeCtx({ typescript: false }), {
    "package.json": JSON.stringify({ main: 1 }),
    "index.js": ESM_SERVER,
  });

  expect(actions.map((a) => a.path)).toEqual(["index.js"]);
});

// `clerk init` in an Express project held in memory, over the real service graph.
describe("clerk init in an in-memory Express project", () => {
  const captured = useCaptureLog();
  let world: InitWorld;

  beforeEach(() => {
    world = makeInitWorld();
  });

  afterEach(() => {
    _resetMode();
  });

  const PACKAGE_JSON = JSON.stringify({ name: "api", dependencies: { express: "5.0.0" } });
  const DETECTED = ["", "Detected Express", "", "Installing @clerk/express for Express...", ""];

  const run = async (options: InitOptions = {}, scenario: InitScenario = {}) =>
    runInit(world, options, { mode: "agent", onPath: ["npm"], ...scenario });
  const err = () => Bun.stripANSI(captured.err);

  test("an agent's run wires the entry and adds the types reference", async () => {
    await world.write({
      "package.json": PACKAGE_JSON,
      "tsconfig.json": "{}",
      "index.ts": ESM_SERVER,
    });

    const result = await run();

    expect(result.error).toBeUndefined();
    const plan = await planInProject(express.scaffold(makeCtx({ envFile: ".env.local" })), {
      "index.ts": ESM_SERVER,
    });
    expect(await world.read("index.ts")).toBe(
      plan.actions[0]?.type === "modify" ? plan.actions[0].content : undefined,
    );
    expect(await world.read("types/globals.d.ts")).toBe(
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
  });

  test("a linked run pulls the keys into the env file", async () => {
    await world.write({ "package.json": PACKAGE_JSON, "index.js": CJS_SERVER });

    const result = await run({ app: APP.application_id }, { apiKey: "ak_test" });

    expect(result.error).toBeUndefined();
    expect(await world.read("index.js")).toContain("app.use(clerkMiddleware());");
    expect(await world.read(".env.local")).toBe(
      "CLERK_PUBLISHABLE_KEY=pk_test_linked\nCLERK_SECRET_KEY=sk_test_linked\n",
    );
    expect(result.stage).toBe("done");
  });

  test("an entry file that can't be read fails at the scaffold stage", async () => {
    await world.write({ "package.json": PACKAGE_JSON, "index.js": CJS_SERVER });
    const entry = `${PROJECT}/index.js`;

    const result = await run({}, { unreadable: [entry] });

    expect(result.error).toEqual({
      kind: "unexpected",
      message: `PermissionDenied: FileSystem.readFileString (${entry})`,
    });
    expect(err()).toBe(DETECTED.slice(0, -1).join("\n"));
    expect(result.stage).toBe("scaffold");
  });
});
