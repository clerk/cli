import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { failureOf } from "../../../test/lib/platform.ts";
import {
  findAction,
  PROJECT,
  planInProject,
  runInProject,
} from "../../../test/lib/scaffold-platform.ts";
import { nextjsPages } from "./nextjs-pages.ts";
import type { ProjectContext } from "./types.ts";

/** A created auth page rendering `component` without Tailwind. */
const authPage = (component: "SignIn" | "SignUp") =>
  [
    `import { ${component} } from "@clerk/nextjs";`,
    "",
    `export default function ${component}Page() {`,
    "  return (",
    '    <div style={{ display: "flex", minHeight: "100vh", alignItems: "center", justifyContent: "center" }}>',
    `      <${component} />`,
    "    </div>",
    "  );",
    "}",
    "",
  ].join("\n");

function makeCtx(overrides?: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: PROJECT,
    framework: {
      dep: "next",
      name: "Next.js",
      sdk: "@clerk/nextjs",
      envVar: "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
      envFile: ".env" as const,
    },
    variant: "pages-router",
    typescript: true,
    srcDir: false,
    packageManager: "npm",
    existingClerk: false,
    deps: {},
    layoutPath: null,
    envFile: ".env.local",
    middlewareBasename: "middleware",
    ...overrides,
  };
}

/** The plan for `ctx` over a project holding `files`. */
const scaffold = (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(nextjsPages.scaffold(ctx), files);

it.effect("scaffolds all actions for a fresh Next.js Pages Router project", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx());

    expect(plan.actions).toHaveLength(5);

    // Middleware
    const mw = findAction(plan.actions, "middleware.ts");
    expect(mw.type).toBe("create");
    if (mw.type === "create") {
      expect(mw.content).toContain("export default clerkMiddleware()");
      expect(mw.content).not.toContain("createRouteMatcher");
    }

    // _app (created from template when no existing file)
    const app = findAction(plan.actions, "pages/_app.tsx");
    expect(app.type).toBe("create");
    if (app.type === "create") {
      expect(app.content).toContain("ClerkProvider");
      expect(app.content).toContain("AppProps");
      expect(app.content).toContain("pageProps");
    }

    // Auth pages
    const signIn = findAction(plan.actions, "pages/sign-in/[[...sign-in]].tsx");
    expect(signIn.type).toBe("create");
    if (signIn.type === "create") {
      expect(signIn.content).toContain("SignIn");
      expect(signIn.content).not.toContain("Suspense");
    }

    const signUp = findAction(plan.actions, "pages/sign-up/[[...sign-up]].tsx");
    expect(signUp.type).toBe("create");

    // Env vars
    const env = findAction(plan.actions, ".env.local");
    expect(env.type).toBe("modify");
    if (env.type === "modify") {
      expect(env.content).toContain("NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in");
      expect(env.content).toContain("NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up");
    }
  }),
);

it.effect("plans exactly the middleware, created _app, auth pages, and route vars", () =>
  Effect.gen(function* () {
    expect(yield* scaffold(makeCtx())).toEqual({
      actions: [
        {
          path: "middleware.ts",
          type: "create",
          content: [
            'import { clerkMiddleware } from "@clerk/nextjs/server";',
            "",
            "export default clerkMiddleware();",
            "",
            "export const config = {",
            "  matcher: [",
            '    "/((?!_next|[^?]*\\\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",',
            '    "/(api|trpc)(.*)",',
            "  ],",
            "};",
            "",
          ].join("\n"),
          description: "Create Clerk middleware",
        },
        {
          path: "pages/_app.tsx",
          type: "create",
          content: [
            'import { ClerkProvider } from "@clerk/nextjs";',
            'import type { AppProps } from "next/app";',
            "",
            "export default function MyApp({ Component, pageProps }: AppProps) {",
            "  return (",
            "    <ClerkProvider {...pageProps}>",
            "      <Component {...pageProps} />",
            "    </ClerkProvider>",
            "  );",
            "}",
            "",
          ].join("\n"),
          description: "Create _app with ClerkProvider wrapper",
        },
        {
          path: "pages/sign-in/[[...sign-in]].tsx",
          type: "create",
          content: authPage("SignIn"),
          description: "Create sign-in page with <SignIn /> component",
        },
        {
          path: "pages/sign-up/[[...sign-up]].tsx",
          type: "create",
          content: authPage("SignUp"),
          description: "Create sign-up page with <SignUp /> component",
        },
        {
          path: ".env.local",
          type: "modify",
          content: [
            "NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in",
            "NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up",
            "NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL=/",
            "NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL=/",
            "",
          ].join("\n"),
          description: "Add sign-in/sign-up route env vars",
        },
      ],
      postInstructions: [
        "Routes are public by default — protect pages and API routes individually with `getAuth()`. See: https://clerk.com/docs/reference/nextjs/pages-router/get-auth",
      ],
    });
  }),
);

