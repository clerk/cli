import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  commandLines,
  makeInitWorld,
  requestLines,
  runInit,
} from "../../../test/lib/init-platform.ts";
import { failureOf } from "../../../test/lib/platform.ts";
import {
  findAction,
  PROJECT,
  planInProject,
  runInProject,
} from "../../../test/lib/scaffold-platform.ts";
import { captureLog } from "../../../test/lib/effect.ts";
import { nextjsApp } from "./nextjs-app.ts";
import type { ProjectContext } from "./types.ts";

const LAYOUT = `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`;

const MIDDLEWARE = [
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
].join("\n");

const ROUTE_ENV = [
  "NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in",
  "NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up",
  "NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL=/",
  "NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL=/",
  "",
].join("\n");

/** A created auth page rendering `component` in Suspense, without Tailwind. */
const authPage = (component: "SignIn" | "SignUp") =>
  [
    `import { ${component} } from "@clerk/nextjs";`,
    'import { Suspense } from "react";',
    "",
    `export default function ${component}Page() {`,
    "  return (",
    '    <div style={{ display: "flex", minHeight: "100vh", alignItems: "center", justifyContent: "center" }}>',
    "      <Suspense>",
    `        <${component} />`,
    "      </Suspense>",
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
    variant: "app-router",
    typescript: true,
    srcDir: false,
    packageManager: "npm",
    existingClerk: false,
    deps: {},
    layoutPath: "app/layout.tsx",
    envFile: ".env.local",
    middlewareBasename: "middleware",
    ...overrides,
  };
}

/** The plan for `ctx` over a project holding `files`. */
const scaffold = (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(nextjsApp.scaffold(ctx), files);

it.effect("scaffolds all 5 actions for a fresh Next.js App Router project", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/layout.tsx": `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    });

    expect(plan.actions).toHaveLength(5);

    // Middleware
    const mw = findAction(plan.actions, "middleware.ts");
    expect(mw.type).toBe("create");
    if (mw.type === "create") {
      // Bare middleware — route protection moved to individual resources
      // (createRouteMatcher in middleware is deprecated)
      expect(mw.content).toContain("export default clerkMiddleware()");
      expect(mw.content).not.toContain("createRouteMatcher");
      expect(mw.content).not.toContain("auth.protect");
    }

    // Layout
    const layout = findAction(plan.actions, "app/layout.tsx");
    expect(layout.type).toBe("modify");

    // Sign-in
    const signIn = findAction(plan.actions, "app/sign-in/[[...sign-in]]/page.tsx");
    expect(signIn.type).toBe("create");

    // Sign-up
    const signUp = findAction(plan.actions, "app/sign-up/[[...sign-up]]/page.tsx");
    expect(signUp.type).toBe("create");

    // Env vars
    const env = findAction(plan.actions, ".env.local");
    expect(env.type).toBe("modify");
  }),
);

it.effect("plans exactly the middleware, wrapped layout, auth pages, and route vars", () =>
  Effect.gen(function* () {
    expect(yield* scaffold(makeCtx(), { "app/layout.tsx": LAYOUT })).toEqual({
      actions: [
        {
          path: "middleware.ts",
          type: "create",
          content: MIDDLEWARE,
          description: "Create Clerk middleware",
        },
        {
          path: "app/layout.tsx",
          type: "modify",
          content: [
            'import { ClerkProvider } from "@clerk/nextjs";',
            "export default function RootLayout({ children }: { children: React.ReactNode }) {",
            "  return (",
            '    <html lang="en">',
            "      <body>",
            "        <ClerkProvider>",
            "          {children}",
            "        </ClerkProvider>",
            "      </body>",
            "    </html>",
            "  );",
            "}",
            "",
          ].join("\n"),
          description: "Add ClerkProvider import and wrap body contents",
        },
        {
          path: "app/sign-in/[[...sign-in]]/page.tsx",
          type: "create",
          content: authPage("SignIn"),
          description: "Create sign-in page with <SignIn /> component",
        },
        {
          path: "app/sign-up/[[...sign-up]]/page.tsx",
          type: "create",
          content: authPage("SignUp"),
          description: "Create sign-up page with <SignUp /> component",
        },
        {
          path: ".env.local",
          type: "modify",
          content: ROUTE_ENV,
          description: "Add sign-in/sign-up route env vars",
        },
      ],
      postInstructions: [
        "Routes are public by default — protect pages, Route Handlers, and Server Actions individually with `await auth.protect()`. See: https://clerk.com/docs/reference/nextjs/auth",
      ],
    });
  }),
);

