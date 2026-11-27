import { join } from "node:path";
import { Effect } from "effect";
import {
  authFileSpecs,
  hasTailwindStyles,
  jsxAuthPageContent,
  jsxExt,
  safeAddImport,
  SIGN_ROUTE_ENV_VARS,
  srcPrefix,
} from "./templates.js";
import {
  fileExists,
  readProjectFile,
  scaffoldAuthFiles,
  scaffoldEnvVars,
  scaffoldNextjsMiddleware,
} from "./helpers.js";
import { enrichNextjsContext } from "./nextjs-context.js";
import type { FrameworkScaffold, FileAction, ProjectContext, ScaffoldPlan } from "./types.js";

function appWrapperContent(typescript: boolean): string {
  if (typescript) {
    return `import { ClerkProvider } from "@clerk/nextjs";
import type { AppProps } from "next/app";

export default function MyApp({ Component, pageProps }: AppProps) {
  return (
    <ClerkProvider {...pageProps}>
      <Component {...pageProps} />
    </ClerkProvider>
  );
}
`;
  }

  return `import { ClerkProvider } from "@clerk/nextjs";

export default function MyApp({ Component, pageProps }) {
  return (
    <ClerkProvider {...pageProps}>
      <Component {...pageProps} />
    </ClerkProvider>
  );
}
`;
}

const scaffoldApp = Effect.fn("nextjsPages.scaffoldApp")(function* (ctx: ProjectContext) {
  const base = srcPrefix(ctx);
  const ext = jsxExt(ctx);
  const path = `${base}pages/_app.${ext}`;

  if (!(yield* fileExists(join(ctx.cwd, path)))) {
    return {
      path,
      type: "create",
      content: appWrapperContent(ctx.typescript),
      description: "Create _app with ClerkProvider wrapper",
    } satisfies FileAction;
  }

  const content = yield* readProjectFile(ctx.cwd, path);

  if (content.includes("ClerkProvider")) {
    return { type: "skip", path, skipReason: "Already has ClerkProvider" } satisfies FileAction;
  }

  let newContent = safeAddImport(content, "@clerk/nextjs", "ClerkProvider");

  if (newContent.includes("<Component")) {
    newContent = newContent.replace(
      /(<Component\s[^/]*\/>)/,
      "<ClerkProvider {...pageProps}>\n      $1\n    </ClerkProvider>",
    );
  }

  return {
    path,
    type: "modify",
    content: newContent,
    description: "Add ClerkProvider import and wrap Component",
  } satisfies FileAction;
});

function authPagePath(ctx: ProjectContext, kind: "sign-in" | "sign-up"): string {
  return `${srcPrefix(ctx)}pages/${kind}/[[...${kind}]].${jsxExt(ctx)}`;
}

function scaffoldAuthPages(ctx: ProjectContext) {
  const tailwind = hasTailwindStyles(ctx);
  return scaffoldAuthFiles(
    ctx.cwd,
    authFileSpecs({
      path: (kind) => authPagePath(ctx, kind),
      content: (kind) => jsxAuthPageContent(kind, "@clerk/nextjs", tailwind),
      surface: "page",
    }),
  );
}

export const nextjsPages: FrameworkScaffold = {
  name: "Next.js (Pages Router)",
  dep: "next",
  variant: "pages-router",
  minMajorVersion: 13,

  enrichContext: enrichNextjsContext,

  matches: (ctx) => ctx.framework.dep === "next" && ctx.variant === "pages-router",

  scaffold: Effect.fn("nextjsPages.scaffold")(function* (ctx: ProjectContext) {
    const [middlewareAction, appAction, authActions, envAction] = yield* Effect.all(
      [
        scaffoldNextjsMiddleware(ctx),
        scaffoldApp(ctx),
        scaffoldAuthPages(ctx),
        scaffoldEnvVars(ctx, SIGN_ROUTE_ENV_VARS.nextjs),
      ],
      { concurrency: "unbounded" },
    );

    const postInstructions: string[] = [
      "Routes are public by default — protect pages and API routes individually with `getAuth()`. See: https://clerk.com/docs/reference/nextjs/pages-router/get-auth",
    ];

    const hasI18n = Boolean(ctx.deps["next-intl"] || ctx.deps["next-i18next"]);
    if (hasI18n) {
      postInstructions.push(
        "Next.js Pages Router handles i18n routing automatically via next.config.js — no additional page placement needed for sign-in/sign-up",
      );
    }

    return {
      actions: [middlewareAction, appAction, ...authActions, envAction],
      postInstructions,
    } satisfies ScaffoldPlan;
  }),
};
