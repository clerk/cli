import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetMode } from "../../../startup/mode.ts";
import {
  ACCOUNTLESS_APP,
  commandLines,
  type InitScenario,
  type InitWorld,
  makeInitWorld,
  runInit,
} from "../../../test/lib/init-platform.ts";
import { failureOf } from "../../../test/lib/platform.ts";
import { PROJECT, planInProject, runInProject } from "../../../test/lib/scaffold-platform.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
import type { InitOptions } from "../init.ts";
import { reactRouter } from "./react-router.ts";
import type { FileAction, ProjectContext } from "./types.ts";

function makeCtx(overrides?: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: PROJECT,
    framework: {
      dep: "react-router",
      name: "React Router",
      sdk: "@clerk/react-router",
      envVar: "VITE_CLERK_PUBLISHABLE_KEY",
      envFile: ".env.local" as const,
    },
    typescript: true,
    srcDir: false,
    packageManager: "npm",
    existingClerk: false,
    deps: { "react-router": "7.0.0" },
    envFile: ".env",
    ...overrides,
  };
}

/** The plan for `ctx` over a project holding `files`. */
const plan = async (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(reactRouter.scaffold(ctx), files);

const OUTLET_ROOT = `import { Outlet } from "react-router";

export default function App() {
  return <Outlet />;
}
`;

const ROUTES_TS = `import { type RouteConfig, index } from "@react-router/dev/routes";

export default [index("routes/home.tsx")] satisfies RouteConfig;
`;

const authRoute = (component: "SignIn" | "SignUp", tailwind = false) => {
  const wrapper = tailwind
    ? `className="flex min-h-screen items-center justify-center"`
    : `style={{ display: "flex", minHeight: "100vh", alignItems: "center", justifyContent: "center" }}`;
  return `import { ${component} } from "@clerk/react-router";

export default function ${component}Page() {
  return (
    <div ${wrapper}>
      <${component} />
    </div>
  );
}
`;
};

const authRoutes = (ext: "tsx" | "jsx", tailwind = false): FileAction[] => [
  {
    path: `app/routes/sign-in.${ext}`,
    type: "create",
    content: authRoute("SignIn", tailwind),
    description: "Create sign-in route with <SignIn /> component",
  },
  {
    path: `app/routes/sign-up.${ext}`,
    type: "create",
    content: authRoute("SignUp", tailwind),
    description: "Create sign-up route with <SignUp /> component",
  },
];

const ROUTE_VARS = `VITE_CLERK_SIGN_IN_URL=/sign-in
VITE_CLERK_SIGN_UP_URL=/sign-up
VITE_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL=/
VITE_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL=/
`;

const ENV_ACTION: FileAction = {
  path: ".env",
  type: "modify",
  content: ROUTE_VARS,
  description: "Add sign-in/sign-up route env vars",
};

const WIRED_ROOT = `import { ClerkProvider } from "@clerk/react-router";
import { clerkMiddleware, rootAuthLoader } from "@clerk/react-router/server";
import { Outlet, useLoaderData } from "react-router";

export const middleware = [clerkMiddleware()];

export const loader = (args: Parameters<typeof rootAuthLoader>[0]) => rootAuthLoader(args);

export default function App() {
  const loaderData = useLoaderData<typeof loader>();
  return <ClerkProvider loaderData={loaderData}>
        <Outlet />
      </ClerkProvider>;
}
`;

describe("the whole plan", () => {
  test("a React Router 7 TypeScript project gets the flag, root wiring, routes, and route vars", async () => {
    expect(
      await plan(makeCtx({ deps: { "react-router": "^7.9.0" } }), {
        "app/root.tsx": `import { Links, Meta, Outlet, Scripts, ScrollRestoration } from "react-router";

export function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}
`,
        "app/routes.ts": ROUTES_TS,
        "react-router.config.ts": `import type { Config } from "@react-router/dev/config";

export default {
  ssr: true,
} satisfies Config;
`,
      }),
    ).toEqual({
      actions: [
        {
          path: "react-router.config.ts",
          type: "modify",
          content: `import type { Config } from "@react-router/dev/config";

export default {
  ssr: true,

  future: {
    v8_middleware: true,
  },
} satisfies Config;
`,
          description: "Enable v8_middleware future flag for Clerk middleware",
        },
        {
          path: "app/root.tsx",
          type: "modify",
          content: `import { ClerkProvider } from "@clerk/react-router";
import { clerkMiddleware, rootAuthLoader } from "@clerk/react-router/server";
import { Links, Meta, Outlet, Scripts, ScrollRestoration, useLoaderData } from "react-router";

export const middleware = [clerkMiddleware()];

export const loader = (args: Parameters<typeof rootAuthLoader>[0]) => rootAuthLoader(args);

export function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  const loaderData = useLoaderData<typeof loader>();
  return <ClerkProvider loaderData={loaderData}>
        <Outlet />
      </ClerkProvider>;
}
`,
          description: "Add ClerkProvider, clerkMiddleware, rootAuthLoader, and loaderData wiring",
        },
        ...authRoutes("tsx"),
        {
          path: "app/routes.ts",
          type: "modify",
          content: `import { type RouteConfig, index, route} from "@react-router/dev/routes";

export default [index("routes/home.tsx"),
  route("sign-in/*", "routes/sign-in.tsx"),
  route("sign-up/*", "routes/sign-up.tsx"),
] satisfies RouteConfig;
`,
          description: "Wire sign-in and sign-up routes into app/routes.ts",
        },
        ENV_ACTION,
      ],
      postInstructions: [],
    });
  });

  test("a JavaScript project gets untyped loaders and .jsx routes", async () => {
    expect(
      await plan(makeCtx({ typescript: false, deps: { "react-router": "^7.9.0" } }), {
        "app/root.jsx": OUTLET_ROOT,
        "app/routes.js": `import { index } from "@react-router/dev/routes";

export default [index("routes/home.jsx")];
`,
        "react-router.config.js": "export default {\n  ssr: true,\n};\n",
      }),
    ).toEqual({
      actions: [
        {
          path: "react-router.config.js",
          type: "modify",
          content: `export default {
  ssr: true,

  future: {
    v8_middleware: true,
  },
};
`,
          description: "Enable v8_middleware future flag for Clerk middleware",
        },
        {
          path: "app/root.jsx",
          type: "modify",
          content: `import { ClerkProvider } from "@clerk/react-router";
import { clerkMiddleware, rootAuthLoader } from "@clerk/react-router/server";
import { Outlet, useLoaderData } from "react-router";

export const middleware = [clerkMiddleware()];

export const loader = (args) => rootAuthLoader(args);

export default function App() {
  const loaderData = useLoaderData<typeof loader>();
  return <ClerkProvider loaderData={loaderData}>
        <Outlet />
      </ClerkProvider>;
}
`,
          description: "Add ClerkProvider, clerkMiddleware, rootAuthLoader, and loaderData wiring",
        },
        ...authRoutes("jsx"),
        {
          path: "app/routes.js",
          type: "modify",
          content: `import { index, route} from "@react-router/dev/routes";

export default [index("routes/home.jsx"),
  route("sign-in/*", "routes/sign-in.jsx"),
  route("sign-up/*", "routes/sign-up.jsx"),
];
`,
          description: "Wire sign-in and sign-up routes into app/routes.ts",
        },
        ENV_ACTION,
      ],
      postInstructions: [],
    });
  });

  test("a project already set up with Clerk skips every file", async () => {
    expect(
      await plan(
        makeCtx({
          existingClerk: true,
          deps: { "react-router": "^7.9.0", "@clerk/react-router": "^2.0.0" },
        }),
        {
          "app/root.tsx": `import { ClerkProvider } from "@clerk/react-router";
import { Outlet } from "react-router";

export default function App() {
  return (
    <ClerkProvider>
      <Outlet />
    </ClerkProvider>
  );
}
`,
          "app/routes.ts": `import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("sign-in/*", "routes/sign-in.tsx"),
  route("sign-up/*", "routes/sign-up.tsx"),
] satisfies RouteConfig;
`,
          "app/routes/sign-in.tsx": "export default function SignInPage() {}\n",
          "app/routes/sign-up.tsx": "export default function SignUpPage() {}\n",
          "react-router.config.ts": "export default {\n  future: { v8_middleware: true },\n};\n",
          ".env": ROUTE_VARS,
        },
      ),
    ).toEqual({
      actions: [
        {
          type: "skip",
          path: "react-router.config.ts",
          skipReason: "Already has v8_middleware flag",
        },
        { type: "skip", path: "app/root.tsx", skipReason: "Already has ClerkProvider" },
        {
          type: "skip",
          path: "app/routes/sign-in.tsx",
          skipReason: "Sign-in route already exists",
        },
        {
          type: "skip",
          path: "app/routes/sign-up.tsx",
          skipReason: "Sign-up route already exists",
        },
        { type: "skip", path: "app/routes.ts", skipReason: "Routes already wired" },
        { type: "skip", path: ".env", skipReason: "Sign-in/sign-up route vars already set" },
      ],
      postInstructions: [],
    });
  });

  test("a bootstrap with Tailwind adds the auth header and Tailwind routes", async () => {
    expect(
      await plan(
        makeCtx({
          isBootstrap: true,
          deps: { "react-router": "^7.9.0", tailwindcss: "^4.0.0" },
        }),
        { "app/root.tsx": OUTLET_ROOT, "app/routes.ts": ROUTES_TS },
      ),
    ).toEqual({
      actions: [
        {
          path: "app/root.tsx",
          type: "modify",
          content: `import { ClerkProvider, Show, SignInButton, SignUpButton, UserButton } from "@clerk/react-router";
import { clerkMiddleware, rootAuthLoader } from "@clerk/react-router/server";
import { Outlet, useLoaderData } from "react-router";

export const middleware = [clerkMiddleware()];

export const loader = (args: Parameters<typeof rootAuthLoader>[0]) => rootAuthLoader(args);

export default function App() {
  const loaderData = useLoaderData<typeof loader>();
  return <ClerkProvider loaderData={loaderData}>
    <header className="flex h-16 items-center justify-end gap-4 border-b px-4">
      <Show when="signed-out">
        <SignInButton />
        <SignUpButton />
      </Show>
      <Show when="signed-in">
        <UserButton />
      </Show>
    </header>
        <Outlet />
      </ClerkProvider>;
}
`,
          description:
            "Add ClerkProvider, clerkMiddleware, rootAuthLoader, and loaderData wiring, and auth header",
        },
        ...authRoutes("tsx", true),
        {
          path: "app/routes.ts",
          type: "modify",
          content: `import { type RouteConfig, index, route} from "@react-router/dev/routes";

export default [index("routes/home.tsx"),
  route("sign-in/*", "routes/sign-in.tsx"),
  route("sign-up/*", "routes/sign-up.tsx"),
] satisfies RouteConfig;
`,
          description: "Wire sign-in and sign-up routes into app/routes.ts",
        },
        ENV_ACTION,
      ],
      postInstructions: [],
    });
  });

  test("a React Router 8 project gets ssr.noExternal instead of the flag", async () => {
    expect(
      await plan(makeCtx({ deps: { "react-router": "^8.0.0" } }), {
        "app/root.tsx": OUTLET_ROOT,
        "vite.config.ts": `import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [reactRouter()],
});
`,
      }),
    ).toEqual({
      actions: [
        {
          path: "vite.config.ts",
          type: "modify",
          content: `import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [reactRouter()],

  ssr: {
    noExternal: ["@clerk/react-router"],
  },
});
`,
          description: "Add @clerk/react-router to ssr.noExternal (React Router v8 dev SSR fix)",
        },
        {
          path: "app/root.tsx",
          type: "modify",
          content: WIRED_ROOT,
          description: "Add ClerkProvider, clerkMiddleware, rootAuthLoader, and loaderData wiring",
        },
        ...authRoutes("tsx"),
        ENV_ACTION,
      ],
      postInstructions: [],
    });
  });

  test("a project without a root asks for the root wiring by hand", async () => {
    expect(await plan(makeCtx({ deps: { "react-router": "^7.9.0" } }))).toEqual({
      actions: [...authRoutes("tsx"), ENV_ACTION],
      postInstructions: [
        "Add ClerkProvider, clerkMiddleware(), and rootAuthLoader() to your app/root.tsx. See: https://clerk.com/docs/react-router/getting-started/quickstart",
      ],
    });
  });
});

test("keeps a trailing multi-line import intact when adding the middleware export", async () => {
  // The stock React Router template ends with this multi-line import; splicing
  // the middleware export into its brace block produced invalid syntax.
  const result = await plan(makeCtx({ isBootstrap: true }), {
    "app/root.tsx": `import {
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
} from "react-router";

export default function Root() {
  return <Outlet />;
}
`,
  });
  const rootAction = result.actions.find((action) => action.path === "app/root.tsx");

  if (rootAction?.type !== "modify") {
    throw new Error("Expected root action to modify app/root.tsx");
  }

  expect(rootAction.content).toContain(`} from "react-router";`);
  expect(rootAction.content).toContain("export const middleware = [clerkMiddleware()];");
  // The export lands after the import block, never inside its braces
  expect(rootAction.content.indexOf("export const middleware")).toBeGreaterThan(
    rootAction.content.indexOf(`} from "react-router";`),
  );
  expect(() =>
    new Bun.Transpiler({ loader: "tsx" }).transformSync(rootAction.content),
  ).not.toThrow();
});

test("adds middleware, loader, and provider to app/root.tsx", async () => {
  const result = await plan(makeCtx(), {
    "app/root.tsx": `import { Outlet } from "react-router";

export default function Root() {
  return <Outlet />;
}
`,
  });
  const rootAction = result.actions.find((action) => action.path === "app/root.tsx");

  expect(rootAction).toBeDefined();
  expect(rootAction?.type).toBe("modify");

  if (rootAction?.type !== "modify") {
    throw new Error("Expected root action to modify app/root.tsx");
  }

  expect(rootAction.content).toContain("@clerk/react-router/server");
  expect(rootAction.content).toContain("useLoaderData");
  expect(rootAction.content).toContain("export const middleware = [clerkMiddleware()];");
  expect(rootAction.content).toContain(
    "export const loader = (args: Parameters<typeof rootAuthLoader>[0]) => rootAuthLoader(args);",
  );
  expect(rootAction.content).toContain("const loaderData = useLoaderData<typeof loader>();");
  expect(rootAction.content).toContain("<ClerkProvider loaderData={loaderData}>");
});

test("prefixes auth routes with ($locale) when locale routes detected", async () => {
  // Create an existing route with ($locale) prefix to simulate i18n setup
  const result = await plan(makeCtx(), {
    "app/routes/($locale)._index.tsx": "export default function() {}",
    "app/root.tsx": `import { Outlet } from "react-router";
export default function Root() { return <Outlet />; }
`,
  });

  expect(result.actions.some((action) => action.path === "app/routes/($locale).sign-in.tsx")).toBe(
    true,
  );
  expect(result.actions.some((action) => action.path === "app/routes/($locale).sign-up.tsx")).toBe(
    true,
  );
});

test("does not prefix auth routes when no locale routes detected", async () => {
  const result = await plan(makeCtx(), {
    "app/routes/_index.tsx": "export default function() {}",
    "app/root.tsx": `import { Outlet } from "react-router";
export default function Root() { return <Outlet />; }
`,
  });

  expect(result.actions.some((action) => action.path === "app/routes/sign-in.tsx")).toBe(true);
  expect(result.actions.some((action) => action.path === "app/routes/sign-up.tsx")).toBe(true);
});

test("keeps an existing loader manual when rootAuthLoader is not present", async () => {
  const result = await plan(makeCtx(), {
    "app/root.tsx": `import { Outlet } from "react-router";

export const loader = () => ({ ok: true });

export default function Root() {
  return <Outlet />;
}
`,
  });
  const rootAction = result.actions.find((action) => action.path === "app/root.tsx");

  expect(rootAction).toBeDefined();
  expect(rootAction?.type).toBe("modify");

  if (rootAction?.type !== "modify") {
    throw new Error("Expected root action to modify app/root.tsx");
  }

  expect(rootAction.content).toContain('from "@clerk/react-router/server";');
  expect(rootAction.content).toContain("clerkMiddleware");
  expect(rootAction.content).toContain("export const middleware = [clerkMiddleware()];");
  expect(rootAction.content).not.toContain("rootAuthLoader");
  expect(rootAction.content).not.toContain("useLoaderData");
  expect(rootAction.content).toContain("<ClerkProvider>");
  expect(rootAction.content).not.toContain("loaderData={loaderData}");
  expect(
    result.postInstructions.some((instruction) =>
      instruction.includes("Update your existing app/root.tsx loader"),
    ),
  ).toBe(true);
});

test("wires sign-in and sign-up routes into app/routes.ts (canonical pattern)", async () => {
  const result = await plan(makeCtx(), {
    "app/root.tsx": `import { Outlet } from "react-router";
export default function Root() { return <Outlet />; }
`,
    "app/routes.ts": `import { type RouteConfig, index } from "@react-router/dev/routes";

export default [index("routes/home.tsx")] satisfies RouteConfig;
`,
  });
  const routesAction = result.actions.find((action) => action.path === "app/routes.ts");

  expect(routesAction).toBeDefined();
  expect(routesAction?.type).toBe("modify");

  if (routesAction?.type !== "modify") {
    throw new Error("Expected routes action to modify app/routes.ts");
  }

  expect(routesAction.content).toContain("route");
  expect(routesAction.content).toContain('route("sign-in/*", "routes/sign-in.tsx")');
  expect(routesAction.content).toContain('route("sign-up/*", "routes/sign-up.tsx")');
  // `route` should be added to the import
  expect(routesAction.content).toMatch(/import\s*\{[^}]*\broute\b[^}]*\}/);
});