it.effect("skips middleware when already has Clerk", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "middleware.ts": `import { clerkMiddleware } from "@clerk/nextjs/server";\nexport default clerkMiddleware();`,
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    expect(findAction(plan.actions, "middleware.ts")).toMatchObject({
      type: "skip",
      skipReason: "Already has Clerk middleware",
    });
  }),
);

it.effect("skips layout when already has ClerkProvider", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/layout.tsx": `import { ClerkProvider } from "@clerk/nextjs";\nexport default function L({ children }) { return <ClerkProvider>{children}</ClerkProvider>; }`,
    });

    expect(findAction(plan.actions, "app/layout.tsx")).toMatchObject({
      type: "skip",
      skipReason: "Already has ClerkProvider",
    });
  }),
);

it.effect("skips sign-in page when it already exists", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/sign-in/[[...sign-in]]/page.tsx": "export default function() {}",
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    expect(findAction(plan.actions, "app/sign-in/[[...sign-in]]/page.tsx")).toMatchObject({
      type: "skip",
      skipReason: "Sign-in page already exists",
    });
  }),
);

it.effect("creates both auth pages when none exist", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    expect(findAction(plan.actions, "app/sign-in/[[...sign-in]]/page.tsx").type).toBe("create");
    expect(findAction(plan.actions, "app/sign-up/[[...sign-up]]/page.tsx").type).toBe("create");
  }),
);

it.effect("skips auth pages that already exist inside a route group", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/(marketing)/sign-in/[[...sign-in]]/page.tsx": "export default function() {}",
      "app/(marketing)/sign-up/[[...sign-up]]/page.tsx": "export default function() {}",
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    expect(findAction(plan.actions, "app/sign-in/[[...sign-in]]/page.tsx")).toMatchObject({
      type: "skip",
      skipReason: "Sign-in page already exists at app/(marketing)/sign-in/[[...sign-in]]/page.tsx",
    });
    expect(findAction(plan.actions, "app/sign-up/[[...sign-up]]/page.tsx")).toMatchObject({
      type: "skip",
      skipReason: "Sign-up page already exists at app/(marketing)/sign-up/[[...sign-up]]/page.tsx",
    });
  }),
);

it.effect("skips auth pages inside nested route groups", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ srcDir: true, layoutPath: "src/app/layout.tsx" }), {
      "src/app/(site)/(auth)/sign-in/[[...sign-in]]/page.jsx": "export default function() {}",
      "src/app/layout.tsx": "<html><body>{children}</body></html>",
    });

    expect(findAction(plan.actions, "src/app/sign-in/[[...sign-in]]/page.tsx")).toMatchObject({
      type: "skip",
      skipReason:
        "Sign-in page already exists at src/app/(site)/(auth)/sign-in/[[...sign-in]]/page.jsx",
    });
    expect(findAction(plan.actions, "src/app/sign-up/[[...sign-up]]/page.tsx").type).toBe("create");
  }),
);

it.effect("skips auth pages whose catch-all uses a different parameter name", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/(auth)/sign-in/[[...rest]]/page.tsx": "export default function() {}",
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    expect(findAction(plan.actions, "app/sign-in/[[...sign-in]]/page.tsx")).toMatchObject({
      type: "skip",
      skipReason: "Sign-in page already exists at app/(auth)/sign-in/[[...rest]]/page.tsx",
    });
  }),
);

it.effect("skips auth pages with a route group between the auth segment and its catch-all", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/sign-in/(auth)/[[...sign-in]]/page.tsx": "export default function() {}",
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    expect(findAction(plan.actions, "app/sign-in/[[...sign-in]]/page.tsx")).toMatchObject({
      type: "skip",
      skipReason: "Sign-in page already exists at app/sign-in/(auth)/[[...sign-in]]/page.tsx",
    });
  }),
);

it.effect("ignores auth pages under a non-group segment", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/docs/sign-in/[[...sign-in]]/page.tsx": "export default function() {}",
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    expect(findAction(plan.actions, "app/sign-in/[[...sign-in]]/page.tsx").type).toBe("create");
  }),
);

