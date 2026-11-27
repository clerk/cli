import { Effect } from "effect";
import {
  authComponentName,
  authFileSpecs,
  hasTailwindStyles,
  headerHtmlBlock,
  htmlAuthComponentMarkup,
  indentBlock,
  insertAfterLastImport,
  MISSING_PUBLISHABLE_KEY_ERROR,
  safeAddImport,
  scriptExt,
  SIGN_ROUTE_ENV_VARS,
  srcPrefix,
} from "./templates.js";
import { findFirstFile, readProjectFile, scaffoldAuthFiles, scaffoldEnvVars } from "./helpers.js";
import type { FrameworkScaffold, FileAction, ProjectContext, ScaffoldPlan } from "./types.js";

function findEntryFile(ctx: ProjectContext) {
  const base = srcPrefix(ctx);
  return findFirstFile(ctx.cwd, [`${base}main.ts`, `${base}main.js`]);
}

function addClerkPluginSetup(source: string): string {
  const keyBlock = `\nconst PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;\nif (!PUBLISHABLE_KEY) {\n  throw new Error("${MISSING_PUBLISHABLE_KEY_ERROR}");\n}\n`;
  const useClerk = `app.use(clerkPlugin, { publishableKey: PUBLISHABLE_KEY });`;

  // Handle chained pattern: createApp(App).mount(...) -> split into separate statements
  const chainedPattern = /(createApp\([^)]*\))\.mount\s*\(([^)]*)\)/;
  const withPlugin = chainedPattern.test(source)
    ? source.replace(chainedPattern, `const app = $1;\n${useClerk}\napp.mount($2)`)
    : source.replace(/((\w+)\.mount\s*\()/, `${useClerk}\n$1`);

  return insertAfterLastImport(withPlugin, keyBlock);
}

function newEntryContent(withRouter = false): string {
  const routerImport = withRouter ? `import router from "./router";\n` : "";
  const routerUse = withRouter ? `app.use(router);\n` : "";
  return `import { createApp } from "vue";
import { clerkPlugin } from "@clerk/vue";
import App from "./App.vue";
${routerImport}
const PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;
if (!PUBLISHABLE_KEY) {
  throw new Error("${MISSING_PUBLISHABLE_KEY_ERROR}");
}

const app = createApp(App);
app.use(clerkPlugin, { publishableKey: PUBLISHABLE_KEY });
${routerUse}app.mount("#app");
`;
}

