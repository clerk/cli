import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { failureOf } from "../../../test/lib/platform.ts";
import {
  findAction,
  PROJECT,
  planInProject,
  runInProject,
} from "../../../test/lib/scaffold-platform.ts";
import { vue } from "./vue.ts";
import type { FileAction, ProjectContext } from "./types.ts";

function makeCtx(overrides?: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: PROJECT,
    framework: {
      dep: "vue",
      name: "Vue",
      sdk: "@clerk/vue",
      envVar: "VITE_CLERK_PUBLISHABLE_KEY",
      envFile: ".env.local" as const,
    },
    typescript: true,
    srcDir: true,
    packageManager: "npm",
    existingClerk: false,
    deps: {},
    envFile: ".env",
    ...overrides,
  };
}

/** The plan for `ctx` over a project holding `files`. */
const plan = (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(vue.scaffold(ctx), files);

const CHAINED_ENTRY = `import { createApp } from "vue";
import "./style.css";
import App from "./App.vue";

createApp(App).mount("#app");
`;

const KEY_GUARD = `const PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;
if (!PUBLISHABLE_KEY) {
  throw new Error("Missing VITE_CLERK_PUBLISHABLE_KEY. Add your key to .env.local.\\nRun: 1) clerk auth login  2) clerk link  3) clerk env pull — then restart the dev server.");
}`;

const authPage = (component: "SignIn" | "SignUp") => `<script setup>
import { ${component} } from "@clerk/vue";
</script>

<template>
  <div style="display:flex;min-height:100vh;align-items:center;justify-content:center">
    <${component} />
  </div>
</template>
`;

const AUTH_PAGES: FileAction[] = [
  {
    path: "src/views/sign-in.vue",
    type: "create",
    content: authPage("SignIn"),
    description: "Create sign-in page with <SignIn /> component",
  },
  {
    path: "src/views/sign-up.vue",
    type: "create",
    content: authPage("SignUp"),
    description: "Create sign-up page with <SignUp /> component",
  },
];

const ROUTE_VARS = `VITE_CLERK_SIGN_IN_URL=/sign-in
VITE_CLERK_SIGN_UP_URL=/sign-up
VITE_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL=/
VITE_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL=/
`;

describe("the whole plan", () => {
  it.effect("a create-vite project gets the plugin, auth pages, and route vars", () =>
    Effect.gen(function* () {
      expect(yield* plan(makeCtx(), { "src/main.ts": CHAINED_ENTRY })).toEqual({
        actions: [
          {
            path: "src/main.ts",
            type: "modify",
            content: `import { clerkPlugin } from "@clerk/vue";
import { createApp } from "vue";
import "./style.css";
import App from "./App.vue";

${KEY_GUARD}

const app = createApp(App);
app.use(clerkPlugin, { publishableKey: PUBLISHABLE_KEY });
app.mount("#app");
`,
            description: "Add clerkPlugin with publishableKey to Vue app",
          },
          ...AUTH_PAGES,
          {
            path: ".env",
            type: "modify",
            content: ROUTE_VARS,
            description: "Add sign-in/sign-up route env vars",
          },
        ],
        postInstructions: [],
        additionalDeps: [],
      });
    }),
  );

  it.effect("a bootstrap without vue-router adds the router and its dependency", () =>
    Effect.gen(function* () {
      expect(
        yield* plan(makeCtx({ isBootstrap: true }), {
          "src/main.ts": CHAINED_ENTRY,
          "src/App.vue": "<template>\n  <HelloWorld />\n</template>\n",
        }),
      ).toEqual({
        actions: [
          {
            path: "src/main.ts",
            type: "modify",
            content: `import { clerkPlugin } from "@clerk/vue";
import { createApp } from "vue";
import "./style.css";
import App from "./App.vue";

import router from "./router";

${KEY_GUARD}

const app = createApp(App);
app.use(clerkPlugin, { publishableKey: PUBLISHABLE_KEY });
app.use(router);
app.mount("#app");
`,
            description: "Add clerkPlugin with publishableKey and vue-router to Vue app",
          },
          ...AUTH_PAGES,
          {
            path: ".env",
            type: "modify",
            content: ROUTE_VARS,
            description: "Add sign-in/sign-up route env vars",
          },
          {
            type: "create",
            path: "src/router/index.ts",
            content: `import { createRouter, createWebHistory } from "vue-router";

const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: "/sign-in",
      component: () => import("../views/sign-in.vue"),
    },
    {
      path: "/sign-up",
      component: () => import("../views/sign-up.vue"),
    },
  ],
});

export default router;
`,
            description: "Create vue-router config with sign-in and sign-up routes",
          },
          {
            path: "src/App.vue",
            type: "modify",
            content: `<script setup>
import { Show, SignInButton, SignUpButton, UserButton } from "@clerk/vue";
</script>

<template>
    <header style="display: flex; height: 64px; align-items: center; justify-content: flex-end; gap: 16px; border-bottom: 1px solid #e5e7eb; padding: 0 16px;">
      <Show when="signed-out">
        <SignInButton />
        <SignUpButton />
      </Show>
      <Show when="signed-in">
        <UserButton />
      </Show>
    </header>
    <RouterView />
</template>
`,
            description: "Replace template with <RouterView /> and add auth header",
          },
        ],
        postInstructions: [],
        additionalDeps: ["vue-router"],
      });
    }),
  );

  it.effect("an existing router gains the sign routes beside the project's env", () =>
    Effect.gen(function* () {
      expect(
        yield* plan(makeCtx({ deps: { "vue-router": "^4.0.0" } }), {
          "src/main.ts": `import { createApp } from "vue";
import App from "./App.vue";
import router from "./router";

const app = createApp(App);
app.use(router);
app.mount("#app");
`,
          "src/router/index.ts": `import { createRouter, createWebHistory } from "vue-router";

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: "/", name: "home", component: () => import("../views/HomeView.vue") },
  ],
});

export default router;
`,
          ".env": "VITE_API_URL=http://localhost:3000\n",
        }),
      ).toEqual({
        actions: [
          {
            path: "src/main.ts",
            type: "modify",
            content: `import { clerkPlugin } from "@clerk/vue";
import { createApp } from "vue";
import App from "./App.vue";
import router from "./router";

${KEY_GUARD}

const app = createApp(App);
app.use(router);
app.use(clerkPlugin, { publishableKey: PUBLISHABLE_KEY });
app.mount("#app");
`,
            description: "Add clerkPlugin with publishableKey to Vue app",
          },
          ...AUTH_PAGES,
          {
            path: ".env",
            type: "modify",
            content: `VITE_API_URL=http://localhost:3000

# Clerk
${ROUTE_VARS}`,
            description: "Add sign-in/sign-up route env vars",
          },
          {
            path: "src/router/index.ts",
            type: "modify",
            content: `import { createRouter, createWebHistory } from "vue-router";

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: "/", name: "home", component: () => import("../views/HomeView.vue") },
    {
      path: "/sign-in",
      component: () => import("../views/sign-in.vue"),
    },
    {
      path: "/sign-up",
      component: () => import("../views/sign-up.vue"),
    },
  ],
});

export default router;
`,
            description: "Add sign-in and sign-up routes",
          },
        ],
        postInstructions: [],
        additionalDeps: [],
      });
    }),
  );
});

it.effect("modifies entry file for a fresh Vue project", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/main.ts": `import { createApp } from "vue";
import App from "./App.vue";

const app = createApp(App);
app.mount("#app");
`,
    });

    const entry = findAction(result.actions, "src/main.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain("clerkPlugin");
      expect(entry.content).toContain("@clerk/vue");
      expect(entry.content).toContain("PUBLISHABLE_KEY");
      expect(entry.content).toContain("app.use(clerkPlugin");
      expect(entry.content).toContain('.mount("#app")');
    }
  }),
);

it.effect("skips when entry already has clerkPlugin", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/main.ts": `import { createApp } from "vue";
import { clerkPlugin } from "@clerk/vue";
const app = createApp(App);
app.use(clerkPlugin, { publishableKey: "pk_test_123" });
app.mount("#app");
`,
    });

    expect(findAction(result.actions, "src/main.ts")).toMatchObject({
      type: "skip",
      skipReason: "Already has Clerk plugin",
    });
  }),
);

it.effect("skips when entry already imports @clerk/vue", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/main.ts": `import { createApp } from "vue";
import something from "@clerk/vue";
const app = createApp(App);
app.mount("#app");
`,
    });

    expect(findAction(result.actions, "src/main.ts")).toMatchObject({
      type: "skip",
      skipReason: "Already has Clerk plugin",
    });
  }),
);

it.effect("handles chained createApp().mount() pattern from create-vite", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/main.ts": `import { createApp } from "vue";
import "./style.css";
import App from "./App.vue";

createApp(App).mount("#app");
`,
    });

    const entry = findAction(result.actions, "src/main.ts");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain("clerkPlugin");
      expect(entry.content).toContain("app.use(clerkPlugin");
      expect(entry.content).toContain('.mount("#app")');
      // Should split chained call into separate statements
      expect(entry.content).toContain("const app = createApp(App)");
      expect(entry.content).not.toContain("createApp(App).mount");
    }
  }),
);

it.effect("creates entry file when none exists", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx());

    const entry = findAction(result.actions, "src/main.ts");
    expect(entry.type).toBe("create");
    if (entry.type === "create") {
      expect(entry.content).toContain("clerkPlugin");
      expect(entry.content).toContain("@clerk/vue");
      expect(entry.content).toContain("PUBLISHABLE_KEY");
      expect(entry.content).toContain('.mount("#app")');
    }

    // Auth pages and env should still be scaffolded
    expect(findAction(result.actions, "src/views/sign-in.vue").type).toBe("create");
    expect(findAction(result.actions, "src/views/sign-up.vue").type).toBe("create");
    expect(findAction(result.actions, ".env").type).toBe("modify");

    // No post-instruction about entry file since it was created
    expect(result.postInstructions.some((i) => i.includes("@clerk/vue"))).toBe(false);
  }),
);

it.effect("creates sign-in and sign-up pages", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/main.ts": `import { createApp } from "vue";
import App from "./App.vue";
const app = createApp(App);
app.mount("#app");
`,
    });

    const signIn = findAction(result.actions, "src/views/sign-in.vue");
    expect(signIn.type).toBe("create");
    if (signIn.type === "create") {
      expect(signIn.content).toContain("<SignIn />");
      expect(signIn.content).toContain('@clerk/vue"');
      expect(signIn.content).toContain("<script setup>");
      expect(signIn.content).toContain("<template>");
    }

    const signUp = findAction(result.actions, "src/views/sign-up.vue");
    expect(signUp.type).toBe("create");
    if (signUp.type === "create") {
      expect(signUp.content).toContain("<SignUp />");
      expect(signUp.content).toContain('@clerk/vue"');
    }
  }),
);

it.effect("skips auth pages when they already exist", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/views/sign-in.vue": "<template>existing</template>",
      "src/views/sign-up.vue": "<template>existing</template>",
    });

    expect(findAction(result.actions, "src/views/sign-in.vue")).toMatchObject({
      type: "skip",
      skipReason: "Sign-in page already exists",
    });
    expect(findAction(result.actions, "src/views/sign-up.vue")).toMatchObject({
      type: "skip",
      skipReason: "Sign-up page already exists",
    });
  }),
);

it.effect("scaffolds env vars with VITE_ prefix", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx());

    const envAction = findAction(result.actions, ".env");
    expect(envAction.type).toBe("modify");
    if (envAction.type === "modify") {
      expect(envAction.content).toContain("VITE_CLERK_SIGN_IN_URL");
      expect(envAction.content).toContain("VITE_CLERK_SIGN_UP_URL");
    }
  }),
);

it.effect("uses tailwind classes when tailwindcss is a dependency", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ deps: { tailwindcss: "^3.0.0" } }));

    const signIn = findAction(result.actions, "src/views/sign-in.vue");
    if (signIn.type === "create") {
      expect(signIn.content).toContain("flex min-h-screen items-center justify-center");
    }
  }),
);

it.effect("uses inline styles when no tailwind", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx());

    const signIn = findAction(result.actions, "src/views/sign-in.vue");
    if (signIn.type === "create") {
      expect(signIn.content).toContain("style=");
      expect(signIn.content).not.toContain("class=");
    }
  }),
);

it.effect("uses main.js when typescript is false", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ typescript: false }), {
      "src/main.js": `import { createApp } from "vue";
import App from "./App.vue";
const app = createApp(App);
app.mount("#app");
`,
    });

    const entry = findAction(result.actions, "src/main.js");
    expect(entry.type).toBe("modify");
    if (entry.type === "modify") {
      expect(entry.content).toContain("clerkPlugin");
    }
  }),
);

it.effect("finds root main.ts when srcDir is false", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ srcDir: false }), {
      "main.ts": `import { createApp } from "vue";
import App from "./App.vue";
const app = createApp(App);
app.mount("#app");
`,
    });

    const entry = findAction(result.actions, "main.ts");
    expect(entry.type).toBe("modify");

    // Auth pages should be at views/ (no src/ prefix)
    expect(findAction(result.actions, "views/sign-in.vue").type).toBe("create");
    expect(findAction(result.actions, "views/sign-up.vue").type).toBe("create");
  }),
);

it.effect("includes vue-router post-instruction only when vue-router is a dep", () =>
  Effect.gen(function* () {
    const withRouter = yield* plan(makeCtx({ deps: { "vue-router": "^4.0.0" } }));
    expect(withRouter.postInstructions.some((i) => i.includes("Vue Router"))).toBe(true);

    const withoutRouter = yield* plan(makeCtx());
    expect(withoutRouter.postInstructions.some((i) => i.includes("Vue Router"))).toBe(false);
  }),
);

it.effect("modifies router file to add sign-in and sign-up routes", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ deps: { "vue-router": "^4.0.0" } }), {
      "src/router/index.ts": `import { createRouter, createWebHistory } from "vue-router";

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: "/", name: "home", component: () => import("../views/HomeView.vue") },
  ],
});

