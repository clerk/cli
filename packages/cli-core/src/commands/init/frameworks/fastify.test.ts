import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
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
import { fastify } from "./fastify.ts";
import type { ProjectContext } from "./types.ts";

function makeCtx(overrides?: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: PROJECT,
    framework: {
      dep: "fastify",
      name: "Fastify",
      sdk: "@clerk/fastify",
      envVar: "CLERK_PUBLISHABLE_KEY",
      envFile: ".env.local" as const,
    },
    typescript: true,
    srcDir: false,
    packageManager: "npm",
    existingClerk: false,
    deps: { fastify: "^5.0.0" },
    envFile: ".env",
    ...overrides,
  };
}

/** The plan for `ctx` over a project holding `files`. */
const scaffold = (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(fastify.scaffold(ctx), files);

const ENV_STEP = (entry: string) =>
  `Ensure CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY are set in your .env (pulled via \`clerk env pull\`), and load them before Clerk imports — e.g. \`node --env-file=.env ${entry}\``;
const PROTECT_STEP =
  "Protect routes with `getAuth()` and `clerkClient`: https://clerk.com/docs/fastify/getting-started/quickstart";

it.effect("plans the entry registration and the setup steps", () =>
  Effect.gen(function* () {
    expect(
      yield* scaffold(makeCtx(), {
        "src/server.ts": `import Fastify from "fastify";

const server = Fastify({ logger: true });

server.listen({ port: 3000 });
`,
      }),
    ).toEqual({
      actions: [
        {
          path: "src/server.ts",
          type: "modify",
          content: [
            'import { clerkPlugin } from "@clerk/fastify";',
            'import Fastify from "fastify";',
            "",
            "const server = Fastify({ logger: true });",
            "server.register(clerkPlugin);",
            "",
            "server.listen({ port: 3000 });",
            "",
          ].join("\n"),
          description: "Register clerkPlugin on Fastify app",
        },
      ],
      postInstructions: [ENV_STEP("src/server.ts"), PROTECT_STEP],
    });
  }),
);

it.effect("plans only the manual wiring without an entry", () =>
  Effect.gen(function* () {
    expect(yield* scaffold(makeCtx())).toEqual({
      actions: [],
      postInstructions: [
        "Register `clerkPlugin` from @clerk/fastify on your Fastify instance. See: https://clerk.com/docs/fastify/getting-started/quickstart",
        ENV_STEP("index.js"),
        PROTECT_STEP,
      ],
    });
  }),
);

it.effect("ignores a block-commented creation and registers on the real instance", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `import Fastify from "fastify";

/* const app = Fastify(); */
const server = Fastify();

server.listen({ port: 3000 });
`,
    });

    const entry = findAction(plan.actions, "index.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain("server.register(clerkPlugin);");
      expect(entry.content).not.toContain("app.register(clerkPlugin);");
    }
  }),
);

it.effect("matches a type-annotated creation statement", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `import Fastify, { type FastifyInstance } from "fastify";

const server: FastifyInstance = Fastify();

server.listen({ port: 3000 });
`,
    });

    const entry = findAction(plan.actions, "index.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain("server.register(clerkPlugin);");
    }
  }),
);

it.effect("prints the wiring post-instruction when no creation call is found", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "index.ts": `console.log("not a server");\n` });

    expect(plan.postInstructions.some((i) => i.includes("Register `clerkPlugin`"))).toBe(true);
  }),
);

it.effect("registers clerkPlugin after a multi-line Fastify() creation", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `import Fastify from "fastify";

const fastify = Fastify({
  logger: true,
});

fastify.get("/", async () => ({ hello: "world" }));

await fastify.listen({ port: 8080 });
`,
    });

    const entry = findAction(plan.actions, "index.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toMatch(/import \{\s*clerkPlugin\s*\} from "@clerk\/fastify"/);
      expect(entry.content).toContain("fastify.register(clerkPlugin);");
      // Injection lands after the full creation statement, not inside the options object
      expect(entry.content).toContain("logger: true,\n});\nfastify.register(clerkPlugin);");
    }
  }),
);

it.effect("handles the lowercase fastify() factory and custom variable name", () =>
  Effect.gen(function* () {
    // The factory regex matches `fastify(` / `Fastify(` — a renamed import is not matched.

    const plan = yield* scaffold(makeCtx(), {
      "server.ts": `import fastifyFactory from "fastify";
const server = fastifyFactory();
`,
      "index.ts": `import fastify from "fastify";
const server = fastify({ logger: true });
await server.listen({ port: 3000 });
`,
    });

    const entry = findAction(plan.actions, "index.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain("server.register(clerkPlugin);");
    }
  }),
);

it.effect("injects after a chained withTypeProvider() call", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `import Fastify from "fastify";

const app = Fastify({
  logger: true,
}).withTypeProvider();

app.listen({ port: 8080 });
`,
    });

    const entry = findAction(plan.actions, "index.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain(".withTypeProvider();\napp.register(clerkPlugin);");
    }
  }),
);