it.effect("wraps auth page components in Suspense", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ deps: { tailwindcss: "^4.0.0" } }), {
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    expect(findAction(plan.actions, "app/sign-in/[[...sign-in]]/page.tsx")).toMatchObject({
      type: "create",
      content: `import { SignIn } from "@clerk/nextjs";
import { Suspense } from "react";

export default function SignInPage() {
  return (
    <div className="flex min-h-screen items-center justify-center">
      <Suspense>
        <SignIn />
      </Suspense>
    </div>
  );
}
`,
    });
    expect(findAction(plan.actions, "app/sign-up/[[...sign-up]]/page.tsx")).toMatchObject({
      type: "create",
      content: expect.stringContaining("<Suspense>\n        <SignUp />\n      </Suspense>"),
    });
  }),
);

it.effect("uses src/ paths when srcDir is true", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ srcDir: true, layoutPath: "src/app/layout.tsx" }), {
      "src/app/layout.tsx": "<html><body>{children}</body></html>",
    });

    findAction(plan.actions, "src/middleware.ts");
    findAction(plan.actions, "src/app/sign-in/[[...sign-in]]/page.tsx");
    findAction(plan.actions, "src/app/sign-up/[[...sign-up]]/page.tsx");
  }),
);

it.effect("uses .jsx extension when typescript is false", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ typescript: false, layoutPath: "app/layout.jsx" }), {
      "app/layout.jsx": "<html><body>{children}</body></html>",
    });

    findAction(plan.actions, "middleware.js");
    findAction(plan.actions, "app/sign-in/[[...sign-in]]/page.jsx");
  }),
);

it.effect("writes sign-in/sign-up route env vars to env file", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    const envAction = findAction(plan.actions, ".env.local");
    expect(envAction.type).toBe("modify");
    if (envAction.type === "modify") {
      expect(envAction.content).toContain("NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in");
      expect(envAction.content).toContain("NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up");
      expect(envAction.content).toContain("NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL=/");
      expect(envAction.content).toContain("NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL=/");
    }
    expect(plan.postInstructions).toHaveLength(1);
    expect(plan.postInstructions[0]).toContain("auth.protect()");
  }),
);

it.effect("returns skip action when no layout found", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ layoutPath: null }));

    // When layoutPath is null, the expected path is derived from the default convention
    const layoutAction = findAction(plan.actions, "app/layout.tsx");
    expect(layoutAction).toMatchObject({
      type: "skip",
      skipReason: "Layout file not found",
    });
  }),
);

it.effect("properly indents ClerkProvider wrapping in layout", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/layout.tsx": `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-full flex flex-col">
        {children}
      </body>
    </html>
  );
}
`,
    });
    const layout = findAction(plan.actions, "app/layout.tsx");

    expect(layout.type).toBe("modify");
    if (layout.type === "modify") {
      // ClerkProvider should be on its own line after <body>, not inline
      expect(layout.content).not.toContain("<body><ClerkProvider>");
      expect(layout.content).not.toContain("</ClerkProvider></body>");
      // Proper nesting: <body> → <ClerkProvider> → {children} → </ClerkProvider> → </body>
      expect(layout.content).toContain("<ClerkProvider>");
      expect(layout.content).toContain("</ClerkProvider>");
      // {children} should be indented deeper than <ClerkProvider>
      const lines = layout.content.split("\n");
      const providerLine = lines.find((l) => l.includes("<ClerkProvider>"));
      const childrenLine = lines.find((l) => l.includes("{children}"));
      expect(providerLine).toBeDefined();
      expect(childrenLine).toBeDefined();
      const providerIndent = providerLine!.search(/\S/);
      const childrenIndent = childrenLine!.search(/\S/);
      expect(childrenIndent).toBeGreaterThan(providerIndent);
    }
  }),
);

it.effect.each(["app/layout.tsx", "middleware.ts"])(
  "a %s that can't be read fails the plan with the file's error",
  (path) =>
    Effect.gen(function* () {
      const exit = yield* runInProject(
        nextjsApp.scaffold(makeCtx()),
        { "app/layout.tsx": LAYOUT, [path]: "" },
        { unreadable: [path] },
      );

      expect(failureOf(exit)).toMatchObject({
        _tag: "ProjectFileError",
        path: `${PROJECT}/${path}`,
      });
    }),
);

it.effect("composes with existing non-Clerk middleware", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "middleware.ts": `import { NextResponse } from "next/server";
export default function middleware(request) {
  return NextResponse.next();
}
`,
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    const mw = findAction(plan.actions, "middleware.ts");
    expect(mw.type).toBe("modify");
  }),
);

it.effect("composes with expression export middleware (variable default export)", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "middleware.ts": `const middleware = createMiddleware();
export default middleware;
`,
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    const mw = findAction(plan.actions, "middleware.ts");
    expect(mw.type).toBe("modify");
    if (mw.type === "modify") {
      // `export default middleware` is stripped (variable already named `middleware`)
      expect(mw.content).not.toContain("export default middleware");
      expect(mw.content).toContain("const middleware = createMiddleware()");
      expect(mw.content).toContain("clerkMiddleware");
      expect(mw.content).toContain("middleware(request)");
    }
  }),
);

it.effect("skips middleware composition when config export already exists", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "middleware.ts": `export default function middleware() {
  return Response.redirect("https://example.com");
}

