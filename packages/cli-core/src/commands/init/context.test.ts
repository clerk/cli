import { join } from "node:path";
import { test, expect, beforeEach } from "bun:test";
import { type Effect, Exit, Option } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import type { MainServices } from "../../lib/runtime.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { inProject, PROJECT } from "../../test/lib/scaffold-platform.ts";
import { gatherContext as gatherContextEffect } from "./context.ts";
import type { ProjectContext } from "./frameworks/types.ts";
import {
  enrichProjectContext as enrichProjectContextEffect,
  scaffold as scaffoldEffect,
} from "./scaffold.ts";
import { parseMajorVersion } from "./frameworks/templates.ts";

/** The project's files, relative to `PROJECT`. */
let files: Record<string, string>;

const write = (path: string, contents: string) => {
  files[path] = contents;
};

/** A folder, which the in-memory FileSystem has once something is in it. */
const mkdir = (path: string) => {
  files[`${path}/.keep`] = "";
};

/** Symbolic links in the project, from path to target, both relative to `PROJECT`. */
let links: Record<string, string>;

/** Run `program` over the in-memory project, failing with its cause. */
async function inMemory<A, E>(program: Effect.Effect<A, E, MainServices>) {
  const platform = fakePlatform({
    files: inProject(files),
    links: Object.fromEntries(
      Object.entries(links).map(([path, target]) => [join(PROJECT, path), join(PROJECT, target)]),
    ),
  });
  const exit = await runCommandEffect(program, platform.layer, "human");
  _resetMode();
  if (!Exit.isSuccess(exit)) throw new Error(String(exit.cause));
  return exit.value;
}

/** The project, `null` when no framework is detected. */
const gatherContext = async () => Option.getOrNull(await inMemory(gatherContextEffect(PROJECT)));

const enrichProjectContext = async (ctx: ProjectContext) =>
  inMemory(enrichProjectContextEffect(ctx));

const scaffold = async (ctx: ProjectContext) => inMemory(scaffoldEffect(ctx));

beforeEach(() => {
  files = {};
  links = {};
});

test("returns null when no package.json exists", async () => {
  const ctx = await gatherContext();
  expect(ctx).toBeNull();
});

test("returns null when no framework detected", async () => {
  write("package.json", JSON.stringify({ dependencies: { lodash: "4.0.0" } }));
  const ctx = await gatherContext();
  expect(ctx).toBeNull();
});

test("detects Next.js with app-router variant", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
  mkdir("app");
  write("app/layout.tsx", "<html><body>{children}</body></html>");
  write("tsconfig.json", "{}");

  const ctx = await gatherContext();
  await enrichProjectContext(ctx!);

  expect(ctx).not.toBeNull();
  expect(ctx!.framework.dep).toBe("next");
  expect(ctx!.framework.sdk).toBe("@clerk/nextjs");
  expect(ctx!.variant).toBe("app-router");
  expect(ctx!.typescript).toBe(true);
  expect(ctx!.srcDir).toBe(false);
  expect(ctx!.layoutPath).toBe("app/layout.tsx");
  expect(ctx!.middlewareBasename).toBe("middleware");
});

test("detects Next.js with pages-router variant", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "12.0.0", react: "18.0.0" } }));
  mkdir("pages");
  write("pages/_app.tsx", "export default function App() {}");
  write("tsconfig.json", "{}");

  const ctx = await gatherContext();
  await enrichProjectContext(ctx!);

  expect(ctx).not.toBeNull();
  expect(ctx!.variant).toBe("pages-router");
  expect(ctx!.layoutPath).toBe("pages/_app.tsx");
});

test("detects src/ directory convention", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
  mkdir("src/app");
  write("src/app/layout.tsx", "<html><body>{children}</body></html>");
  write("tsconfig.json", "{}");

  const ctx = await gatherContext();
  await enrichProjectContext(ctx!);

  expect(ctx).not.toBeNull();
  expect(ctx!.srcDir).toBe(true);
  expect(ctx!.layoutPath).toBe("src/app/layout.tsx");
});

