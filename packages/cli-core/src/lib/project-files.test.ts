import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Option } from "effect";
import { runCommandEffect } from "../test/lib/command.ts";
import { fakePlatform } from "../test/lib/platform.ts";
import { _resetMode } from "../startup/mode.ts";
import { ProjectFiles } from "./project-files.ts";

const CWD = "/project";

const withDeps = (field: "dependencies" | "devDependencies", deps: string[]) =>
  JSON.stringify({ [field]: Object.fromEntries(deps.map((dep) => [dep, "1.0.0"])) });

/**
 * Run `use` against a project holding `files` (paths relative to the project).
 */
async function inProject<A>(
  files: Record<string, string>,
  use: (projectFiles: ProjectFiles["Service"]) => Effect.Effect<A>,
) {
  const platform = fakePlatform({
    files: Object.fromEntries(
      Object.entries(files).map(([path, contents]) => [`${CWD}/${path}`, contents]),
    ),
  });
  const exit = await runCommandEffect(ProjectFiles.use(use), platform.layer, "human");
  if (Exit.isFailure(exit)) throw new Error(`program failed: ${String(exit.cause)}`);
  return exit.value;
}

const detect = (files: Record<string, string>) =>
  inProject(files, (projectFiles) =>
    Effect.map(projectFiles.detectFramework(CWD), (fw) => Option.getOrNull(fw)?.name ?? null),
  );