export const config = {
  matcher: ["/foo"],
};
`,
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    expect(findAction(plan.actions, "middleware.ts")).toMatchObject({
      type: "skip",
      skipReason: "Existing middleware uses an unsupported shape for automatic Clerk composition",
    });
  }),
);

it.effect("adds Clerk middleware once when existing middleware has no default export", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "middleware.ts": `export function trace() {
  return "ok";
}
`,
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });
    const mw = findAction(plan.actions, "middleware.ts");

    expect(mw.type).toBe("modify");
    if (mw.type !== "modify") {
      throw new Error("Expected middleware action to modify middleware.ts");
    }

    expect(mw.content.match(/@clerk\/nextjs\/server/g)?.length).toBe(1);
    expect(mw.content.match(/export default clerkMiddleware/g)?.length).toBe(1);
    expect(mw.content.match(/export const config/g)?.length).toBe(1);
  }),
);

it.effect("uses proxy.ts when middlewareBasename is proxy", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ middlewareBasename: "proxy" }), {
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    findAction(plan.actions, "proxy.ts");
  }),
);

it.effect("uses src/proxy.ts when srcDir and middlewareBasename is proxy", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(
      makeCtx({ srcDir: true, layoutPath: "src/app/layout.tsx", middlewareBasename: "proxy" }),
      { "src/app/layout.tsx": "<html><body>{children}</body></html>" },
    );

    findAction(plan.actions, "src/proxy.ts");
  }),
);

it.effect("places auth pages inside [locale] when i18n locale dir is set", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ i18nLocaleDir: "[locale]" }), {
      "app/layout.tsx": "<html><body>{children}</body></html>",
      "app/[locale]/layout.tsx": "<NextIntlClientProvider>",
    });

    findAction(plan.actions, "app/[locale]/sign-in/[[...sign-in]]/page.tsx");
    findAction(plan.actions, "app/[locale]/sign-up/[[...sign-up]]/page.tsx");
  }),
);

it.effect("places auth pages inside [lang] when i18n locale dir uses [lang]", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ i18nLocaleDir: "[lang]" }), {
      "app/layout.tsx": "<html><body>{children}</body></html>",
      "app/[lang]/layout.tsx": "export default function() {}",
    });

    findAction(plan.actions, "app/[lang]/sign-in/[[...sign-in]]/page.tsx");
    findAction(plan.actions, "app/[lang]/sign-up/[[...sign-up]]/page.tsx");
  }),
);

it.effect("places auth pages inside src/app/[locale] when srcDir and i18n", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(
      makeCtx({ srcDir: true, layoutPath: "src/app/layout.tsx", i18nLocaleDir: "[locale]" }),
      {
        "src/app/layout.tsx": "<html><body>{children}</body></html>",
        "src/app/[locale]/layout.tsx": "export default function() {}",
      },
    );

    findAction(plan.actions, "src/app/[locale]/sign-in/[[...sign-in]]/page.tsx");
    findAction(plan.actions, "src/app/[locale]/sign-up/[[...sign-up]]/page.tsx");
  }),
);

it.effect("skips i18n auth page when it already exists inside [locale]", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ i18nLocaleDir: "[locale]" }), {
      "app/[locale]/sign-in/[[...sign-in]]/page.tsx": "export default function() {}",
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });

    expect(findAction(plan.actions, "app/[locale]/sign-in/[[...sign-in]]/page.tsx")).toMatchObject({
      type: "skip",
      skipReason: "Sign-in page already exists",
    });
  }),
);

it.effect("skips i18n auth page inside a route group under [locale]", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ i18nLocaleDir: "[locale]" }), {
      "app/[locale]/(auth)/sign-in/[[...sign-in]]/page.tsx": "export default function() {}",
      "app/(main)/sign-up/[[...sign-up]]/page.tsx": "export default function() {}",
      "app/layout.tsx": "<html><body>{children}</body></html>",
      "app/[locale]/layout.tsx": "export default function() {}",
    });

    expect(findAction(plan.actions, "app/[locale]/sign-in/[[...sign-in]]/page.tsx")).toMatchObject({
      type: "skip",
      skipReason:
        "Sign-in page already exists at app/[locale]/(auth)/sign-in/[[...sign-in]]/page.tsx",
    });
    // A sign-up page outside [locale] serves a different URL, so init still creates one.
    expect(findAction(plan.actions, "app/[locale]/sign-up/[[...sign-up]]/page.tsx").type).toBe(
      "create",
    );
  }),
);

it.effect("creates composed Clerk + next-intl middleware when next-intl is a dep", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ deps: { "next-intl": "4.0.0" } }), {
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });
    const mw = findAction(plan.actions, "middleware.ts");

    expect(mw.type).toBe("create");
    if (mw.type !== "create") throw new Error("Expected create action");
    expect(mw.content).toContain("next-intl/middleware");
    expect(mw.content).toContain("clerkMiddleware");
    expect(mw.content).toContain("intlMiddleware(request)");
    // No middleware-level route protection (createRouteMatcher is deprecated)
    expect(mw.content).not.toContain("createRouteMatcher");
  }),
);

it.effect("imports routing config in composed middleware when next-intl routing file exists", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ deps: { "next-intl": "4.0.0" } }), {
      "app/layout.tsx": "<html><body>{children}</body></html>",
      "i18n/routing.ts": "export const routing = {};",
    });
    const mw = findAction(plan.actions, "middleware.ts");

    expect(mw.type).toBe("create");
    if (mw.type !== "create") throw new Error("Expected create action");
    expect(mw.content).toContain('import { routing } from "./i18n/routing"');
    expect(mw.content).toContain("createMiddleware(routing)");
  }),
);

it.effect("composes Clerk with existing next-intl expression middleware", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "middleware.ts": `import createMiddleware from "next-intl/middleware";
import { routing } from "./i18n/routing";