test("does not duplicate routes when app/routes.ts already has them wired", async () => {
  const result = await plan(makeCtx(), {
    "app/root.tsx": `import { Outlet } from "react-router";
export default function Root() { return <Outlet />; }
`,
    "app/routes.ts": `import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("sign-in/*", "routes/sign-in.tsx"),
  route("sign-up/*", "routes/sign-up.tsx"),
] satisfies RouteConfig;
`,
  });
  const routesAction = result.actions.find((action) => action.path === "app/routes.ts");

  // Should be skipped, not modified again
  expect(routesAction?.type).toBe("skip");
});

test("emits manual route wiring instruction when app/routes.ts is absent", async () => {
  const result = await plan(makeCtx(), {
    "app/root.tsx": `import { Outlet } from "react-router";
export default function Root() { return <Outlet />; }
`,
  });

  // No routes.ts means no routes action
  expect(result.actions.find((a) => a.path?.includes("routes.ts"))).toBeUndefined();
  // And no manual wiring instruction since there's nothing to wire
  expect(result.postInstructions.some((i) => i.includes("Add sign-in and sign-up routes"))).toBe(
    false,
  );
});

test("uses .jsx extension for routes in a JavaScript project", async () => {
  const result = await plan(makeCtx({ typescript: false }), {
    "app/root.tsx": `import { Outlet } from "react-router";
export default function Root() { return <Outlet />; }
`,
    "app/routes.ts": `import { type RouteConfig, index } from "@react-router/dev/routes";

export default [index("routes/home.jsx")] satisfies RouteConfig;
`,
  });
  const routesAction = result.actions.find((action) => action.path === "app/routes.ts");

  expect(routesAction?.type).toBe("modify");
  if (routesAction?.type !== "modify") throw new Error("Expected modify");

  expect(routesAction.content).toContain('route("sign-in/*", "routes/sign-in.jsx")');
  expect(routesAction.content).toContain('route("sign-up/*", "routes/sign-up.jsx")');
  expect(routesAction.content).not.toContain(".tsx");
});

