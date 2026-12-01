import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import type { MainServices } from "../../lib/runtime.ts";
import { testMainLayer } from "../../test/lib/effect.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { inProject, PROJECT } from "../../test/lib/scaffold-platform.ts";
import { gatherContext as gatherContextEffect } from "./context.ts";
import type { ProjectContext } from "./frameworks/types.ts";
import {
  enrichProjectContext as enrichProjectContextEffect,
  scaffold as scaffoldEffect,
} from "./scaffold.ts";
import { parseMajorVersion } from "./frameworks/templates.ts";

/**
 * An in-memory project: `write` and `mkdir` fill it (paths relative to
 * `PROJECT`), and the programs run over it. `links` are its symbolic links,
 * from path to target, both relative to `PROJECT`.
 */
function makeProject(links: Record<string, string> = {}) {
  const files: Record<string, string> = {};

  /** Run `program` over the in-memory project. */
  const inMemory = <A, E>(program: Effect.Effect<A, E, MainServices>) =>
    Effect.suspend(() =>
      program.pipe(
        Effect.provide(
          testMainLayer(
            fakePlatform({
              files: inProject(files),
              links: Object.fromEntries(
                Object.entries(links).map(([path, target]) => [
                  join(PROJECT, path),
                  join(PROJECT, target),
                ]),
              ),
            }).layer,
            "human",
          ),
        ),
      ),
    );

  return {
    write: (path: string, contents: string) => {
      files[path] = contents;
    },
    /** A folder, which the in-memory FileSystem has once something is in it. */
    mkdir: (path: string) => {
      files[`${path}/.keep`] = "";
    },
    /** The project, `null` when no framework is detected. */
    gatherContext: () => inMemory(gatherContextEffect(PROJECT)).pipe(Effect.map(Option.getOrNull)),
    enrichProjectContext: (ctx: ProjectContext) => inMemory(enrichProjectContextEffect(ctx)),
    scaffold: (ctx: ProjectContext) => inMemory(scaffoldEffect(ctx)),
  };
}

it.effect("returns null when no package.json exists", () =>
  Effect.gen(function* () {
    const { gatherContext } = makeProject();
    const ctx = yield* gatherContext();
    expect(ctx).toBeNull();
  }),
);

it.effect("returns null when no framework detected", () =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { lodash: "4.0.0" } }));
    const ctx = yield* gatherContext();
    expect(ctx).toBeNull();
  }),
);

it.effect("detects Next.js with app-router variant", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext, enrichProjectContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
    mkdir("app");
    write("app/layout.tsx", "<html><body>{children}</body></html>");
    write("tsconfig.json", "{}");

    const ctx = yield* gatherContext();
    yield* enrichProjectContext(ctx!);

    expect(ctx).not.toBeNull();
    expect(ctx!.framework.dep).toBe("next");
    expect(ctx!.framework.sdk).toBe("@clerk/nextjs");
    expect(ctx!.variant).toBe("app-router");
    expect(ctx!.typescript).toBe(true);
    expect(ctx!.srcDir).toBe(false);
    expect(ctx!.layoutPath).toBe("app/layout.tsx");
    expect(ctx!.middlewareBasename).toBe("middleware");
  }),
);

it.effect("detects Next.js with pages-router variant", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext, enrichProjectContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "12.0.0", react: "18.0.0" } }));
    mkdir("pages");
    write("pages/_app.tsx", "export default function App() {}");
    write("tsconfig.json", "{}");

    const ctx = yield* gatherContext();
    yield* enrichProjectContext(ctx!);

    expect(ctx).not.toBeNull();
    expect(ctx!.variant).toBe("pages-router");
    expect(ctx!.layoutPath).toBe("pages/_app.tsx");
  }),
);

it.effect("detects src/ directory convention", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext, enrichProjectContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
    mkdir("src/app");
    write("src/app/layout.tsx", "<html><body>{children}</body></html>");
    write("tsconfig.json", "{}");

    const ctx = yield* gatherContext();
    yield* enrichProjectContext(ctx!);

    expect(ctx).not.toBeNull();
    expect(ctx!.srcDir).toBe(true);
    expect(ctx!.layoutPath).toBe("src/app/layout.tsx");
  }),
);

it.effect("sets srcDir true for bare src/ directory (no src/app or src/pages)", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { react: "19.0.0", vite: "6.0.0" } }));
    mkdir("src");

    const ctx = yield* gatherContext();

    expect(ctx).not.toBeNull();
    expect(ctx!.srcDir).toBe(true);
  }),
);