export default createMiddleware(routing);

export const config = {
  matcher: ["/((?!api|_next).*)"],
};
`,
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });
    const mw = findAction(plan.actions, "middleware.ts");

    expect(mw.type).toBe("modify");
    if (mw.type !== "modify") throw new Error("Expected modify action");
    expect(mw.content).toContain("@clerk/nextjs/server");
    expect(mw.content).toContain("const intlMiddleware = createMiddleware(routing)");
    expect(mw.content).toContain("intlMiddleware(request)");
    expect(mw.content).toContain("clerkMiddleware");
    // Should NOT have the old config
    expect(mw.content).not.toContain('matcher: ["/((?!api|_next).*)"]');
  }),
);

it.effect("composes Clerk with existing i18n middleware that has a function export", () =>
  Effect.gen(function* () {
    // This is the thayto.com pattern: user already composed their own middleware function
    // that creates intlMiddleware internally and has a custom default export function.

    const plan = yield* scaffold(makeCtx(), {
      "middleware.ts": `import createMiddleware from "next-intl/middleware";
import { routing } from "./i18n/routing";
import { NextRequest, NextResponse } from "next/server";

const intlMiddleware = createMiddleware(routing);

export default function middleware(request: NextRequest) {
  const locale = detectLocale(request);
  return intlMiddleware(request);
}