test("sets srcDir true for bare src/ directory (no src/app or src/pages)", async () => {
  write("package.json", JSON.stringify({ dependencies: { react: "19.0.0", vite: "6.0.0" } }));
  mkdir("src");

  const ctx = await gatherContext();

  expect(ctx).not.toBeNull();
  expect(ctx!.srcDir).toBe(true);
});

test("detects JavaScript projects (no tsconfig)", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
  mkdir("app");
  write("app/layout.jsx", "<html><body>{children}</body></html>");

  const ctx = await gatherContext();
  await enrichProjectContext(ctx!);

  expect(ctx).not.toBeNull();
  expect(ctx!.typescript).toBe(false);
  expect(ctx!.layoutPath).toBe("app/layout.jsx");
});

test("detects TypeScript from .tsx sources (no tsconfig yet)", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "16.0.0", react: "19.0.0" } }));
  mkdir("app");
  write("app/layout.tsx", "<html><body>{children}</body></html>");

  const ctx = await gatherContext();
  await enrichProjectContext(ctx!);

  expect(ctx!.typescript).toBe(true);
  expect(ctx!.layoutPath).toBe("app/layout.tsx");
});

test("ignores .d.ts files when detecting TypeScript", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
  mkdir("app");
  write("app/layout.jsx", "<html><body>{children}</body></html>");
  write("app/globals.d.ts", "declare module '*.css';");

  const ctx = await gatherContext();
  await enrichProjectContext(ctx!);

  expect(ctx!.typescript).toBe(false);
  expect(ctx!.layoutPath).toBe("app/layout.jsx");
});

test("ignores .ts files under node_modules when detecting TypeScript", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
  mkdir("app");
  write("app/layout.jsx", "<html><body>{children}</body></html>");
  write("src/node_modules/pkg/index.ts", "export {};");

  const ctx = await gatherContext();

  expect(ctx!.typescript).toBe(false);
});

test.each([
  ["a linked folder", { "src/shared": "ext" }],
  ["a linked file", { "src/util.ts": "ext/util.ts" }],
  ["a linked source folder", { app: "ext" }],
  ["a link that loops back into the project", { "src/back": "." }],
])("does not follow %s when detecting TypeScript", async (_, projectLinks) => {
  write("package.json", JSON.stringify({ dependencies: { vite: "6.0.0" } }));
  write("src/main.js", "export {};");
  write("ext/util.ts", "export {};");
  links = projectLinks;

  const ctx = await gatherContext();

  expect(ctx!.typescript).toBe(false);
});

test("detects existing Clerk SDK in dependencies", async () => {
  write(
    "package.json",
    JSON.stringify({
      dependencies: { next: "15.0.0", "@clerk/nextjs": "6.0.0" },
    }),
  );
  mkdir("app");

  const ctx = await gatherContext();

  expect(ctx).not.toBeNull();
  expect(ctx!.existingClerk).toBe(true);
});

test("existingClerk is false when a different @clerk package is installed", async () => {
  write(
    "package.json",
    JSON.stringify({
      dependencies: { nuxt: "3.12.0", "@clerk/themes": "2.0.0" },
    }),
  );

  const ctx = await gatherContext();

  expect(ctx).not.toBeNull();
  expect(ctx!.framework.sdk).toBe("@clerk/nuxt");
  expect(ctx!.existingClerk).toBe(false);
});

test("detects package manager from bun.lockb", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  write("bun.lockb", "");
  mkdir("app");

  const ctx = await gatherContext();

  expect(ctx!.packageManager).toBe("bun");
});

test("detects package manager from bun.lock (text format)", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  write("bun.lock", "");
  mkdir("app");

  const ctx = await gatherContext();

  expect(ctx!.packageManager).toBe("bun");
});

test("detects package manager from yarn.lock", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  write("yarn.lock", "");
  mkdir("app");

  const ctx = await gatherContext();

  expect(ctx!.packageManager).toBe("yarn");
});

test("defaults to npm when no lockfile found", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  mkdir("app");

  const ctx = await gatherContext();

  expect(ctx!.packageManager).toBe("npm");
});

// ─── envFile detection ────────────────────────────────────────────────────────

test("Next.js: uses .env when only .env exists", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  write(".env", "EXISTING=1");

  const ctx = await gatherContext();

  expect(ctx!.envFile).toBe(".env");
});