it.effect("detects JavaScript projects (no tsconfig)", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext, enrichProjectContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
    mkdir("app");
    write("app/layout.jsx", "<html><body>{children}</body></html>");

    const ctx = yield* gatherContext();
    yield* enrichProjectContext(ctx!);

    expect(ctx).not.toBeNull();
    expect(ctx!.typescript).toBe(false);
    expect(ctx!.layoutPath).toBe("app/layout.jsx");
  }),
);

it.effect("detects TypeScript from .tsx sources (no tsconfig yet)", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext, enrichProjectContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "16.0.0", react: "19.0.0" } }));
    mkdir("app");
    write("app/layout.tsx", "<html><body>{children}</body></html>");

    const ctx = yield* gatherContext();
    yield* enrichProjectContext(ctx!);

    expect(ctx!.typescript).toBe(true);
    expect(ctx!.layoutPath).toBe("app/layout.tsx");
  }),
);

it.effect("ignores .d.ts files when detecting TypeScript", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext, enrichProjectContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
    mkdir("app");
    write("app/layout.jsx", "<html><body>{children}</body></html>");
    write("app/globals.d.ts", "declare module '*.css';");

    const ctx = yield* gatherContext();
    yield* enrichProjectContext(ctx!);

    expect(ctx!.typescript).toBe(false);
    expect(ctx!.layoutPath).toBe("app/layout.jsx");
  }),
);

it.effect("ignores .ts files under node_modules when detecting TypeScript", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
    mkdir("app");
    write("app/layout.jsx", "<html><body>{children}</body></html>");
    write("src/node_modules/pkg/index.ts", "export {};");

    const ctx = yield* gatherContext();

    expect(ctx!.typescript).toBe(false);
  }),
);

it.effect.each<[string, Record<string, string>]>([
  ["a linked folder", { "src/shared": "ext" }],
  ["a linked file", { "src/util.ts": "ext/util.ts" }],
  ["a linked source folder", { app: "ext" }],
  ["a link that loops back into the project", { "src/back": "." }],
])("does not follow %s when detecting TypeScript", ([, projectLinks]) =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject(projectLinks);
    write("package.json", JSON.stringify({ dependencies: { vite: "6.0.0" } }));
    write("src/main.js", "export {};");
    write("ext/util.ts", "export {};");

    const ctx = yield* gatherContext();

    expect(ctx!.typescript).toBe(false);
  }),
);

it.effect("detects existing Clerk SDK in dependencies", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext } = makeProject();
    write(
      "package.json",
      JSON.stringify({
        dependencies: { next: "15.0.0", "@clerk/nextjs": "6.0.0" },
      }),
    );
    mkdir("app");

    const ctx = yield* gatherContext();

    expect(ctx).not.toBeNull();
    expect(ctx!.existingClerk).toBe(true);
  }),
);

it.effect("existingClerk is false when a different @clerk package is installed", () =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject();
    write(
      "package.json",
      JSON.stringify({
        dependencies: { nuxt: "3.12.0", "@clerk/themes": "2.0.0" },
      }),
    );

    const ctx = yield* gatherContext();

    expect(ctx).not.toBeNull();
    expect(ctx!.framework.sdk).toBe("@clerk/nuxt");
    expect(ctx!.existingClerk).toBe(false);
  }),
);

it.effect("detects package manager from bun.lockb", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
    write("bun.lockb", "");
    mkdir("app");

    const ctx = yield* gatherContext();

    expect(ctx!.packageManager).toBe("bun");
  }),
);

it.effect("detects package manager from bun.lock (text format)", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
    write("bun.lock", "");
    mkdir("app");

    const ctx = yield* gatherContext();

    expect(ctx!.packageManager).toBe("bun");
  }),
);

it.effect("detects package manager from yarn.lock", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
    write("yarn.lock", "");
    mkdir("app");

    const ctx = yield* gatherContext();

    expect(ctx!.packageManager).toBe("yarn");
  }),
);

it.effect("defaults to npm when no lockfile found", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
    mkdir("app");

    const ctx = yield* gatherContext();

    expect(ctx!.packageManager).toBe("npm");
  }),
);

// ─── envFile detection ────────────────────────────────────────────────────────

it.effect("Next.js: uses .env when only .env exists", () =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
    write(".env", "EXISTING=1");

    const ctx = yield* gatherContext();

    expect(ctx!.envFile).toBe(".env");
  }),
);

it.effect("Next.js: uses .env.local when neither .env nor .env.local exists", () =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));

    const ctx = yield* gatherContext();

    expect(ctx!.envFile).toBe(".env.local");
  }),
);