describe("ProjectFiles", () => {
  afterEach(() => {
    _resetMode();
  });

  describe("detectFramework", () => {
    test.each([
      ["Next.js", ["next", "react"]],
      ["Astro", ["astro"]],
      ["Nuxt", ["nuxt", "vue"]],
      ["TanStack Start", ["@tanstack/react-start", "react"]],
      ["React Router", ["react-router", "react"]],
      ["Vue", ["vue"]],
      ["React", ["react"]],
      ["Expo", ["expo", "react"]],
      ["Express", ["express"]],
      ["Fastify", ["fastify"]],
    ])("detects %s from %p", async (name, deps) => {
      expect(await detect({ "package.json": withDeps("dependencies", deps) })).toBe(name);
    });

    test("detects from devDependencies", async () => {
      expect(await detect({ "package.json": withDeps("devDependencies", ["next"]) })).toBe(
        "Next.js",
      );
    });

    test.each([
      ["dependencies is null", { dependencies: null, devDependencies: { next: "16.0.0" } }],
      ["devDependencies is null", { dependencies: { next: "16.0.0" }, devDependencies: null }],
    ])("detects from the other section when %s", async (_, pkg) => {
      expect(await detect({ "package.json": JSON.stringify(pkg) })).toBe("Next.js");
    });

    test.each([
      ["no framework is detected", { "package.json": withDeps("dependencies", ["lodash"]) }],
      ["no package.json exists", {}],
      ["package.json is malformed", { "package.json": "not json" }],
    ])("returns null when %s", async (_, files) => {
      expect(await detect(files)).toBeNull();
    });

    test.each([
      ["iOS (Swift)", ".xcodeproj bundle", { "MyApp.xcodeproj/project.pbxproj": "" }],
      ["iOS (Swift)", ".xcworkspace bundle", { "MyApp.xcworkspace/contents.xcworkspacedata": "" }],
      [
        "Android (Kotlin)",
        "app/src/main/AndroidManifest.xml",
        { "app/src/main/AndroidManifest.xml": "<manifest/>" },
      ],
      [
        "Android (Kotlin)",
        "src/main/AndroidManifest.xml",
        { "src/main/AndroidManifest.xml": "<manifest/>" },
      ],
    ])("detects %s via %s", async (name, _, files) => {
      expect(await detect(files)).toBe(name);
    });

    test.each([
      ["iOS from a bare Package.swift", { "Package.swift": "" }],
      ["Android from a bare build.gradle", { "build.gradle": "" }],
      ["iOS from a plain file named like an Xcode bundle", { "MyApp.xcodeproj": "" }],
      [
        "Android when the manifest path is a directory",
        { "app/src/main/AndroidManifest.xml/stray": "" },
      ],
    ])("does not detect %s", async (_, files) => {
      expect(await detect(files)).toBeNull();
    });

    test("prefers an npm framework over native markers (prebuilt Expo app)", async () => {
      expect(
        await detect({
          "package.json": withDeps("dependencies", ["expo", "react"]),
          "ios/MyApp.xcodeproj/project.pbxproj": "",
          "android/app/src/main/AndroidManifest.xml": "<manifest/>",
        }),
      ).toBe("Expo");
    });

    test("falls back to native detection when package.json has no framework dep", async () => {
      expect(
        await detect({
          "package.json": withDeps("dependencies", ["lodash"]),
          "MyApp.xcodeproj/project.pbxproj": "",
        }),
      ).toBe("iOS (Swift)");
    });
  });

  describe("key names and env file", () => {
    const names = (deps: string[] | null) =>
      inProject(deps ? { "package.json": withDeps("dependencies", deps) } : {}, (projectFiles) =>
        Effect.all([
          projectFiles.publishableKeyName(CWD),
          projectFiles.secretKeyName(CWD),
          projectFiles.envFile(CWD),
        ]),
      );

    test.each([
      [
        "Next.js",
        ["next"],
        ["NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", ".env.local"],
      ],
      ["React", ["react"], ["VITE_CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", ".env.local"]],
      ["Nuxt", ["nuxt"], ["NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "NUXT_CLERK_SECRET_KEY", ".env"]],
      ["unknown deps", ["lodash"], ["CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", ".env.local"]],
      ["no package.json", null, ["CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", ".env.local"]],
    ])("for %s", async (_, deps, expected) => {
      expect<ReadonlyArray<string>>(await names(deps)).toEqual(expected);
    });
  });

  describe("dependencies", () => {
    const dependencies = (files: Record<string, string>) =>
      inProject(files, (projectFiles) =>
        Effect.map(projectFiles.dependencies(CWD), Option.getOrNull),
      );

    test("merges dependencies and devDependencies", async () => {
      expect(
        await dependencies({
          "package.json": JSON.stringify({
            dependencies: { next: "15.0.0" },
            devDependencies: { typescript: "5.0.0" },
          }),
        }),
      ).toEqual({ next: "15.0.0", typescript: "5.0.0" });
    });

    test.each([
      ["no package.json exists", {}],
      ["package.json is malformed", { "package.json": "not json" }],
    ])("returns null when %s", async (_, files) => {
      expect(await dependencies(files)).toBeNull();
    });
  });

  describe("findEnvFile", () => {
    const find = (files: Record<string, string>, candidates: ReadonlyArray<string>) =>
      inProject(files, (projectFiles) =>
        Effect.map(projectFiles.findEnvFile(CWD, candidates), Option.getOrNull),
      );

    test("returns the first candidate the project has", async () => {
      expect(await find({ ".env": "", ".env.local": "" }, [".env.local", ".env"])).toBe(
        ".env.local",
      );
      expect(await find({ ".env": "" }, [".env.local", ".env"])).toBe(".env");
    });

    test("skips a candidate that is a directory", async () => {
      expect(await find({ ".env.local/stray": "", ".env": "" }, [".env.local", ".env"])).toBe(
        ".env",
      );
    });

    test("returns null when the project has none of the candidates", async () => {
      expect(await find({ ".env.development": "" }, [".env.local", ".env"])).toBeNull();
    });
  });

  describe("projectName", () => {
    const name = (files: Record<string, string>) =>
      inProject(files, (projectFiles) => projectFiles.projectName(CWD));

    test("uses the trimmed package.json name", async () => {
      expect(await name({ "package.json": JSON.stringify({ name: "  web  " }) })).toBe("web");
    });

    test.each([
      ["no package.json exists", {}],
      ["package.json is malformed", { "package.json": "not json" }],
      ["the name is blank", { "package.json": JSON.stringify({ name: " " }) }],
      ["the name is not a string", { "package.json": JSON.stringify({ name: 42 }) }],
    ])("falls back to the directory name when %s", async (_, files) => {
      expect(await name(files)).toBe("project");
    });
  });
});
