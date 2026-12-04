import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Exit } from "effect";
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
  test.each([
    ["a file", "src/main.tsx", true],
    ["a directory", "src", false],
    ["a missing path", "src/missing.tsx", false],
  ])("is %s -> %p", async (_, path, expected) => {
    const exists = await planInProject(fileExists(join(PROJECT, path)), {
      "src/main.tsx": "",
    });
    expect(exists).toBe(expected);
  });
});

describe("dirExists", () => {
  test.each([
    ["a directory", "src", true],
    ["a file", "src/main.tsx", false],
    ["a missing path", "lib", false],
  ])("is %s -> %p", async (_, path, expected) => {
    const exists = await planInProject(dirExists(join(PROJECT, path)), { "src/main.tsx": "" });
    expect(exists).toBe(expected);
  });
});

describe("findFirstFile", () => {
  test("returns the first candidate that is a file", async () => {
    const found = await planInProject(
      findFirstFile(PROJECT, ["src/main.jsx", "src", "src/main.tsx", "main.tsx"]),
      { "src/main.tsx": "", "main.tsx": "" },
    );
    expect(found).toBe("src/main.tsx");
  });

  test("returns null when no candidate exists", async () => {
    expect(await planInProject(findFirstFile(PROJECT, ["src/main.tsx"]))).toBeNull();
  });
});

describe("findFirstDirMatch", () => {
  const locale = (entry: string) => (/^\[\w+\]$/.test(entry) ? entry : null);

  test("returns the first entry the matcher accepts", async () => {
    const found = await planInProject(findFirstDirMatch(PROJECT, "app", locale), {
      "app/layout.tsx": "",
      "app/[locale]/page.tsx": "",
    });
    expect(found).toBe("[locale]");
  });

  test("returns null when the directory doesn't exist", async () => {
    expect(await planInProject(findFirstDirMatch(PROJECT, "app", locale))).toBeNull();
  });
});

describe("readProjectFile", () => {
  test("reads a project file", async () => {
    expect(
      await planInProject(readProjectFile(PROJECT, "src/main.tsx"), { "src/main.tsx": "x" }),
    ).toBe("x");
  });

  test("an unreadable file fails as a project file error", async () => {
    const exit = await runInProject(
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
  });
});

describe("scaffoldEnvVars", () => {
  const vars = { VITE_CLERK_SIGN_IN_URL: "/sign-in", VITE_CLERK_SIGN_UP_URL: "/sign-up" };

  test("creates the env file's contents when it doesn't exist", async () => {
    expect(await planInProject(scaffoldEnvVars(ctx(), vars))).toEqual({
      path: ".env",
      type: "modify",
      content: "VITE_CLERK_SIGN_IN_URL=/sign-in\nVITE_CLERK_SIGN_UP_URL=/sign-up\n",
      description: "Add sign-in/sign-up route env vars",
    });
  });

  test("merges into an existing env file", async () => {
    expect(
      await planInProject(scaffoldEnvVars(ctx(), vars), {
        ".env": "# keys\nVITE_CLERK_SIGN_IN_URL=/login\n",
      }),
    ).toEqual({
      path: ".env",
      type: "modify",
      content: "# keys\nVITE_CLERK_SIGN_IN_URL=/sign-in\nVITE_CLERK_SIGN_UP_URL=/sign-up\n",
      description: "Add sign-in/sign-up route env vars",
    });
  });

  test("skips when every var is already set", async () => {
    expect(
      await planInProject(scaffoldEnvVars(ctx(), vars), {
        ".env": "VITE_CLERK_SIGN_IN_URL=/a\nVITE_CLERK_SIGN_UP_URL=/b\n",
      }),
    ).toEqual({
      type: "skip",
      path: ".env",
      skipReason: "Sign-in/sign-up route vars already set",
    });
  });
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

  test("modifies the first config file found", async () => {
    expect(
      await planInProject(scaffoldConfigFile(PROJECT, options), {
        "astro.config.mjs": "export default {};\n",
      }),
    ).toEqual({
      path: "astro.config.mjs",
      type: "modify",
      content: "// clerk\nexport default {};\n",
      description: "Add Clerk integration",
    });
  });

  test("skips a config file that already has Clerk", async () => {
    expect(
      await planInProject(scaffoldConfigFile(PROJECT, options), {
        "astro.config.ts": 'import clerk from "@clerk/astro";\n',
      }),
    ).toEqual({
      type: "skip",
      path: "astro.config.ts",
      skipReason: "Already has Clerk integration",
    });
  });

  test("returns the missing action when there is no config file", async () => {
    expect(await planInProject(scaffoldConfigFile(PROJECT, options))).toBeNull();
  });
});

describe("scaffoldAuthFile", () => {
  test("creates an auth page that doesn't exist", async () => {
    expect(
      await planInProject(
        scaffoldAuthFile(PROJECT, "src/pages/sign-in.astro", "<SignIn />", "sign-in", "page"),
      ),
    ).toEqual({
      path: "src/pages/sign-in.astro",
      type: "create",
      content: "<SignIn />",
      description: "Create sign-in page with <SignIn /> component",
    });
  });

  test("skips an auth route that already exists", async () => {
    expect(
      await planInProject(
        scaffoldAuthFile(PROJECT, "app/routes/sign-up.tsx", "<SignUp />", "sign-up", "route"),
        { "app/routes/sign-up.tsx": "" },
      ),
    ).toEqual({
      type: "skip",
      path: "app/routes/sign-up.tsx",
      skipReason: "Sign-up route already exists",
    });
  });
});

describe("scaffoldAuthFiles", () => {
  test("plans each spec in order", async () => {
    const actions = await planInProject(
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
  });
});