it.effect(
  "Next.js: uses .env.local when both .env and .env.local exist (keep existing setup)",
  () =>
    Effect.gen(function* () {
      const { write, gatherContext } = makeProject();
      write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
      write(".env", "EXISTING=1");
      write(".env.local", "LOCAL=1");

      const ctx = yield* gatherContext();

      expect(ctx!.envFile).toBe(".env.local");
    }),
);

it.effect("Next.js: falls back to .env.local when only .env.local exists", () =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
    write(".env.local", "LOCAL=1");

    const ctx = yield* gatherContext();

    expect(ctx!.envFile).toBe(".env.local");
  }),
);

it.effect("React (Vite): uses .env.local when only .env.local exists", () =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { react: "19.0.0", vite: "6.0.0" } }));
    write(".env.local", "LOCAL=1");

    const ctx = yield* gatherContext();

    expect(ctx!.envFile).toBe(".env.local");
  }),
);

it.effect("React (Vite): uses .env.local when neither .env nor .env.local exists", () =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { react: "19.0.0", vite: "6.0.0" } }));

    const ctx = yield* gatherContext();

    expect(ctx!.envFile).toBe(".env.local");
  }),
);

it.effect("React (Vite): falls back to existing .env when only .env exists", () =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { react: "19.0.0", vite: "6.0.0" } }));
    write(".env", "EXISTING=1");

    const ctx = yield* gatherContext();

    expect(ctx!.envFile).toBe(".env");
  }),
);

it.effect("uses .env.development.local when it exists (highest priority)", () =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
    write(".env", "EXISTING=1");
    write(".env.development.local", "DEV_LOCAL=1");

    const ctx = yield* gatherContext();

    expect(ctx!.envFile).toBe(".env.development.local");
  }),
);

it.effect(".env.development.local beats .env.local", () =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
    write(".env.local", "LOCAL=1");
    write(".env.development.local", "DEV_LOCAL=1");

    const ctx = yield* gatherContext();

    expect(ctx!.envFile).toBe(".env.development.local");
  }),
);

it.effect("uses .env.development when it exists and no higher-priority file present", () =>
  Effect.gen(function* () {
    const { write, gatherContext } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
    write(".env.development", "DEV=1");

    const ctx = yield* gatherContext();

    expect(ctx!.envFile).toBe(".env.development");
  }),
);

it("parseMajorVersion handles various formats", () => {
  expect(parseMajorVersion("15.0.0")).toBe(15);
  expect(parseMajorVersion("^16.1.0")).toBe(16);
  expect(parseMajorVersion("~14.2.3")).toBe(14);
  expect(parseMajorVersion(">=16")).toBe(16);
  expect(parseMajorVersion("latest")).toBeNull();
  expect(parseMajorVersion("*")).toBeNull();
  expect(parseMajorVersion("canary")).toBeNull();
});

it.effect("scaffold skips when framework version is below minimum", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext, enrichProjectContext, scaffold } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "12.0.0", react: "18.0.0" } }));
    mkdir("app");

    const ctx = yield* gatherContext();
    yield* enrichProjectContext(ctx!);

    const plan = yield* scaffold(ctx!);

    expect(plan.actions).toHaveLength(0);
    expect(plan.postInstructions[0]).toContain("below the minimum supported version");
  }),
);

it.effect("scaffold proceeds when framework version meets minimum", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext, enrichProjectContext, scaffold } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
    mkdir("app");
    write("app/layout.tsx", "<html><body>{children}</body></html>");
    write("tsconfig.json", "{}");

    const ctx = yield* gatherContext();
    yield* enrichProjectContext(ctx!);

    const plan = yield* scaffold(ctx!);

    expect(plan.actions.length).toBeGreaterThan(0);
  }),
);

it.effect("scaffold proceeds for Next.js 16 and uses proxy.ts", () =>
  Effect.gen(function* () {
    const { write, mkdir, gatherContext, enrichProjectContext, scaffold } = makeProject();
    write("package.json", JSON.stringify({ dependencies: { next: "16.0.0", react: "19.0.0" } }));
    mkdir("app");
    write("app/layout.tsx", "<html><body>{children}</body></html>");
    write("tsconfig.json", "{}");

    const ctx = yield* gatherContext();
    yield* enrichProjectContext(ctx!);

    expect(ctx!.middlewareBasename).toBe("proxy");

    const plan = yield* scaffold(ctx!);

    expect(plan.actions.length).toBeGreaterThan(0);
    expect(plan.actions.find((a) => a.path === "proxy.ts")).toBeDefined();
  }),
);