export const config = {
  matcher: ['/((?!api|_next|_vercel|socket\\.io|.*\\..*).*)'],
};
`,
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });
    const mw = findAction(plan.actions, "middleware.ts");

    expect(mw.type).toBe("modify");
    if (mw.type !== "modify") throw new Error("Expected modify action");
    expect(mw.content).toContain("@clerk/nextjs/server");
    expect(mw.content).toContain("clerkMiddleware");
    // Should rename the function to middleware, NOT create a duplicate intlMiddleware
    expect(mw.content).toContain("async function middleware");
    expect(mw.content).toContain("middleware(request)");
    // Should NOT have duplicate variable names
    expect(mw.content.match(/const intlMiddleware/g)?.length).toBe(1);
    // No middleware-level route protection (createRouteMatcher is deprecated)
    expect(mw.content).not.toContain("createRouteMatcher");
    // Should strip the old config and use Clerk's
    expect(mw.content).not.toContain("socket\\.io");
  }),
);

it.effect("falls back to general composer when i18n middleware already defines the varName", () =>
  Effect.gen(function* () {
    // Edge case: export default is an expression but the varName is already taken

    const plan = yield* scaffold(makeCtx(), {
      "middleware.ts": `import createMiddleware from "next-intl/middleware";

const intlMiddleware = createMiddleware({ locales: ["en"], defaultLocale: "en" });
const wrapped = (req) => intlMiddleware(req);

export default wrapped;
`,
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });
    const mw = findAction(plan.actions, "middleware.ts");

    expect(mw.type).toBe("modify");
    if (mw.type !== "modify") throw new Error("Expected modify action");
    // Should NOT create duplicate intlMiddleware; general composer renames export to `const middleware`
    expect(mw.content.match(/const intlMiddleware/g)?.length).toBe(1);
    expect(mw.content).toContain("const middleware = wrapped");
    expect(mw.content).toContain("middleware(request)");
  }),
);

it.effect("adds auth header in layout during bootstrap with Tailwind", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ isBootstrap: true, deps: { tailwindcss: "4.0.0" } }), {
      "app/layout.tsx": `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    });
    const layout = findAction(plan.actions, "app/layout.tsx");

    expect(layout.type).toBe("modify");
    if (layout.type !== "modify") throw new Error("Expected modify action");

    // Auth header components are present
    expect(layout.content).toContain('<Show when="signed-out">');
    expect(layout.content).toContain("<SignInButton />");
    expect(layout.content).toContain("<SignUpButton />");
    expect(layout.content).toContain('<Show when="signed-in">');
    expect(layout.content).toContain("<UserButton />");

    // Tailwind classes on header
    expect(layout.content).toContain(
      'className="flex h-16 items-center justify-end gap-4 border-b px-4"',
    );

    // All imports merged into a single @clerk/nextjs import
    expect(layout.content).toContain("ClerkProvider");
    expect(layout.content).toContain("Show");
    expect(layout.content).toContain("SignInButton");
    expect(layout.content).toContain("SignUpButton");
    expect(layout.content).toContain("UserButton");

    // Description mentions auth header
    expect(layout.description).toContain("auth header");
  }),
);

it.effect("does not add auth header for non-bootstrap init", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/layout.tsx": `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    });
    const layout = findAction(plan.actions, "app/layout.tsx");

    expect(layout.type).toBe("modify");
    if (layout.type !== "modify") throw new Error("Expected modify action");

    // Should have ClerkProvider but NOT the auth header
    expect(layout.content).toContain("ClerkProvider");
    expect(layout.content).not.toContain("<Show");
    expect(layout.content).not.toContain("<SignInButton");
    expect(layout.content).not.toContain("<UserButton");
  }),
);

it.effect("wraps the bootstrap header's Show blocks in Suspense", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ isBootstrap: true, deps: { tailwindcss: "4.0.0" } }), {
      "app/layout.tsx": `import type { Metadata } from "next";
import { Geist } from "next/font/google";
import "./globals.css";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    });

    expect(findAction(plan.actions, "app/layout.tsx")).toMatchObject({
      type: "modify",
      content: `import { ClerkProvider, Show, SignInButton, SignUpButton, UserButton } from "@clerk/nextjs";
import type { Metadata } from "next";
import { Geist } from "next/font/google";
import { Suspense } from "react";
import "./globals.css";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <ClerkProvider>
          <header className="flex h-16 items-center justify-end gap-4 border-b px-4">
            <Suspense>
              <Show when="signed-out">
                <SignInButton />
                <SignUpButton />
              </Show>
              <Show when="signed-in">
                <UserButton />
              </Show>
            </Suspense>
          </header>
          {children}
        </ClerkProvider>
      </body>
    </html>
  );
}
`,
    });
  }),
);

it.effect("does not import Suspense for non-bootstrap init", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx(), {
      "app/layout.tsx": "<html><body>{children}</body></html>",
    });
    const layout = findAction(plan.actions, "app/layout.tsx");

    if (layout.type !== "modify") throw new Error("Expected modify action");
    expect(layout.content).not.toContain("Suspense");
  }),
);

it.effect("uses plain styles for auth header when no Tailwind", () =>
  Effect.gen(function* () {
    const plan = yield* scaffold(makeCtx({ isBootstrap: true, deps: {} }), {
      "app/layout.tsx": `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    });
    const layout = findAction(plan.actions, "app/layout.tsx");

    expect(layout.type).toBe("modify");
    if (layout.type !== "modify") throw new Error("Expected modify action");

    // Plain styles instead of Tailwind
    expect(layout.content).toContain("style={{");
    expect(layout.content).toContain("justifyContent");
    expect(layout.content).toContain("borderBottom");
    expect(layout.content).not.toContain('className="flex');
  }),
);