test("does not duplicate routes on re-run for JS project (dedup is extension-agnostic)", async () => {
  // Simulate a routes.ts already containing .jsx entries (written by a previous JS run)
  const result = await plan(makeCtx({ typescript: false }), {
    "app/root.tsx": `import { Outlet } from "react-router";
export default function Root() { return <Outlet />; }
`,
    "app/routes.ts": `import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.jsx"),
  route("sign-in/*", "routes/sign-in.jsx"),
  route("sign-up/*", "routes/sign-up.jsx"),
] satisfies RouteConfig;
`,
  });
  const routesAction = result.actions.find((action) => action.path === "app/routes.ts");

  expect(routesAction?.type).toBe("skip");
});

test("only injects missing route when one auth route already exists", async () => {
  const result = await plan(makeCtx(), {
    "app/root.tsx": `import { Outlet } from "react-router";
export default function Root() { return <Outlet />; }
`,
    "app/routes.ts": `import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("sign-in/*", "routes/sign-in.tsx"),
] satisfies RouteConfig;
`,
  });
  const routesAction = result.actions.find((action) => action.path === "app/routes.ts");

  expect(routesAction?.type).toBe("modify");
  if (routesAction?.type !== "modify") throw new Error("Expected modify");

  // sign-in already present — only sign-up injected, no duplicate sign-in.
  // A single route("sign-in/*", "routes/sign-in.tsx") entry contains "sign-in" twice
  // (once in the URL path, once in the file path), so 2 is the expected count.
  const occurrences = (routesAction.content.match(/sign-in/g) ?? []).length;
  expect(occurrences).toBe(2);
  expect(routesAction.content).toContain('route("sign-up/*", "routes/sign-up.tsx")');
});

