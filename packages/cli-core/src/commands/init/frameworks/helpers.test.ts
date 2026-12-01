import { describe, expect, it } from "@effect/vitest";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { toFailure } from "../../../lib/errors.ts";
import { failureOf } from "../../../test/lib/platform.ts";
import { PROJECT, planInProject, runInProject } from "../../../test/lib/scaffold-platform.ts";
import {
  dirExists,
  fileExists,
  findFirstDirMatch,
  findFirstFile,
  readProjectFile,
  scaffoldAuthFile,
  scaffoldAuthFiles,
  scaffoldConfigFile,
  scaffoldEnvVars,
} from "./helpers.ts";
import type { ProjectContext } from "./types.ts";

const ctx = (overrides?: Partial<ProjectContext>): ProjectContext => ({
  cwd: PROJECT,
  framework: {
    dep: "react",
    name: "React",
    sdk: "@clerk/react",
    envVar: "VITE_CLERK_PUBLISHABLE_KEY",
    envFile: ".env.local",
  },
  typescript: true,
  srcDir: true,
  packageManager: "npm",
  existingClerk: false,
  deps: {},
  envFile: ".env",
  ...overrides,
});

describe("fileExists", () => {
  it.effect.each([
    ["a file", "src/main.tsx", true],
    ["a directory", "src", false],
    ["a missing path", "src/missing.tsx", false],
  ] satisfies [string, string, boolean][])("is %s -> %j", ([, path, expected]) =>
    Effect.gen(function* () {
      const exists = yield* planInProject(fileExists(join(PROJECT, path)), {
        "src/main.tsx": "",
      });
      expect(exists).toBe(expected);
    }),
  );
});

describe("dirExists", () => {
  it.effect.each([
    ["a directory", "src", true],
    ["a file", "src/main.tsx", false],
    ["a missing path", "lib", false],
  ] satisfies [string, string, boolean][])("is %s -> %j", ([, path, expected]) =>
    Effect.gen(function* () {
      const exists = yield* planInProject(dirExists(join(PROJECT, path)), { "src/main.tsx": "" });
      expect(exists).toBe(expected);
    }),
  );
});

describe("findFirstFile", () => {
  it.effect("returns the first candidate that is a file", () =>
    Effect.gen(function* () {
      const found = yield* planInProject(
        findFirstFile(PROJECT, ["src/main.jsx", "src", "src/main.tsx", "main.tsx"]),
        { "src/main.tsx": "", "main.tsx": "" },
      );
      expect(found).toBe("src/main.tsx");
    }),
  );

  it.effect("returns null when no candidate exists", () =>
    Effect.gen(function* () {
      expect(yield* planInProject(findFirstFile(PROJECT, ["src/main.tsx"]))).toBeNull();
    }),
  );
});

describe("findFirstDirMatch", () => {
  const locale = (entry: string) => (/^\[\w+\]$/.test(entry) ? entry : null);

  it.effect("returns the first entry the matcher accepts", () =>
    Effect.gen(function* () {
      const found = yield* planInProject(findFirstDirMatch(PROJECT, "app", locale), {
        "app/layout.tsx": "",
        "app/[locale]/page.tsx": "",
      });
      expect(found).toBe("[locale]");
    }),
  );

  it.effect("returns null when the directory doesn't exist", () =>
    Effect.gen(function* () {
      expect(yield* planInProject(findFirstDirMatch(PROJECT, "app", locale))).toBeNull();
    }),
  );
});