const scaffoldEntry = Effect.fn("vue.scaffoldEntry")(function* (
  ctx: ProjectContext,
  withRouter = false,
) {
  const entryPath = yield* findEntryFile(ctx);

  if (!entryPath) {
    const base = srcPrefix(ctx);
    const ext = scriptExt(ctx);
    return {
      type: "create",
      path: `${base}main.${ext}`,
      content: newEntryContent(withRouter),
      description: "Create entry file with clerkPlugin setup",
    } satisfies FileAction;
  }

  const content = yield* readProjectFile(ctx.cwd, entryPath);

  if (content.includes("clerkPlugin") || content.includes("@clerk/vue")) {
    return {
      type: "skip",
      path: entryPath,
      skipReason: "Already has Clerk plugin",
    } satisfies FileAction;
  }

  let newContent = safeAddImport(content, "@clerk/vue", "clerkPlugin");

  if (withRouter) {
    newContent = insertAfterLastImport(newContent, `\nimport router from "./router";\n`);
  }

  // Add the publishable key constant and app.use() call before app.mount()
  const hasMount = newContent.includes(".mount(");
  if (hasMount) newContent = addClerkPluginSetup(newContent);
  if (hasMount && withRouter)
    newContent = newContent.replace(/(.+\.mount\s*\()/, `app.use(router);\n$1`);

  const description = withRouter
    ? "Add clerkPlugin with publishableKey and vue-router to Vue app"
    : "Add clerkPlugin with publishableKey to Vue app";

  return { path: entryPath, type: "modify", content: newContent, description } satisfies FileAction;
});

function authPageContent(kind: "sign-in" | "sign-up", tailwind: boolean): string {
  const component = authComponentName(kind);
  const content = indentBlock(htmlAuthComponentMarkup(component, tailwind), "  ");
  return `<script setup>
import { ${component} } from "@clerk/vue";
</script>

<template>
${content}
</template>
`;
}

function findRouterFile(ctx: ProjectContext) {
  const base = srcPrefix(ctx);
  const ext = scriptExt(ctx);
  return findFirstFile(ctx.cwd, [`${base}router/index.${ext}`, `${base}router.${ext}`]);
}

function hasSignRoutes(source: string): boolean {
  return source.includes("/sign-in") || source.includes("/sign-up");
}

function addSignRoutes(source: string, viewPrefix: string): string {
  if (hasSignRoutes(source)) {
    return source;
  }

  // Insert sign-in/sign-up routes before the closing ] of the routes array
  return source.replace(
    /(routes:\s*\[)([\s\S]*?)(\s*\])/,
    `$1$2\n    {\n      path: "/sign-in",\n      component: () => import("${viewPrefix}views/sign-in.vue"),\n    },\n    {\n      path: "/sign-up",\n      component: () => import("${viewPrefix}views/sign-up.vue"),\n    },$3`,
  );
}

function newRouterContent(viewPrefix: string): string {
  return `import { createRouter, createWebHistory } from "vue-router";

const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: "/sign-in",
      component: () => import("${viewPrefix}views/sign-in.vue"),
    },
    {
      path: "/sign-up",
      component: () => import("${viewPrefix}views/sign-up.vue"),
    },
  ],
});

export default router;
`;
}

function scaffoldNewRouter(ctx: ProjectContext): FileAction {
  const base = srcPrefix(ctx);
  const ext = scriptExt(ctx);
  return {
    type: "create",
    path: `${base}router/index.${ext}`,
    content: newRouterContent("../"),
    description: "Create vue-router config with sign-in and sign-up routes",
  };
}

const scaffoldAppVue = Effect.fn("vue.scaffoldAppVue")(function* (
  ctx: ProjectContext,
  tailwind: boolean,
) {
  const base = srcPrefix(ctx);
  const appPath = yield* findFirstFile(ctx.cwd, [`${base}App.vue`]);
  if (!appPath) return null;

  if (!ctx.isBootstrap) {
    return {
      path: appPath,
      type: "modify",
      content: `<template>\n  <RouterView />\n</template>\n`,
      description: "Replace template with <RouterView /> for vue-router",
    } satisfies FileAction;
  }

  const header = headerHtmlBlock("    ", tailwind);
  return {
    path: appPath,
    type: "modify",
    content: `<script setup>\nimport { Show, SignInButton, SignUpButton, UserButton } from "@clerk/vue";\n</script>\n\n<template>\n${header}\n    <RouterView />\n</template>\n`,
    description: "Replace template with <RouterView /> and add auth header",
  } satisfies FileAction;
});

const scaffoldRouter = Effect.fn("vue.scaffoldRouter")(function* (ctx: ProjectContext) {
  const routerPath = yield* findRouterFile(ctx);
  if (!routerPath) return null;

  const content = yield* readProjectFile(ctx.cwd, routerPath);

  if (hasSignRoutes(content)) {
    return {
      type: "skip",
      path: routerPath,
      skipReason: "Already has sign-in/sign-up routes",
    } satisfies FileAction;
  }

  const newContent = addSignRoutes(content, routerPath.includes("router/") ? "../" : "./");
  if (newContent === content) return null;

  return {
    path: routerPath,
    type: "modify",
    content: newContent,
    description: "Add sign-in and sign-up routes",
  } satisfies FileAction;
});

export const vue: FrameworkScaffold = {
  name: "Vue",
  dep: "vue",
  minMajorVersion: 3,

  matches: (ctx) => ctx.framework.dep === "vue",

  scaffold: Effect.fn("vue.scaffold")(function* (ctx: ProjectContext) {
    const tailwind = hasTailwindStyles(ctx);
    const base = srcPrefix(ctx);
    const needsRouterBootstrap = ctx.isBootstrap && !ctx.deps["vue-router"];

    const [entryAction, authActions, envAction, routerAction] = yield* Effect.all(
      [
        scaffoldEntry(ctx, needsRouterBootstrap),
        scaffoldAuthFiles(
          ctx.cwd,
          authFileSpecs({
            path: (kind) => `${base}views/${kind}.vue`,
            content: (kind) => authPageContent(kind, tailwind),
            surface: "page",
          }),
        ),
        scaffoldEnvVars(ctx, SIGN_ROUTE_ENV_VARS.vite),
        needsRouterBootstrap ? Effect.succeed(null) : scaffoldRouter(ctx),
      ],
      { concurrency: "unbounded" },
    );

    const actions: FileAction[] = [entryAction, ...authActions, envAction];
    const postInstructions: string[] = [];
    const additionalDeps: string[] = [];

    if (needsRouterBootstrap) {
      actions.push(scaffoldNewRouter(ctx));
      const appVueAction = yield* scaffoldAppVue(ctx, tailwind);
      if (appVueAction) actions.push(appVueAction);
      additionalDeps.push("vue-router");
    } else if (routerAction) {
      actions.push(routerAction);
    } else if (ctx.deps["vue-router"]) {
      postInstructions.push(
        "Add sign-in and sign-up routes to your Vue Router config (e.g., `{ path: '/sign-in', component: () => import('./views/sign-in.vue') }`)",
      );
    }

    return { actions, postInstructions, additionalDeps } satisfies ScaffoldPlan;
  }),
};