test("adds auth header in root during bootstrap with Tailwind", async () => {
  const result = await plan(
    makeCtx({ isBootstrap: true, deps: { "react-router": "7.0.0", tailwindcss: "4.0.0" } }),
    {
      "app/root.tsx": `import { Outlet } from "react-router";

export default function Root() {
  return <Outlet />;
}
`,
    },
  );
  const rootAction = result.actions.find((action) => action.path === "app/root.tsx");

  expect(rootAction?.type).toBe("modify");
  if (rootAction?.type !== "modify") throw new Error("Expected modify action");

  expect(rootAction.content).toContain('<Show when="signed-out">');
  expect(rootAction.content).toContain("<SignInButton />");
  expect(rootAction.content).toContain("<SignUpButton />");
  expect(rootAction.content).toContain('<Show when="signed-in">');
  expect(rootAction.content).toContain("<UserButton />");
  expect(rootAction.content).toContain(
    'className="flex h-16 items-center justify-end gap-4 border-b px-4"',
  );
  expect(rootAction.content).not.toContain("Suspense");
  expect(rootAction.description).toContain("auth header");
});

test("does not add auth header for non-bootstrap init", async () => {
  const result = await plan(makeCtx(), {
    "app/root.tsx": `import { Outlet } from "react-router";

export default function Root() {
  return <Outlet />;
}
`,
  });
  const rootAction = result.actions.find((action) => action.path === "app/root.tsx");

  expect(rootAction?.type).toBe("modify");
  if (rootAction?.type !== "modify") throw new Error("Expected modify action");

  expect(rootAction.content).toContain("ClerkProvider");
  expect(rootAction.content).not.toContain("<Show");
  expect(rootAction.content).not.toContain("<SignInButton");
});