describe("readProjectFile", () => {
  it.effect("reads a project file", () =>
    Effect.gen(function* () {
      expect(
        yield* planInProject(readProjectFile(PROJECT, "src/main.tsx"), { "src/main.tsx": "x" }),
      ).toBe("x");
    }),
  );

  it.effect("an unreadable file fails as a project file error", () =>
    Effect.gen(function* () {
      const exit = yield* runInProject(
        readProjectFile(PROJECT, "src/main.tsx"),
        { "src/main.tsx": "x" },
        { unreadable: ["src/main.tsx"] },
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(failureOf(exit)).toMatchObject({
        _tag: "ProjectFileError",
        path: join(PROJECT, "src/main.tsx"),
      });
      expect(toFailure(failureOf(exit))).toEqual({
        kind: "unexpected",
        message: `PermissionDenied: FileSystem.readFileString (${join(PROJECT, "src/main.tsx")})`,
      });
    }),
  );
});

describe("scaffoldEnvVars", () => {
  const vars = { VITE_CLERK_SIGN_IN_URL: "/sign-in", VITE_CLERK_SIGN_UP_URL: "/sign-up" };

  it.effect("creates the env file's contents when it doesn't exist", () =>
    Effect.gen(function* () {
      expect(yield* planInProject(scaffoldEnvVars(ctx(), vars))).toEqual({
        path: ".env",
        type: "modify",
        content: "VITE_CLERK_SIGN_IN_URL=/sign-in\nVITE_CLERK_SIGN_UP_URL=/sign-up\n",
        description: "Add sign-in/sign-up route env vars",
      });
    }),
  );

  it.effect("merges into an existing env file", () =>
    Effect.gen(function* () {
      expect(
        yield* planInProject(scaffoldEnvVars(ctx(), vars), {
          ".env": "# keys\nVITE_CLERK_SIGN_IN_URL=/login\n",
        }),
      ).toEqual({
        path: ".env",
        type: "modify",
        content: "# keys\nVITE_CLERK_SIGN_IN_URL=/sign-in\nVITE_CLERK_SIGN_UP_URL=/sign-up\n",
        description: "Add sign-in/sign-up route env vars",
      });
    }),
  );

  it.effect("skips when every var is already set", () =>
    Effect.gen(function* () {
      expect(
        yield* planInProject(scaffoldEnvVars(ctx(), vars), {
          ".env": "VITE_CLERK_SIGN_IN_URL=/a\nVITE_CLERK_SIGN_UP_URL=/b\n",
        }),
      ).toEqual({
        type: "skip",
        path: ".env",
        skipReason: "Sign-in/sign-up route vars already set",
      });
    }),
  );
});

describe("scaffoldConfigFile", () => {
  const options = {
    candidates: ["astro.config.ts", "astro.config.mjs"],
    existsCheck: "@clerk/astro",
    modify: (content: string) => `// clerk\n${content}`,
    description: "Add Clerk integration",
    existingSkipReason: "Already has Clerk integration",
    missingAction: null,
  };

  it.effect("modifies the first config file found", () =>
    Effect.gen(function* () {
      expect(
        yield* planInProject(scaffoldConfigFile(PROJECT, options), {
          "astro.config.mjs": "export default {};\n",
        }),
      ).toEqual({
        path: "astro.config.mjs",
        type: "modify",
        content: "// clerk\nexport default {};\n",
        description: "Add Clerk integration",
      });
    }),
  );

  it.effect("skips a config file that already has Clerk", () =>
    Effect.gen(function* () {
      expect(
        yield* planInProject(scaffoldConfigFile(PROJECT, options), {
          "astro.config.ts": 'import clerk from "@clerk/astro";\n',
        }),
      ).toEqual({
        type: "skip",
        path: "astro.config.ts",
        skipReason: "Already has Clerk integration",
      });
    }),
  );

  it.effect("returns the missing action when there is no config file", () =>
    Effect.gen(function* () {
      expect(yield* planInProject(scaffoldConfigFile(PROJECT, options))).toBeNull();
    }),
  );
});

describe("scaffoldAuthFile", () => {
  it.effect("creates an auth page that doesn't exist", () =>
    Effect.gen(function* () {
      expect(
        yield* planInProject(
          scaffoldAuthFile(PROJECT, "src/pages/sign-in.astro", "<SignIn />", "sign-in", "page"),
        ),
      ).toEqual({
        path: "src/pages/sign-in.astro",
        type: "create",
        content: "<SignIn />",
        description: "Create sign-in page with <SignIn /> component",
      });
    }),
  );

  it.effect("skips an auth route that already exists", () =>
    Effect.gen(function* () {
      expect(
        yield* planInProject(
          scaffoldAuthFile(PROJECT, "app/routes/sign-up.tsx", "<SignUp />", "sign-up", "route"),
          { "app/routes/sign-up.tsx": "" },
        ),
      ).toEqual({
        type: "skip",
        path: "app/routes/sign-up.tsx",
        skipReason: "Sign-up route already exists",
      });
    }),
  );
});

describe("scaffoldAuthFiles", () => {
  it.effect("plans each spec in order", () =>
    Effect.gen(function* () {
      const actions = yield* planInProject(
        scaffoldAuthFiles(PROJECT, [
          { path: "sign-in.tsx", content: "in", kind: "sign-in", surface: "page" },
          { path: "sign-up.tsx", content: "up", kind: "sign-up", surface: "page" },
        ]),
        { "sign-in.tsx": "" },
      );

      expect(actions).toEqual([
        { type: "skip", path: "sign-in.tsx", skipReason: "Sign-in page already exists" },
        {
          path: "sign-up.tsx",
          type: "create",
          content: "up",
          description: "Create sign-up page with <SignUp /> component",
        },
      ]);
    }),
  );
});
