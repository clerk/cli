import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { failureOf } from "../../../test/lib/platform.ts";
import {
  findAction,
  PROJECT,
  planInProject,
  runInProject,
} from "../../../test/lib/scaffold-platform.ts";
import { astro } from "./astro.ts";
import type { FileAction, ProjectContext } from "./types.ts";

function makeCtx(overrides?: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: PROJECT,
    framework: {
      dep: "astro",
      name: "Astro",
      sdk: "@clerk/astro",
      envVar: "PUBLIC_CLERK_PUBLISHABLE_KEY",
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
const plan = (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(astro.scaffold(ctx), files);

const authPage = (component: "SignIn" | "SignUp") => `---
import { ${component} } from "@clerk/astro/components";
---

<div style="display:flex;min-height:100vh;align-items:center;justify-content:center">
  <${component} />
</div>
`;

const PAGES_AND_VARS: FileAction[] = [
  {
    path: "src/pages/sign-in.astro",
    type: "create",
    content: authPage("SignIn"),
    description: "Create sign-in page with <SignIn /> component",
  },
  {
    path: "src/pages/sign-up.astro",
    type: "create",
    content: authPage("SignUp"),
    description: "Create sign-up page with <SignUp /> component",
  },
  {
    path: ".env",
    type: "modify",
    content: "PUBLIC_CLERK_SIGN_IN_URL=/sign-in\nPUBLIC_CLERK_SIGN_UP_URL=/sign-up\n",
    description: "Add sign-in/sign-up route env vars",
  },
];

const SSR_STEP =
  "Ensure your Astro config has `output: 'server'` and an SSR adapter (e.g., @astrojs/node)";

describe("the whole plan", () => {
  it.effect("a bootstrap adds the integration, SSR output, middleware, and header", () =>
    Effect.gen(function* () {
      expect(
        yield* plan(makeCtx({ isBootstrap: true }), {
          "astro.config.mjs": `import { defineConfig } from "astro/config";

export default defineConfig({
  integrations: [],
});
`,
          "src/layouts/Layout.astro": `---
---

<html lang="en">
\t<body>
\t\t<slot />
\t</body>
</html>
`,
        }),
      ).toEqual({
        actions: [
          {
            path: "astro.config.mjs",
            type: "modify",
            content: `import clerk from "@clerk/astro";
import { defineConfig } from "astro/config";

export default defineConfig({
  output: "server",
  integrations: [clerk(), ],
});
`,
            description: "Add clerk() to integrations, import, and enable SSR output",
          },
          {
            path: "src/middleware.ts",
            type: "create",
            content: `import { clerkMiddleware } from "@clerk/astro/server";

export const onRequest = clerkMiddleware();
`,
            description: "Create Clerk middleware with onRequest export",
          },
          {
            path: "src/layouts/Layout.astro",
            type: "modify",
            content: `---
import { Show, SignInButton, SignUpButton, UserButton } from "@clerk/astro/components";
---

<html lang="en">
\t<body>
\t\t<header style="display: flex; height: 64px; align-items: center; justify-content: flex-end; gap: 16px; border-bottom: 1px solid #e5e7eb; padding: 0 16px;">
\t\t  <Show when="signed-out">
\t\t    <SignInButton />
\t\t    <SignUpButton />
\t\t  </Show>
\t\t  <Show when="signed-in">
\t\t    <UserButton />
\t\t  </Show>
\t\t</header>

\t\t<slot />
\t</body>
</html>
`,
            description: "Add auth header with Clerk components to layout",
          },
          ...PAGES_AND_VARS,
        ],
        postInstructions: [SSR_STEP],
      });
    }),
  );

  it.effect("an i18n project keeps its middleware and is told about locale pages", () =>
    Effect.gen(function* () {
      expect(
        yield* plan(makeCtx(), {
          "astro.config.mjs": `import { defineConfig } from "astro/config";
import react from "@astrojs/react";

export default defineConfig({
  integrations: [react()],
  i18n: { defaultLocale: "en", locales: ["en", "fr"] },
});
`,
          "src/middleware.ts": "export const onRequest = (_context, next) => next();\n",
        }),
      ).toEqual({
        actions: [
          {
            path: "astro.config.mjs",
            type: "modify",
            content: `import clerk from "@clerk/astro";
import { defineConfig } from "astro/config";
import react from "@astrojs/react";

export default defineConfig({
  integrations: [clerk(), react()],
  i18n: { defaultLocale: "en", locales: ["en", "fr"] },
});
`,
            description: "Add clerk() to integrations and import",
          },
          {
            type: "skip",
            path: "src/middleware.ts",
            skipReason: "Existing middleware found — add clerkMiddleware() manually",
          },
          ...PAGES_AND_VARS,
        ],
        postInstructions: [
          SSR_STEP,
          "Your project uses i18n routing — create sign-in/sign-up pages in each locale folder (e.g., src/pages/en/sign-in.astro)",
        ],
      });
    }),
  );
});

it.effect("scaffolds all actions for a fresh Astro project", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";

export default defineConfig({
  integrations: [],
});
`,
    });

    expect(result.actions).toHaveLength(5);

    const config = findAction(result.actions, "astro.config.mjs");
    expect(config.type).toBe("modify");
    if (config.type === "modify") {
      expect(config.content).toContain("clerk");
      expect(config.content).toContain("@clerk/astro");
      expect(config.content.endsWith("\n")).toBe(true);
    }

    const mw = findAction(result.actions, "src/middleware.ts");
    expect(mw.type).toBe("create");
    if (mw.type === "create") {
      expect(mw.content).toContain("clerkMiddleware");
      expect(mw.content).toContain("onRequest");
    }

    const signIn = findAction(result.actions, "src/pages/sign-in.astro");
    expect(signIn.type).toBe("create");
    if (signIn.type === "create") {
      expect(signIn.content).toContain("SignIn");
    }

    const signUp = findAction(result.actions, "src/pages/sign-up.astro");
    expect(signUp.type).toBe("create");

    const env = findAction(result.actions, ".env");
    expect(env.type).toBe("modify");
    if (env.type === "modify") {
      expect(env.content).toContain("PUBLIC_CLERK_SIGN_IN_URL=/sign-in");
      expect(env.content).toContain("PUBLIC_CLERK_SIGN_UP_URL=/sign-up");
    }

    // Always includes SSR adapter post-instruction
    expect(result.postInstructions.some((i) => i.includes("output: 'server'"))).toBe(true);
  }),
);

it.effect("skips config when @clerk/astro already present", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";
import clerk from "@clerk/astro";

export default defineConfig({
  integrations: [clerk()],
});
`,
    });

    expect(findAction(result.actions, "astro.config.mjs")).toMatchObject({
      type: "skip",
      skipReason: "Already has @clerk/astro integration",
    });
  }),
);