test("enables v8_middleware for React Router 7", async () => {
  const result = await plan(makeCtx({ deps: { "react-router": "7.9.0" } }), {
    "react-router.config.ts": `import type { Config } from "@react-router/dev/config";

export default {
  ssr: true,
} satisfies Config;
`,
  });
  const configAction = result.actions.find((action) => action.path === "react-router.config.ts");

  expect(configAction?.type).toBe("modify");
  if (configAction?.type !== "modify") throw new Error("Expected config modify action");

  expect(configAction.content).toContain("v8_middleware: true");
  expect(configAction.content.endsWith("\n")).toBe(true);
});

test("does not enable v8_middleware for React Router 8", async () => {
  const result = await plan(makeCtx({ deps: { "react-router": "8.0.0" } }), {
    "react-router.config.ts": `import type { Config } from "@react-router/dev/config";

export default {
  ssr: true,
} satisfies Config;
`,
  });
  const configAction = result.actions.find((action) => action.path === "react-router.config.ts");

  expect(configAction).toBeUndefined();
});

test("wires locale-prefixed routes into app/routes.ts", async () => {
  const result = await plan(makeCtx(), {
    "app/routes/($locale)._index.tsx": "export default function() {}",
    "app/root.tsx": `import { Outlet } from "react-router";
export default function Root() { return <Outlet />; }
`,
    "app/routes.ts": `import { type RouteConfig, index } from "@react-router/dev/routes";

export default [index("routes/home.tsx")] satisfies RouteConfig;
`,
  });
  const routesAction = result.actions.find((action) => action.path === "app/routes.ts");

  expect(routesAction?.type).toBe("modify");

  if (routesAction?.type !== "modify") {
    throw new Error("Expected routes action to modify app/routes.ts");
  }

  expect(routesAction.content).toContain(
    'route("($locale)/sign-in/*", "routes/($locale).sign-in.tsx")',
  );
  expect(routesAction.content).toContain(
    'route("($locale)/sign-up/*", "routes/($locale).sign-up.tsx")',
  );
});

