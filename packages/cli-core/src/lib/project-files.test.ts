import { describe, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { testMainLayer } from "../test/lib/effect.ts";
import { fakePlatform } from "../test/lib/platform.ts";
import { ProjectFiles } from "./project-files.ts";

const CWD = "/project";

const withDeps = (field: "dependencies" | "devDependencies", deps: string[]) =>
  JSON.stringify({ [field]: Object.fromEntries(deps.map((dep) => [dep, "1.0.0"])) });

/**
 * Run `use` against a project holding `files` (paths relative to the project).
 */
const inProject = <A>(
  files: Record<string, string>,
  use: (projectFiles: ProjectFiles["Service"]) => Effect.Effect<A>,
) => {
  const platform = fakePlatform({
    files: Object.fromEntries(
      Object.entries(files).map(([path, contents]) => [`${CWD}/${path}`, contents]),
    ),
  });
  return ProjectFiles.use(use).pipe(Effect.provide(testMainLayer(platform.layer)));
};

const detect = (files: Record<string, string>) =>
  inProject(files, (projectFiles) =>
    Effect.map(projectFiles.detectFramework(CWD), (fw) => Option.getOrNull(fw)?.name ?? null),
  );

describe("ProjectFiles", () => {
  describe("detectFramework", () => {
    it.effect.each<[string, string[]]>([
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
    ])("detects %s from %j", ([name, deps]) =>
      Effect.gen(function* () {
        expect(yield* detect({ "package.json": withDeps("dependencies", deps) })).toBe(name);
      }),
    );

    it.effect("detects from devDependencies", () =>
      Effect.gen(function* () {
        expect(yield* detect({ "package.json": withDeps("devDependencies", ["next"]) })).toBe(
          "Next.js",
        );
      }),
    );

    it.effect.each<[string, unknown]>([
      ["dependencies is null", { dependencies: null, devDependencies: { next: "16.0.0" } }],
      ["devDependencies is null", { dependencies: { next: "16.0.0" }, devDependencies: null }],
    ])("detects from the other section when %s", ([, pkg]) =>
      Effect.gen(function* () {
        expect(yield* detect({ "package.json": JSON.stringify(pkg) })).toBe("Next.js");
      }),
    );

    it.effect.each<[string, Record<string, string>]>([
      ["no framework is detected", { "package.json": withDeps("dependencies", ["lodash"]) }],
      ["no package.json exists", {}],
      ["package.json is malformed", { "package.json": "not json" }],
    ])("returns null when %s", ([, files]) =>
      Effect.gen(function* () {
        expect(yield* detect(files)).toBeNull();
      }),
    );

    it.effect.each<[string, string, Record<string, string>]>([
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
    ])("detects %s via %s", ([name, , files]) =>
      Effect.gen(function* () {
        expect(yield* detect(files)).toBe(name);
      }),
    );

    it.effect.each<[string, Record<string, string>]>([
      ["iOS from a bare Package.swift", { "Package.swift": "" }],
      ["Android from a bare build.gradle", { "build.gradle": "" }],
      ["iOS from a plain file named like an Xcode bundle", { "MyApp.xcodeproj": "" }],
      [
        "Android when the manifest path is a directory",
        { "app/src/main/AndroidManifest.xml/stray": "" },
      ],
    ])("does not detect %s", ([, files]) =>
      Effect.gen(function* () {
        expect(yield* detect(files)).toBeNull();
      }),
    );

    it.effect("prefers an npm framework over native markers (prebuilt Expo app)", () =>
      Effect.gen(function* () {
        expect(
          yield* detect({
            "package.json": withDeps("dependencies", ["expo", "react"]),
            "ios/MyApp.xcodeproj/project.pbxproj": "",
            "android/app/src/main/AndroidManifest.xml": "<manifest/>",
          }),
        ).toBe("Expo");
      }),
    );

    it.effect("falls back to native detection when package.json has no framework dep", () =>
      Effect.gen(function* () {
        expect(
          yield* detect({
            "package.json": withDeps("dependencies", ["lodash"]),
            "MyApp.xcodeproj/project.pbxproj": "",
          }),
        ).toBe("iOS (Swift)");
      }),
    );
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

    it.effect.each<[string, string[] | null, string[]]>([
      [
        "Next.js",
        ["next"],
        ["NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", ".env.local"],
      ],
      ["React", ["react"], ["VITE_CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", ".env.local"]],
      ["Nuxt", ["nuxt"], ["NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "NUXT_CLERK_SECRET_KEY", ".env"]],
      ["unknown deps", ["lodash"], ["CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", ".env.local"]],
      ["no package.json", null, ["CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", ".env.local"]],
    ])("for %s", ([, deps, expected]) =>
      Effect.gen(function* () {
        expect<ReadonlyArray<string>>(yield* names(deps)).toEqual(expected);
      }),
    );
  });

  describe("dependencies", () => {
    const dependencies = (files: Record<string, string>) =>
      inProject(files, (projectFiles) =>
        Effect.map(projectFiles.dependencies(CWD), Option.getOrNull),
      );

    it.effect("merges dependencies and devDependencies", () =>
      Effect.gen(function* () {
        expect(
          yield* dependencies({
            "package.json": JSON.stringify({
              dependencies: { next: "15.0.0" },
              devDependencies: { typescript: "5.0.0" },
            }),
          }),
        ).toEqual({ next: "15.0.0", typescript: "5.0.0" });
      }),
    );

    it.effect.each<[string, Record<string, string>]>([
      ["no package.json exists", {}],
      ["package.json is malformed", { "package.json": "not json" }],
    ])("returns null when %s", ([, files]) =>
      Effect.gen(function* () {
        expect(yield* dependencies(files)).toBeNull();
      }),
    );
  });

  describe("findEnvFile", () => {
    const find = (files: Record<string, string>, candidates: ReadonlyArray<string>) =>
      inProject(files, (projectFiles) =>
        Effect.map(projectFiles.findEnvFile(CWD, candidates), Option.getOrNull),
      );

    it.effect("returns the first candidate the project has", () =>
      Effect.gen(function* () {
        expect(yield* find({ ".env": "", ".env.local": "" }, [".env.local", ".env"])).toBe(
          ".env.local",
        );
        expect(yield* find({ ".env": "" }, [".env.local", ".env"])).toBe(".env");
      }),
    );

    it.effect("skips a candidate that is a directory", () =>
      Effect.gen(function* () {
        expect(yield* find({ ".env.local/stray": "", ".env": "" }, [".env.local", ".env"])).toBe(
          ".env",
        );
      }),
    );

    it.effect("returns null when the project has none of the candidates", () =>
      Effect.gen(function* () {
        expect(yield* find({ ".env.development": "" }, [".env.local", ".env"])).toBeNull();
      }),
    );
  });

  describe("projectName", () => {
    const name = (files: Record<string, string>) =>
      inProject(files, (projectFiles) => projectFiles.projectName(CWD));

    it.effect("uses the trimmed package.json name", () =>
      Effect.gen(function* () {
        expect(yield* name({ "package.json": JSON.stringify({ name: "  web  " }) })).toBe("web");
      }),
    );

    it.effect.each<[string, Record<string, string>]>([
      ["no package.json exists", {}],
      ["package.json is malformed", { "package.json": "not json" }],
      ["the name is blank", { "package.json": JSON.stringify({ name: " " }) }],
      ["the name is not a string", { "package.json": JSON.stringify({ name: 42 }) }],
    ])("falls back to the directory name when %s", ([, files]) =>
      Effect.gen(function* () {
        expect(yield* name(files)).toBe("project");
      }),
    );
  });
});