it.effect("modifies existing _app by wrapping Component with ClerkProvider", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ layoutPath: "pages/_app.tsx" }), {
      "pages/_app.tsx": `export default function MyApp({ Component, pageProps }) {
  return <Component {...pageProps} />;
}
`,
    });

    const app = findAction(plan.actions, "pages/_app.tsx");
    expect(app.type).toBe("modify");
    if (app.type === "modify") {
      expect(app.content).toContain("ClerkProvider");
      expect(app.content).toContain("@clerk/nextjs");
      expect(app.content).toContain("<Component");
    }
  }),
);

it.effect("skips _app when already has ClerkProvider", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ layoutPath: "pages/_app.tsx" }), {
      "pages/_app.tsx": `import { ClerkProvider } from "@clerk/nextjs";
export default function MyApp({ Component, pageProps }) {
  return <ClerkProvider><Component {...pageProps} /></ClerkProvider>;
}
`,
    });

    expect(findAction(plan.actions, "pages/_app.tsx")).toMatchObject({
      type: "skip",
      skipReason: "Already has ClerkProvider",
    });
  }),
);

it.effect("an _app that can't be read fails the plan with the file's error", () =>
  Effect.gen(function* () {
    const exit = yield* runInProject(
      nextjsPages.scaffold(makeCtx()),
      { "pages/_app.tsx": "" },
      { unreadable: ["pages/_app.tsx"] },
    );

    expect(failureOf(exit)).toMatchObject({
      _tag: "ProjectFileError",
      path: `${PROJECT}/pages/_app.tsx`,
    });
  }),
);

it.effect("skips middleware when already has Clerk", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "middleware.ts": `import { clerkMiddleware } from "@clerk/nextjs/server";\nexport default clerkMiddleware();`,
    });

    expect(findAction(plan.actions, "middleware.ts")).toMatchObject({
      type: "skip",
      skipReason: "Already has Clerk middleware",
    });
  }),
);

it.effect("skips auth page when it already exists", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "pages/sign-in/[[...sign-in]].tsx": "export default function() {}",
    });

    expect(findAction(plan.actions, "pages/sign-in/[[...sign-in]].tsx")).toMatchObject({
      type: "skip",
      skipReason: "Sign-in page already exists",
    });
  }),
);

it.effect("adds i18n post-instruction when next-intl detected", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ deps: { "next-intl": "3.0.0" } }));

    expect(plan.postInstructions.some((i) => i.includes("i18n"))).toBe(true);
  }),
);

it.effect("adds i18n post-instruction when next-i18next detected", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ deps: { "next-i18next": "14.0.0" } }));

    expect(plan.postInstructions.some((i) => i.includes("i18n"))).toBe(true);
  }),
);

it.effect("no i18n instruction without i18n deps", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ deps: {} }));

    expect(plan.postInstructions).toHaveLength(1);
    expect(plan.postInstructions[0]).toContain("getAuth()");
  }),
);

it.effect("uses .jsx extension when typescript is false", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ typescript: false }));

    findAction(plan.actions, "middleware.js");

    const app = findAction(plan.actions, "pages/_app.jsx");
    expect(app.type).toBe("create");
    if (app.type === "create") {
      expect(app.content).not.toContain("AppProps");
    }

    findAction(plan.actions, "pages/sign-in/[[...sign-in]].jsx");
    findAction(plan.actions, "pages/sign-up/[[...sign-up]].jsx");
  }),
);

it.effect("uses src/ paths when srcDir is true", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ srcDir: true }));

    findAction(plan.actions, "src/middleware.ts");
    findAction(plan.actions, "src/pages/_app.tsx");
    findAction(plan.actions, "src/pages/sign-in/[[...sign-in]].tsx");
    findAction(plan.actions, "src/pages/sign-up/[[...sign-up]].tsx");
  }),
);