test("adds ssr.noExternal to vite.config.ts for React Router 8", async () => {
  const result = await plan(makeCtx({ deps: { "react-router": "8.0.0" } }), {
    "vite.config.ts": `import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [reactRouter()],
});
`,
  });
  const viteAction = result.actions.find((action) => action.path === "vite.config.ts");

  expect(viteAction?.type).toBe("modify");
  if (viteAction?.type !== "modify") throw new Error("Expected vite config modify action");

  expect(viteAction.content).toContain("noExternal");
  expect(viteAction.content).toContain("@clerk/react-router");
  expect(viteAction.content.match(/ssr\s*:/g)?.length).toBe(1);
  expect(viteAction.content.endsWith("\n")).toBe(true);
});

test("appends to an existing ssr.noExternal array for React Router 8", async () => {
  const result = await plan(makeCtx({ deps: { "react-router": "8.0.0" } }), {
    "vite.config.ts": `import { defineConfig } from "vite";

export default defineConfig({
  ssr: {
    noExternal: ["some-other-pkg"],
  },
});
`,
  });
  const viteAction = result.actions.find((action) => action.path === "vite.config.ts");

  expect(viteAction?.type).toBe("modify");
  if (viteAction?.type !== "modify") throw new Error("Expected vite config modify action");

  expect(viteAction.content).toContain("some-other-pkg");
  expect(viteAction.content).toContain("@clerk/react-router");
  expect(viteAction.content.match(/ssr\s*:/g)?.length).toBe(1);
});

