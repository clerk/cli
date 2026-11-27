import { describe, expect, test } from "bun:test";
import { failureOf } from "../../../test/lib/platform.ts";
import {
  findAction,
  PROJECT,
  planInProject,
  runInProject,
} from "../../../test/lib/scaffold-platform.ts";
import { nuxt } from "./nuxt.ts";
import type { FileAction, ProjectContext } from "./types.ts";

function makeCtx(overrides?: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: PROJECT,
    framework: {
      dep: "nuxt",
      name: "Nuxt",
      sdk: "@clerk/nuxt",
      envVar: "NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
      envFile: ".env" as const,
    },
    typescript: true,
    srcDir: false,
    packageManager: "npm",
    existingClerk: false,
    deps: {},
    envFile: ".env",
    ...overrides,
  };
}

/** The plan for `ctx` over a project holding `files`. */
const plan = async (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(nuxt.scaffold(ctx), files);

const authPage = (component: "SignIn" | "SignUp", wrapper: string) => `<template>
  <div ${wrapper}>
    <${component} />
  </div>
</template>
`;

const ROUTE_VARS = {
  path: ".env",
  type: "modify",
  content: `NUXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in
NUXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up
`,
  description: "Add sign-in/sign-up route env vars",
} satisfies FileAction;

describe("the whole plan", () => {
  test("a Nuxt 4 bootstrap adds the module, header, index page, and app/ pages", async () => {
    expect(
      await plan(makeCtx({ isBootstrap: true, deps: { tailwindcss: "4.0.0" } }), {
        "nuxt.config.ts": "export default defineNuxtConfig({\n  modules: [],\n});\n",
        "app/app.vue": `<template>
  <div>
    <NuxtRouteAnnouncer />
    <NuxtWelcome />
  </div>
</template>
`,
      }),
    ).toEqual({
      actions: [
        {
          path: "nuxt.config.ts",
          type: "modify",
          content: `export default defineNuxtConfig({
  modules: [
    '@clerk/nuxt',],
});
`,
          description: "Add @clerk/nuxt to modules array",
        },
        {
          path: "app/app.vue",
          type: "modify",
          content: `<template>
    <header class="flex h-16 items-center justify-end gap-4 border-b px-4">
      <Show when="signed-out">
        <SignInButton />
        <SignUpButton />
      </Show>
      <Show when="signed-in">
        <UserButton />
      </Show>
    </header>
    <NuxtPage />
</template>
`,
          description: "Replace <NuxtWelcome /> with <NuxtPage /> and add auth header",
        },
        {
          type: "create",
          path: "app/pages/index.vue",
          content: `<template>
  <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: calc(100vh - 65px); font-family: system-ui, sans-serif;">
    <h1>It works!</h1>
    <p>Edit <code>app/pages/index.vue</code> to get started.</p>
  </div>
</template>
`,
          description: "Create index page so the root route renders",
        },
        {
          path: "app/pages/sign-in/[...slug].vue",
          type: "create",
          content: authPage("SignIn", 'class="flex min-h-screen items-center justify-center"'),
          description: "Create sign-in page with <SignIn /> component",
        },
        {
          path: "app/pages/sign-up/[...slug].vue",
          type: "create",
          content: authPage("SignUp", 'class="flex min-h-screen items-center justify-center"'),
          description: "Create sign-up page with <SignUp /> component",
        },
        ROUTE_VARS,
      ],
      postInstructions: [],
    });
  });

  test("a Nuxt 3 init without modules gains the array and the i18n note", async () => {
    const wrapper =
      'style="display:flex;min-height:100vh;align-items:center;justify-content:center"';
    expect(
      await plan(makeCtx({ deps: { "@nuxtjs/i18n": "^9.0.0" } }), {
        "nuxt.config.ts":
          "export default defineNuxtConfig({\n  devtools: { enabled: true },\n});\n",
        "app.vue": "<template>\n  <div>\n    <NuxtWelcome />\n  </div>\n</template>\n",
      }),
    ).toEqual({
      actions: [
        {
          path: "nuxt.config.ts",
          type: "modify",
          content: `export default defineNuxtConfig({
  modules: ['@clerk/nuxt'],
  devtools: { enabled: true },
});
`,
          description: "Add @clerk/nuxt to modules array",
        },
        {
          path: "app.vue",
          type: "modify",
          content: "<template>\n  <div>\n    <NuxtPage />\n  </div>\n</template>\n",
          description: "Replace <NuxtWelcome /> with <NuxtPage /> for file-based routing",
        },
        {
          path: "pages/sign-in/[...slug].vue",
          type: "create",
          content: authPage("SignIn", wrapper),
          description: "Create sign-in page with <SignIn /> component",
        },
        {
          path: "pages/sign-up/[...slug].vue",
          type: "create",
          content: authPage("SignUp", wrapper),
          description: "Create sign-up page with <SignUp /> component",
        },
        ROUTE_VARS,
      ],
      postInstructions: [
        'Use <Show when="signed-in"> and <Show when="signed-out"> components in your app.vue for conditional rendering (auto-imported)',
        "@nuxtjs/i18n handles locale-prefixed routing automatically — no additional page placement needed for sign-in/sign-up",
      ],
    });
  });
});

test("scaffolds all actions for a fresh Nuxt project (Nuxt 3 layout)", async () => {
  const result = await plan(makeCtx(), {
    "nuxt.config.ts": `export default defineNuxtConfig({
  modules: [],
});
`,
  });

  expect(result.actions).toHaveLength(4);

  const config = findAction(result.actions, "nuxt.config.ts");
  expect(config.type).toBe("modify");
  if (config.type === "modify") {
    expect(config.content).toContain("@clerk/nuxt");
    expect(config.content.endsWith("\n")).toBe(true);
  }

  // Nuxt 3 layout: pages at pages/ (no app/ directory)
  const signIn = findAction(result.actions, "pages/sign-in/[...slug].vue");
  expect(signIn.type).toBe("create");
  if (signIn.type === "create") {
    expect(signIn.content).toContain("<template>");
    expect(signIn.content).toContain("SignIn");
  }

  const signUp = findAction(result.actions, "pages/sign-up/[...slug].vue");
  expect(signUp.type).toBe("create");

  const env = findAction(result.actions, ".env");
  expect(env.type).toBe("modify");
  if (env.type === "modify") {
    expect(env.content).toContain("NUXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in");
    expect(env.content).toContain("NUXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up");
  }

  expect(result.postInstructions.length).toBeGreaterThanOrEqual(1);
});

test("scaffolds all actions for a fresh Nuxt project (Nuxt 4 app/ layout)", async () => {
  // Nuxt 4 uses app/ as srcDir by default

  const result = await plan(makeCtx(), {
    "nuxt.config.ts": `export default defineNuxtConfig({
  modules: [],
});
`,
    "app/app.vue": `<template>\n  <NuxtWelcome />\n</template>\n`,
  });

  // app/pages/ for sign-in and sign-up, plus config and env = 4 actions
  // (app.vue replace counts as a 5th)
  const signIn = findAction(result.actions, "app/pages/sign-in/[...slug].vue");
  expect(signIn.type).toBe("create");
  if (signIn.type === "create") {
    expect(signIn.content).toContain("SignIn");
  }

  const signUp = findAction(result.actions, "app/pages/sign-up/[...slug].vue");
  expect(signUp.type).toBe("create");
});

test("detects Nuxt 4 layout via app/ directory even without app/app.vue", async () => {
  // Nuxt 4 project where app.vue was deleted or not generated by the template
  // No app/app.vue — only the app/ directory exists, held open by an
  // unrelated file since in-memory directories exist through their files
  const result = await plan(makeCtx(), { "app/assets/main.css": "" });

  const signIn = result.actions.find((a) => a.path === "app/pages/sign-in/[...slug].vue");
  const signUp = result.actions.find((a) => a.path === "app/pages/sign-up/[...slug].vue");

  expect(signIn).toBeDefined();
  expect(signUp).toBeDefined();
});

test("skips config when @clerk/nuxt already present", async () => {
  const result = await plan(makeCtx(), {
    "nuxt.config.ts": `export default defineNuxtConfig({
  modules: ['@clerk/nuxt'],
});
`,
  });

  expect(findAction(result.actions, "nuxt.config.ts")).toMatchObject({
    type: "skip",
    skipReason: "Already has @clerk/nuxt module",
  });
});

test("skips config when no config file found", async () => {
  const result = await plan(makeCtx());

  expect(findAction(result.actions, "nuxt.config.ts")).toMatchObject({
    type: "skip",
  });
  const action = findAction(result.actions, "nuxt.config.ts");
  if (action.type === "skip") {
    expect(action.skipReason).toContain("No Nuxt config file found");
  }
});

test("skips auth page when it already exists (Nuxt 3 layout)", async () => {
  const result = await plan(makeCtx(), {
    "nuxt.config.ts": `export default defineNuxtConfig({ modules: [] });`,
    "pages/sign-in/[...slug].vue": "<template><div>existing</div></template>",
  });

  expect(findAction(result.actions, "pages/sign-in/[...slug].vue")).toMatchObject({
    type: "skip",
    skipReason: "Sign-in page already exists",
  });
});

test("skips auth page when it already exists (Nuxt 4 app/ layout)", async () => {
  const result = await plan(makeCtx(), {
    "nuxt.config.ts": `export default defineNuxtConfig({ modules: [] });`,
    "app/app.vue": "<template><NuxtPage /></template>",
    "app/pages/sign-in/[...slug].vue": "<template><div>existing</div></template>",
  });

  expect(findAction(result.actions, "app/pages/sign-in/[...slug].vue")).toMatchObject({
    type: "skip",
    skipReason: "Sign-in page already exists",
  });
});

test("skips env vars when already set", async () => {
  const result = await plan(makeCtx(), {
    "nuxt.config.ts": `export default defineNuxtConfig({ modules: [] });`,
    ".env": `NUXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in\nNUXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up\n`,
  });

  expect(findAction(result.actions, ".env")).toMatchObject({
    type: "skip",
    skipReason: "Sign-in/sign-up route vars already set",
  });
});

test("adds i18n post-instruction when @nuxtjs/i18n detected", async () => {
  const result = await plan(makeCtx({ deps: { "@nuxtjs/i18n": "8.0.0" } }), {
    "nuxt.config.ts": `export default defineNuxtConfig({ modules: [] });`,
  });

  expect(result.postInstructions.some((i) => i.includes("@nuxtjs/i18n"))).toBe(true);
});

test("no i18n instruction without @nuxtjs/i18n", async () => {
  const result = await plan(makeCtx({ deps: {} }), {
    "nuxt.config.ts": `export default defineNuxtConfig({ modules: [] });`,
  });

  expect(result.postInstructions.some((i) => i.includes("@nuxtjs/i18n"))).toBe(false);
});

test("adds auth header in app.vue during bootstrap", async () => {
  const result = await plan(makeCtx({ isBootstrap: true, deps: { tailwindcss: "4.0.0" } }), {
    "nuxt.config.ts": `export default defineNuxtConfig({
  modules: [],
});
`,
    "app/app.vue": `<template>
  <div>
    <NuxtRouteAnnouncer />
    <NuxtWelcome />
  </div>
</template>
`,
  });
  const appVue = findAction(result.actions, "app/app.vue");

  expect(appVue.type).toBe("modify");
  if (appVue.type !== "modify") throw new Error("Expected modify action");

  expect(appVue.content).toContain('<Show when="signed-out">');
  expect(appVue.content).toContain("<SignInButton />");
  expect(appVue.content).toContain("<SignUpButton />");
  expect(appVue.content).toContain('<Show when="signed-in">');
  expect(appVue.content).toContain("<UserButton />");
  expect(appVue.content).toContain("<NuxtPage />");
  expect(appVue.content).toContain(
    'class="flex h-16 items-center justify-end gap-4 border-b px-4"',
  );
  // Nuxt auto-imports — no script setup needed
  expect(appVue.content).not.toContain("<script");
  expect(appVue.description).toContain("auth header");
});

test("does not add auth header for non-bootstrap init", async () => {
  const result = await plan(makeCtx(), {
    "nuxt.config.ts": `export default defineNuxtConfig({
  modules: [],
});
`,
    "app/app.vue": `<template>
  <div>
    <NuxtWelcome />
  </div>
</template>
`,
  });
  const appVue = findAction(result.actions, "app/app.vue");

  expect(appVue.type).toBe("modify");
  if (appVue.type !== "modify") throw new Error("Expected modify action");

  expect(appVue.content).toContain("<NuxtPage />");
  expect(appVue.content).not.toContain("<Show");
  expect(appVue.content).not.toContain("<SignInButton");
});

test("omits Show post-instruction when bootstrap includes header", async () => {
  const result = await plan(makeCtx({ isBootstrap: true }), {
    "nuxt.config.ts": `export default defineNuxtConfig({ modules: [] });
`,
    "app/app.vue": `<template>
  <div>
    <NuxtWelcome />
  </div>
</template>
`,
  });

  expect(result.postInstructions.some((i) => i.includes("<Show"))).toBe(false);
});

test("creates index page during bootstrap (Nuxt 4 app/ layout)", async () => {
  const result = await plan(makeCtx({ isBootstrap: true }), {
    "nuxt.config.ts": `export default defineNuxtConfig({ modules: [] });\n`,
    "app/app.vue": `<template>\n  <NuxtWelcome />\n</template>\n`,
  });

  const indexPage = findAction(result.actions, "app/pages/index.vue");
  expect(indexPage.type).toBe("create");
  if (indexPage.type === "create") {
    expect(indexPage.content).toContain("It works!");
    expect(indexPage.content).toContain("app/pages/index.vue");
  }
});

test("skips index page during bootstrap when it already exists", async () => {
  const result = await plan(makeCtx({ isBootstrap: true }), {
    "nuxt.config.ts": `export default defineNuxtConfig({ modules: [] });\n`,
    "app/app.vue": `<template>\n  <NuxtWelcome />\n</template>\n`,
    "app/pages/index.vue": `<template><div>existing</div></template>`,
  });

  const indexPage = findAction(result.actions, "app/pages/index.vue");
  expect(indexPage.type).toBe("skip");
});

test("does not create index page for non-bootstrap init", async () => {
  const result = await plan(makeCtx(), {
    "nuxt.config.ts": `export default defineNuxtConfig({ modules: [] });\n`,
  });

  const indexPage = result.actions.find((a) => a.path.endsWith("index.vue"));
  expect(indexPage).toBeUndefined();
});

test("handles nuxt.config.js variant", async () => {
  const result = await plan(makeCtx(), {
    "nuxt.config.js": `export default defineNuxtConfig({
  modules: [],
});
`,
  });

  const config = findAction(result.actions, "nuxt.config.js");
  expect(config.type).toBe("modify");
});

test.each(["nuxt.config.ts", "app/app.vue", ".env"])(
  "an unreadable %s fails the plan with the file's error",
  async (path) => {
    const exit = await runInProject(
      nuxt.scaffold(makeCtx()),
      {
        "nuxt.config.ts": "export default defineNuxtConfig({});\n",
        "app/app.vue": "<template><NuxtWelcome /></template>\n",
        ".env": "",
      },
      { unreadable: [path] },
    );

    expect(failureOf(exit)).toMatchObject({
      _tag: "ProjectFileError",
      path: `${PROJECT}/${path}`,
    });
  },
);