export default router;
`,
    });

    const routerAction = findAction(result.actions, "src/router/index.ts");
    expect(routerAction.type).toBe("modify");
    if (routerAction.type === "modify") {
      expect(routerAction.content).toContain("/sign-in");
      expect(routerAction.content).toContain("/sign-up");
      expect(routerAction.content).toContain("../views/sign-in.vue");
    }

    // No post-instruction since router was modified
    expect(result.postInstructions.some((i) => i.includes("Vue Router"))).toBe(false);
  }),
);

it.effect("skips router when sign routes already exist", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ deps: { "vue-router": "^4.0.0" } }), {
      "src/router/index.ts": `import { createRouter, createWebHistory } from "vue-router";

const router = createRouter({
  routes: [
    { path: "/sign-in", component: () => import("../views/sign-in.vue") },
    { path: "/sign-up", component: () => import("../views/sign-up.vue") },
  ],
});

export default router;
`,
    });

    expect(findAction(result.actions, "src/router/index.ts")).toMatchObject({
      type: "skip",
      skipReason: "Already has sign-in/sign-up routes",
    });
  }),
);

it.effect("skips router when only one sign route exists (no duplication)", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ deps: { "vue-router": "^4.0.0" } }), {
      "src/router/index.ts": `import { createRouter, createWebHistory } from "vue-router";