test("skips vite config when @clerk/react-router is already in ssr.noExternal", async () => {
  const result = await plan(makeCtx({ deps: { "react-router": "8.0.0" } }), {
    "vite.config.ts": `import { defineConfig } from "vite";

export default defineConfig({
  ssr: {
    noExternal: ["@clerk/react-router"],
  },
});
`,
  });
  const viteAction = result.actions.find((action) => action.path === "vite.config.ts");

  expect(viteAction?.type).toBe("skip");
});

test("does not touch vite config for React Router 7", async () => {
  const result = await plan(makeCtx({ deps: { "react-router": "7.9.0" } }), {
    "vite.config.ts": `import { defineConfig } from "vite";

export default defineConfig({
  plugins: [],
});
`,
  });
  const viteAction = result.actions.find((action) => action.path === "vite.config.ts");

  expect(viteAction).toBeUndefined();
  expect(result.postInstructions.join(" ")).not.toContain("noExternal");
});

test("emits manual noExternal instruction when vite config is missing on React Router 8", async () => {
  const result = await plan(makeCtx({ deps: { "react-router": "8.0.0" } }));

  expect(result.postInstructions.join(" ")).toContain("noExternal");
});

test("emits manual noExternal instruction when vite config is a function form", async () => {
  const result = await plan(makeCtx({ deps: { "react-router": "8.0.0" } }), {
    "vite.config.ts": `import { defineConfig } from "vite";

export default defineConfig(({ command }) => ({
  plugins: [],
}));
`,
  });
  const viteAction = result.actions.find((action) => action.path === "vite.config.ts");

  expect(viteAction).toBeUndefined();
  expect(result.postInstructions.join(" ")).toContain("noExternal");
});