it.effect("skips config when no config file found", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx());

    expect(findAction(result.actions, "astro.config.mjs")).toMatchObject({
      type: "skip",
    });
    const action = findAction(result.actions, "astro.config.mjs");
    if (action.type === "skip") {
      expect(action.skipReason).toContain("No Astro config file found");
    }
  }),
);

it.effect("skips middleware when already has Clerk", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";
export default defineConfig({ integrations: [] });
`,
      "src/middleware.ts": `import { clerkMiddleware } from "@clerk/astro/server";
export const onRequest = clerkMiddleware();
`,
    });

    expect(findAction(result.actions, "src/middleware.ts")).toMatchObject({
      type: "skip",
      skipReason: "Already has Clerk middleware",
    });
  }),
);

it.effect("skips middleware when existing non-Clerk middleware found", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";
export default defineConfig({ integrations: [] });
`,
      "src/middleware.ts": `export const onRequest = (context, next) => {
  return next();
};
`,
    });

    expect(findAction(result.actions, "src/middleware.ts")).toMatchObject({
      type: "skip",
      skipReason: "Existing middleware found — add clerkMiddleware() manually",
    });
  }),
);

it.effect("skips auth page when it already exists", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";
export default defineConfig({ integrations: [] });
`,
      "src/pages/sign-in.astro": "---\n---\n<div>existing</div>",
    });

    expect(findAction(result.actions, "src/pages/sign-in.astro")).toMatchObject({
      type: "skip",
      skipReason: "Sign-in page already exists",
    });
  }),
);

it.effect("skips env vars when already set", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";
export default defineConfig({ integrations: [] });
`,
      ".env": `PUBLIC_CLERK_SIGN_IN_URL=/sign-in\nPUBLIC_CLERK_SIGN_UP_URL=/sign-up\n`,
    });

    expect(findAction(result.actions, ".env")).toMatchObject({
      type: "skip",
      skipReason: "Sign-in/sign-up route vars already set",
    });
  }),
);