const router = createRouter({
  routes: [
    { path: "/sign-in", component: () => import("../views/sign-in.vue") },
  ],
});

export default router;
`,
    });

    expect(findAction(result.actions, "src/router/index.ts")).toMatchObject({
      type: "skip",
      skipReason: "Already has sign-in/sign-up routes",
    });
  }),
);

it.effect("adds auth header in App.vue during bootstrap with Tailwind", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ isBootstrap: true, deps: { tailwindcss: "4.0.0" } }), {
      "src/main.ts": `import { createApp } from "vue";
import App from "./App.vue";

createApp(App).mount("#app");
`,
      "src/App.vue": `<template>
  <HelloWorld />
</template>
`,
    });
    const appVue = findAction(result.actions, "src/App.vue");

    expect(appVue.type).toBe("modify");
    if (appVue.type !== "modify") throw new Error("Expected modify action");

    expect(appVue.content).toContain('<Show when="signed-out">');
    expect(appVue.content).toContain("<SignInButton />");
    expect(appVue.content).toContain("<SignUpButton />");
    expect(appVue.content).toContain('<Show when="signed-in">');
    expect(appVue.content).toContain("<UserButton />");
    expect(appVue.content).toContain(
      'class="flex h-16 items-center justify-end gap-4 border-b px-4"',
    );
    expect(appVue.content).toContain("@clerk/vue");
    expect(appVue.content).toContain("<RouterView />");
    expect(appVue.description).toContain("auth header");
  }),
);

it.effect("uses plain styles for auth header in Vue when no Tailwind", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ isBootstrap: true, deps: {} }), {
      "src/main.ts": `import { createApp } from "vue";
import App from "./App.vue";

createApp(App).mount("#app");
`,
      "src/App.vue": `<template>
  <HelloWorld />
</template>
`,
    });
    const appVue = findAction(result.actions, "src/App.vue");

    expect(appVue.type).toBe("modify");
    if (appVue.type !== "modify") throw new Error("Expected modify action");

    expect(appVue.content).toContain('style="display: flex;');
    expect(appVue.content).not.toContain('class="flex');
  }),
);

it.effect.each(["src/main.ts", "src/router/index.ts"])(
  "an unreadable %s fails the plan with the file's error",
  (path) =>
    Effect.gen(function* () {
      const exit = yield* runInProject(
        vue.scaffold(makeCtx({ deps: { "vue-router": "^4.0.0" } })),
        { "src/main.ts": CHAINED_ENTRY, "src/router/index.ts": "export default {};\n" },
        { unreadable: [path] },
      );

      expect(failureOf(exit)).toMatchObject({
        _tag: "ProjectFileError",
        path: `${PROJECT}/${path}`,
      });
    }),
);