test("Next.js: uses .env.local when neither .env nor .env.local exists", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));

  const ctx = await gatherContext();

  expect(ctx!.envFile).toBe(".env.local");
});

test("Next.js: uses .env.local when both .env and .env.local exist (keep existing setup)", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  write(".env", "EXISTING=1");
  write(".env.local", "LOCAL=1");

  const ctx = await gatherContext();

  expect(ctx!.envFile).toBe(".env.local");
});

test("Next.js: falls back to .env.local when only .env.local exists", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  write(".env.local", "LOCAL=1");

  const ctx = await gatherContext();

  expect(ctx!.envFile).toBe(".env.local");
});

test("React (Vite): uses .env.local when only .env.local exists", async () => {
  write("package.json", JSON.stringify({ dependencies: { react: "19.0.0", vite: "6.0.0" } }));
  write(".env.local", "LOCAL=1");

  const ctx = await gatherContext();

  expect(ctx!.envFile).toBe(".env.local");
});

test("React (Vite): uses .env.local when neither .env nor .env.local exists", async () => {
  write("package.json", JSON.stringify({ dependencies: { react: "19.0.0", vite: "6.0.0" } }));

  const ctx = await gatherContext();

  expect(ctx!.envFile).toBe(".env.local");
});

test("React (Vite): falls back to existing .env when only .env exists", async () => {
  write("package.json", JSON.stringify({ dependencies: { react: "19.0.0", vite: "6.0.0" } }));
  write(".env", "EXISTING=1");

  const ctx = await gatherContext();

  expect(ctx!.envFile).toBe(".env");
});

test("uses .env.development.local when it exists (highest priority)", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  write(".env", "EXISTING=1");
  write(".env.development.local", "DEV_LOCAL=1");

  const ctx = await gatherContext();

  expect(ctx!.envFile).toBe(".env.development.local");
});

test(".env.development.local beats .env.local", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  write(".env.local", "LOCAL=1");
  write(".env.development.local", "DEV_LOCAL=1");

  const ctx = await gatherContext();

  expect(ctx!.envFile).toBe(".env.development.local");
});

test("uses .env.development when it exists and no higher-priority file present", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  write(".env.development", "DEV=1");

  const ctx = await gatherContext();

  expect(ctx!.envFile).toBe(".env.development");
});

test("parseMajorVersion handles various formats", () => {
  expect(parseMajorVersion("15.0.0")).toBe(15);
  expect(parseMajorVersion("^16.1.0")).toBe(16);
  expect(parseMajorVersion("~14.2.3")).toBe(14);
  expect(parseMajorVersion(">=16")).toBe(16);
  expect(parseMajorVersion("latest")).toBeNull();
  expect(parseMajorVersion("*")).toBeNull();
  expect(parseMajorVersion("canary")).toBeNull();
});

test("scaffold skips when framework version is below minimum", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "12.0.0", react: "18.0.0" } }));
  mkdir("app");

  const ctx = await gatherContext();
  await enrichProjectContext(ctx!);

  const plan = await scaffold(ctx!);

  expect(plan.actions).toHaveLength(0);
  expect(plan.postInstructions[0]).toContain("below the minimum supported version");
});

test("scaffold proceeds when framework version meets minimum", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
  mkdir("app");
  write("app/layout.tsx", "<html><body>{children}</body></html>");
  write("tsconfig.json", "{}");

  const ctx = await gatherContext();
  await enrichProjectContext(ctx!);

  const plan = await scaffold(ctx!);

  expect(plan.actions.length).toBeGreaterThan(0);
});

test("scaffold proceeds for Next.js 16 and uses proxy.ts", async () => {
  write("package.json", JSON.stringify({ dependencies: { next: "16.0.0", react: "19.0.0" } }));
  mkdir("app");
  write("app/layout.tsx", "<html><body>{children}</body></html>");
  write("tsconfig.json", "{}");

  const ctx = await gatherContext();
  await enrichProjectContext(ctx!);

  expect(ctx!.middlewareBasename).toBe("proxy");

  const plan = await scaffold(ctx!);

  expect(plan.actions.length).toBeGreaterThan(0);
  expect(plan.actions.find((a) => a.path === "proxy.ts")).toBeDefined();
});