// `clerk init` in a Next.js project held in memory, over the real service graph.
describe("clerk init in an in-memory Next.js App Router project", () => {
  const PACKAGE_JSON = JSON.stringify({
    name: "web",
    dependencies: { next: "15.0.0", react: "19.0.0" },
  });
  const DETECTED = [
    "",
    "Detected Next.js (app-router)",
    "",
    "Installing @clerk/nextjs for Next.js...",
    "",
  ];

  /** A fresh in-memory project to run `clerk init` in, with `log.*` output captured. */
  const setup = Effect.gen(function* () {
    const captured = yield* captureLog;
    const world = makeInitWorld();
    return {
      captured,
      world,
      run: () => runInit(world, {}, { mode: "agent", onPath: ["npm"] }),
      err: () => Bun.stripANSI(captured.err),
    };
  });

  it.effect("an agent's run writes middleware, the wrapped layout, auth pages, and keys", () =>
    Effect.gen(function* () {
      const { world, run } = yield* setup;
      world.write({
        "package.json": PACKAGE_JSON,
        "tsconfig.json": "{}",
        "app/layout.tsx": LAYOUT,
      });

      const result = yield* run();

      expect(result.error).toBeUndefined();
      expect(world.read("middleware.ts")).toBe(MIDDLEWARE);
      expect(world.read("app/layout.tsx")).toContain("        <ClerkProvider>\n");
      expect(world.read("app/sign-in/[[...sign-in]]/page.tsx")).toBe(authPage("SignIn"));
      expect(world.read("app/sign-up/[[...sign-up]]/page.tsx")).toBe(authPage("SignUp"));
      expect(world.read(".env.local")).toBe(
        `${ROUTE_ENV}\n# Clerk\nNEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_accountless\nCLERK_SECRET_KEY=sk_test_accountless\n`,
      );
      expect(commandLines(result.spawned)).toEqual(["npm install --ignore-scripts @clerk/nextjs"]);
      expect(requestLines(result.requests)).toEqual(["POST /v1/accountless_applications"]);
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("Next.js 16 gets proxy.ts instead of middleware.ts", () =>
    Effect.gen(function* () {
      const { world, run } = yield* setup;
      world.write({
        "package.json": JSON.stringify({ dependencies: { next: "16.0.0" } }),
        "tsconfig.json": "{}",
        "app/layout.tsx": LAYOUT,
      });

      const result = yield* run();

      expect(result.error).toBeUndefined();
      expect(world.read("proxy.ts")).toBe(MIDDLEWARE);
      expect(world.read("middleware.ts")).toBeUndefined();
    }),
  );

  it.effect("a layout that can't be read fails at the scaffold stage", () =>
    Effect.gen(function* () {
      const { world, err } = yield* setup;
      world.write({ "package.json": PACKAGE_JSON, "app/layout.jsx": "" });
      const layout = `${PROJECT}/app/layout.jsx`;

      const result = yield* runInit(
        world,
        {},
        { mode: "agent", onPath: ["npm"], unreadable: [layout] },
      );

      expect(result.error).toEqual({
        kind: "unexpected",
        message: `PermissionDenied: FileSystem.readFileString (${layout})`,
      });
      expect(err()).toBe(DETECTED.slice(0, -1).join("\n"));
      expect(world.read("middleware.js")).toBeUndefined();
      expect(result.stage).toBe("scaffold");
    }),
  );
});