it.effect("adds i18n post-instruction when i18n config detected", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";

export default defineConfig({
  integrations: [],
  i18n: {
    defaultLocale: "en",
    locales: ["en", "es"],
  },
});
`,
    });

    expect(result.postInstructions.some((i) => i.includes("locale"))).toBe(true);
  }),
);

it.effect("no i18n post-instruction without i18n config", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";

export default defineConfig({
  integrations: [],
});
`,
    });

    // The only post-instruction should be about SSR, not i18n
    expect(result.postInstructions.some((i) => i.includes("locale"))).toBe(false);
  }),
);

it.effect("adds auth header in layout during bootstrap", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ isBootstrap: true, deps: { tailwindcss: "4.0.0" } }), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";
export default defineConfig({ integrations: [] });
`,
      "src/layouts/Layout.astro": `---
---

<html lang="en">
\t<body>
\t\t<slot />
\t</body>
</html>
`,
    });
    const layout = findAction(result.actions, "src/layouts/Layout.astro");

    expect(layout.type).toBe("modify");
    if (layout.type !== "modify") throw new Error("Expected modify action");

    expect(layout.content).toContain('<Show when="signed-out">');
    expect(layout.content).toContain("<SignInButton />");
    expect(layout.content).toContain("<SignUpButton />");
    expect(layout.content).toContain('<Show when="signed-in">');
    expect(layout.content).toContain("<UserButton />");
    expect(layout.content).toContain(
      'class="flex h-16 items-center justify-end gap-4 border-b px-4"',
    );
    expect(layout.content).toContain("@clerk/astro/components");
    expect(layout.description).toContain("auth header");
  }),
);

it.effect("does not add auth header for non-bootstrap init", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";
export default defineConfig({ integrations: [] });
`,
      "src/layouts/Layout.astro": `<html lang="en">
\t<body>
\t\t<slot />
\t</body>
</html>
`,
    });

    const layoutAction = result.actions.find((a) => a.path === "src/layouts/Layout.astro");
    expect(layoutAction).toBeUndefined();
  }),
);

it.effect("uses plain styles for auth header in Astro when no Tailwind", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ isBootstrap: true, deps: {} }), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";
export default defineConfig({ integrations: [] });
`,
      "src/layouts/Layout.astro": `---
---

<html lang="en">
\t<body>
\t\t<slot />
\t</body>
</html>
`,
    });
    const layout = findAction(result.actions, "src/layouts/Layout.astro");

    expect(layout.type).toBe("modify");
    if (layout.type !== "modify") throw new Error("Expected modify action");

    expect(layout.content).toContain('style="display: flex;');
    expect(layout.content).not.toContain('class="flex');
  }),
);

it.effect("uses .js extension when typescript is false", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ typescript: false }), {
      "astro.config.mjs": `import { defineConfig } from "astro/config";
export default defineConfig({ integrations: [] });
`,
    });

    findAction(result.actions, "src/middleware.js");
  }),
);

it.effect.each(["astro.config.mjs", "src/middleware.ts", "src/layouts/Layout.astro"])(
  "an unreadable %s fails the plan with the file's error",
  (path) =>
    Effect.gen(function* () {
      const exit = yield* runInProject(
        astro.scaffold(makeCtx({ isBootstrap: true })),
        {
          "astro.config.mjs": "export default defineConfig({});\n",
          "src/middleware.ts": "export const onRequest = () => {};\n",
          "src/layouts/Layout.astro": "<slot />\n",
        },
        { unreadable: [path] },
      );

      expect(failureOf(exit)).toMatchObject({
        _tag: "ProjectFileError",
        path: `${PROJECT}/${path}`,
      });
    }),
);