it.effect(
  "handles the multi-line inline-require creation form without splitting the statement",
  () =>
    Effect.gen(function* () {
      const plan = yield* scaffold(makeCtx({ typescript: false }), {
        "index.js": `const fastify = require("fastify")({
  logger: true,
});

fastify.listen({ port: 8080 });
`,
      });

      const entry = findAction(plan.actions, "index.js");
      expect(entry.type).toBe("modify");
      if (entry.type === "modify") {
        expect(entry.content).toContain(
          '});\nconst { clerkPlugin } = require("@clerk/fastify");\nfastify.register(clerkPlugin);',
        );
      }
    }),
);

it.effect("skips when the entry already uses @clerk/fastify", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "index.ts": `import { clerkPlugin } from "@clerk/fastify";
import Fastify from "fastify";
const fastify = Fastify();
fastify.register(clerkPlugin);
`,
    });

    expect(findAction(plan.actions, "index.ts")).toMatchObject({ type: "skip" });
  }),
);

it.effect("skips with reason when no Fastify() creation is found", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), { "index.ts": `console.log("not a server");\n` });

    expect(findAction(plan.actions, "index.ts").type).toBe("skip");
  }),
);

it.effect("prints post-instruction when no entry file exists", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx());

    expect(plan.actions).toHaveLength(0);
    expect(plan.postInstructions.some((i) => i.includes("clerkPlugin"))).toBe(true);
  }),
);

it.effect("includes env and route-protection post-instructions", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx());

    expect(plan.postInstructions.some((i) => i.includes("CLERK_SECRET_KEY"))).toBe(true);
    expect(plan.postInstructions.some((i) => i.includes("getAuth"))).toBe(true);
  }),
);

it.effect("an entry file that can't be read fails the plan with the file's error", () =>
  Effect.gen(function* () {
    const exit = yield* runInProject(
      fastify.scaffold(makeCtx()),
      { "src/index.ts": `import Fastify from "fastify";\n` },
      { unreadable: ["src/index.ts"] },
    );

    expect(failureOf(exit)).toMatchObject({
      _tag: "ProjectFileError",
      path: `${PROJECT}/src/index.ts`,
    });
  }),
);

// `clerk init` in a Fastify project held in memory, over the real service graph.
describe("clerk init in an in-memory Fastify project", () => {
  const PACKAGE_JSON = JSON.stringify({ name: "api", dependencies: { fastify: "5.0.0" } });
  const SERVER = `import Fastify from "fastify";\n\nconst server = Fastify();\n\nserver.listen({ port: 3000 });\n`;
  const DETECTED = ["", "Detected Fastify", "", "Installing @clerk/fastify for Fastify...", ""];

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

  it.effect("an agent's run registers the plugin in the entry", () =>
    Effect.gen(function* () {
      const { captured, world, run, err } = yield* setup;
      world.write({
        "package.json": PACKAGE_JSON,
        "tsconfig.json": "{}",
        "src/server.ts": SERVER,
      });

      const result = yield* run();

      expect(result.error).toBeUndefined();
      expect(world.read("src/server.ts")).toBe(
        [
          'import { clerkPlugin } from "@clerk/fastify";',
          'import Fastify from "fastify";',
          "",
          "const server = Fastify();",
          "server.register(clerkPlugin);",
          "",
          "server.listen({ port: 3000 });",
          "",
        ].join("\n"),
      );
      expect(captured.out).toBe("");
      expect(err()).toBe(
        [
          ...DETECTED,
          "clerk init will make the following changes:",
          "",
          "  MODIFY  src/server.ts — Register clerkPlugin on Fastify app",
          "",
          "  After scaffolding, you'll need to:",
          "  • Ensure CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY are set in your .env.local (pulled via `clerk env pull`), and load them before Clerk imports — e.g. `node --env-file=.env.local src/server.ts`",
          `  • ${PROTECT_STEP}`,
          "",
          "",
          "✓ Clerk has been set up in your project",
          "",
          "  ~ src/server.ts",
          "",
          "",
          "  Set up Clerk for Fastify:",
          "    Fastify requires API keys — set them up manually:",
          "    clerk init --app <app_id>",
          "    clerk env pull",
          "",
          "No package runner found on PATH (looked for bunx, npx, pnpm, yarn). Install one and run `npx skills add <source>` manually.",
        ].join("\n"),
      );
      expect(commandLines(result.spawned)).toEqual(["npm install --ignore-scripts @clerk/fastify"]);
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("an entry file that can't be read fails at the scaffold stage", () =>
    Effect.gen(function* () {
      const { world, run, err } = yield* setup;
      world.write({ "package.json": PACKAGE_JSON, "index.js": SERVER });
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