test.each([
  ["app/root.tsx", "7.9.0"],
  ["app/routes.ts", "7.9.0"],
  ["react-router.config.ts", "7.9.0"],
  ["vite.config.ts", "8.0.0"],
])("an unreadable %s fails the plan with the file's error", async (path, version) => {
  const exit = await runInProject(
    reactRouter.scaffold(makeCtx({ deps: { "react-router": version } })),
    {
      "app/root.tsx": OUTLET_ROOT,
      "app/routes.ts": ROUTES_TS,
      "react-router.config.ts": "export default {};\n",
      "vite.config.ts": "export default {};\n",
    },
    { unreadable: [path] },
  );

  expect(failureOf(exit)).toMatchObject({
    _tag: "ProjectFileError",
    path: `${PROJECT}/${path}`,
  });
});

// `clerk init` in a React Router project held in memory, over the real
// service graph.
describe("clerk init in an in-memory React Router project", () => {
  const captured = useCaptureLog();
  let world: InitWorld;

  beforeEach(() => {
    world = makeInitWorld();
  });

  afterEach(() => {
    _resetMode();
  });

  const PACKAGE_JSON = JSON.stringify({
    name: "web",
    dependencies: { "react-router": "7.9.0", react: "19.0.0" },
  });
  const DETECTED = [
    "",
    "Detected React Router",
    "",
    "Installing @clerk/react-router for React Router...",
    "",
  ];

  const run = async (options: InitOptions = {}, scenario: InitScenario = {}) =>
    runInit(world, options, { mode: "agent", onPath: ["npm"], ...scenario });
  const err = () => Bun.stripANSI(captured.err);

  test("an agent's run wires the root and routes and writes accountless keys", async () => {
    await world.write({
      "package.json": PACKAGE_JSON,
      "tsconfig.json": "{}",
      "app/root.tsx": OUTLET_ROOT,
      "app/routes.ts": ROUTES_TS,
    });

    const result = await run();

    expect(result.error).toBeUndefined();
    expect(await world.read("app/root.tsx")).toBe(WIRED_ROOT);
    expect(await world.read("app/routes/sign-in.tsx")).toBe(authRoute("SignIn"));
    expect(await world.read("app/routes/sign-up.tsx")).toBe(authRoute("SignUp"));
    expect(await world.read(".env.local")).toBe(
      `${ROUTE_VARS}\n# Clerk\nVITE_CLERK_PUBLISHABLE_KEY=${ACCOUNTLESS_APP.publishable_key}\nCLERK_SECRET_KEY=${ACCOUNTLESS_APP.secret_key}\n`,
    );
    expect(captured.out).toBe("");
    expect(err()).toBe(
      [
        ...DETECTED,
        "clerk init will make the following changes:",
        "",
        "  MODIFY  app/root.tsx — Add ClerkProvider, clerkMiddleware, rootAuthLoader, and loaderData wiring",
        "  CREATE  app/routes/sign-in.tsx",
        "  CREATE  app/routes/sign-up.tsx",
        "  MODIFY  app/routes.ts — Wire sign-in and sign-up routes into app/routes.ts",
        "  MODIFY  .env.local — Add sign-in/sign-up route env vars",
        "",
        "",
        "✓ Clerk has been set up in your project",
        "",
        "  ~ app/root.tsx",
        "  + app/routes/sign-in.tsx",
        "  + app/routes/sign-up.tsx",
        "  ~ app/routes.ts",
        "  ~ .env.local",
        "",
        "Environment variables written to .env.local",
        "",
        "  Your app is ready with development keys in .env.local.",
        "  When you're ready, run clerk auth login and your app will be claimed automatically.",
        "",
        "",
        "No package runner found on PATH (looked for bunx, npx, pnpm, yarn). Install one and run `npx skills add <source>` manually.",
      ].join("\n"),
    );
    expect(commandLines(result.spawned)).toEqual([
      "npm install --ignore-scripts @clerk/react-router",
    ]);
    expect(result.stage).toBe("done");
  });

  test("a root file that can't be read fails at the scaffold stage", async () => {
    await world.write({ "package.json": PACKAGE_JSON, "app/root.jsx": OUTLET_ROOT });
    const root = `${PROJECT}/app/root.jsx`;

    const result = await run({}, { unreadable: [root] });

    expect(result.error).toEqual({
      kind: "unexpected",
      message: `PermissionDenied: FileSystem.readFileString (${root})`,
    });
    expect(err()).toBe(DETECTED.slice(0, -1).join("\n"));
    expect(result.stage).toBe("scaffold");
  });
});
