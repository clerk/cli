import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  ACCOUNTLESS_APP,
  commandLines,
  type InitScenario,
  makeInitWorld,
  runInit,
} from "../../../test/lib/init-platform.ts";
import { failureOf } from "../../../test/lib/platform.ts";
import { PROJECT, planInProject, runInProject } from "../../../test/lib/scaffold-platform.ts";
import { captureLog } from "../../../test/lib/effect.ts";
import type { InitOptions } from "../init.ts";
import { tanstackStart } from "./tanstack-start.ts";
import type { FileAction, ProjectContext } from "./types.ts";

function makeCtx(overrides?: Partial<ProjectContext>): ProjectContext {
  return {
    cwd: PROJECT,
    framework: {
      dep: "@tanstack/react-start",
      name: "TanStack Start",
      sdk: "@clerk/tanstack-react-start",
      envVar: "VITE_CLERK_PUBLISHABLE_KEY",
      envFile: ".env.local" as const,
    },
    typescript: true,
    srcDir: true,
    packageManager: "npm",
    existingClerk: false,
    deps: { "@tanstack/react-start": "^1.168.10" },
    envFile: ".env",
    ...overrides,
  };
}

/** The plan for `ctx` over a project holding `files`. */
const plan = (ctx: ProjectContext, files: Record<string, string> = {}) =>
  planInProject(tanstackStart.scaffold(ctx), files);

const rootDocument = (props: string) => `import { createRootRoute } from "@tanstack/react-router";

export const Route = createRootRoute({
  shellComponent: RootDocument,
});

function RootDocument(${props}) {
  return (
    <html lang="en">
      <body>
        {children}
      </body>
    </html>
  );
}
`;

const ROOT_TSX = rootDocument("{ children }: { children: React.ReactNode }");

const wrappedRoot = (props: string) => `import { ClerkProvider } from "@clerk/tanstack-react-start";
import { createRootRoute } from "@tanstack/react-router";

export const Route = createRootRoute({
  shellComponent: RootDocument,
});

function RootDocument(${props}) {
  return (
    <html lang="en">
      <body>
        <ClerkProvider>
          {children}
        </ClerkProvider>
      </body>
    </html>
  );
}
`;

const START_FILE = `import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
import { createCsrfMiddleware, createStart } from "@tanstack/react-start";

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

export const startInstance = createStart(() => {
  return {
    requestMiddleware: [csrfMiddleware, clerkMiddleware()],
  };
});
`;

const authRoute = (kind: "sign-in" | "sign-up", tailwind = false) => {
  const component = kind === "sign-in" ? "SignIn" : "SignUp";
  const wrapper = tailwind
    ? `className="flex min-h-screen items-center justify-center"`
    : `style={{ display: "flex", minHeight: "100vh", alignItems: "center", justifyContent: "center" }}`;
  return `import { ${component} } from "@clerk/tanstack-react-start";
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/${kind}/$")({
  component: Page,
});

function Page() {
  return (
    <div ${wrapper}>
      <${component} />
    </div>
  );
}
`;
};

const authRoutes = (base: string, ext: "tsx" | "jsx", tailwind = false): FileAction[] => [
  {
    path: `${base}/sign-in.$.${ext}`,
    type: "create",
    content: authRoute("sign-in", tailwind),
    description: "Create sign-in route with <SignIn /> component",
  },
  {
    path: `${base}/sign-up.$.${ext}`,
    type: "create",
    content: authRoute("sign-up", tailwind),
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

describe("the whole plan", () => {
  it.effect("a create-start project gets a start file, the provider, routes, and route vars", () =>
    Effect.gen(function* () {
      expect(yield* plan(makeCtx(), { "src/routes/__root.tsx": ROOT_TSX })).toEqual({
        actions: [
          {
            path: "src/start.ts",
            type: "create",
            content: START_FILE,
            description: "Create start.ts with CSRF and Clerk middleware",
          },
          {
            path: "src/routes/__root.tsx",
            type: "modify",
            content: wrappedRoot("{ children }: { children: React.ReactNode }"),
            description: "Add ClerkProvider import and wrap body contents",
          },
          ...authRoutes("src/routes", "tsx"),
          ENV_ACTION,
        ],
        postInstructions: [],
      });
    }),
  );

  it.effect("a Clerk-only start file gains CSRF middleware before Clerk", () =>
    Effect.gen(function* () {
      expect(
        yield* plan(makeCtx(), {
          "src/routes/__root.tsx": ROOT_TSX,
          "src/start.ts": `import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
import { createStart } from "@tanstack/react-start";

export const startInstance = createStart(() => {
  return {
    requestMiddleware: [clerkMiddleware()],
  };
});
`,
        }),
      ).toEqual({
        actions: [
          {
            path: "src/start.ts",
            type: "modify",
            content: START_FILE,
            description: "Add CSRF middleware before Clerk in requestMiddleware",
          },
          {
            path: "src/routes/__root.tsx",
            type: "modify",
            content: wrappedRoot("{ children }: { children: React.ReactNode }"),
            description: "Add ClerkProvider import and wrap body contents",
          },
          ...authRoutes("src/routes", "tsx"),
          ENV_ACTION,
        ],
        postInstructions: [],
      });
    }),
  );

  it.effect("a project already set up with Clerk skips every file", () =>
    Effect.gen(function* () {
      expect(
        yield* plan(makeCtx({ existingClerk: true }), {
          "src/routes/__root.tsx": `import { ClerkProvider } from "@clerk/tanstack-react-start";\n\nexport default function Root() {}\n`,
          "src/start.ts": START_FILE,
          "src/routes/sign-in.$.tsx": "export {};\n",
          "src/routes/sign-up.$.tsx": "export {};\n",
          ".env": ROUTE_VARS,
        }),
      ).toEqual({
        actions: [
          { type: "skip", path: "src/start.ts", skipReason: "Already has Clerk middleware" },
          { type: "skip", path: "src/routes/__root.tsx", skipReason: "Already has ClerkProvider" },
          {
            type: "skip",
            path: "src/routes/sign-in.$.tsx",
            skipReason: "Sign-in route already exists",
          },
          {
            type: "skip",
            path: "src/routes/sign-up.$.tsx",
            skipReason: "Sign-up route already exists",
          },
          { type: "skip", path: ".env", skipReason: "Sign-in/sign-up route vars already set" },
        ],
        postInstructions: [],
      });
    }),
  );

  it.effect("a bootstrap with Tailwind adds the auth header and Tailwind routes", () =>
    Effect.gen(function* () {
      expect(
        yield* plan(
          makeCtx({
            isBootstrap: true,
            deps: { "@tanstack/react-start": "^1.168.10", tailwindcss: "^4.0.0" },
          }),
          { "src/routes/__root.tsx": ROOT_TSX },
        ),
      ).toEqual({
        actions: [
          {
            path: "src/start.ts",
            type: "create",
            content: START_FILE,
            description: "Create start.ts with CSRF and Clerk middleware",
          },
          {
            path: "src/routes/__root.tsx",
            type: "modify",
            content: `import { ClerkProvider, Show, SignInButton, SignUpButton, UserButton } from "@clerk/tanstack-react-start";
import { createRootRoute } from "@tanstack/react-router";

export const Route = createRootRoute({
  shellComponent: RootDocument,
});

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <ClerkProvider>
          <header className="flex h-16 items-center justify-end gap-4 border-b px-4">
            <Show when="signed-out">
              <SignInButton />
              <SignUpButton />
            </Show>
            <Show when="signed-in">
              <UserButton />
            </Show>
          </header>
          {children}
        </ClerkProvider>
      </body>
    </html>
  );
}
`,
            description: "Add ClerkProvider, wrap body contents, and add auth header",
          },
          ...authRoutes("src/routes", "tsx", true),
          ENV_ACTION,
        ],
        postInstructions: [],
      });
    }),
  );

  it.effect("a JavaScript app tree patches its start file and gets .jsx routes", () =>
    Effect.gen(function* () {
      expect(
        yield* plan(makeCtx({ typescript: false }), {
          "app/routes/__root.jsx": rootDocument("{ children }"),
          "app/start.js": `import { createStart } from "@tanstack/react-start";

export const startInstance = createStart(() => ({}));
`,
        }),
      ).toEqual({
        actions: [
          {
            path: "app/start.js",
            type: "modify",
            content: `import { createCsrfMiddleware, createStart } from "@tanstack/react-start";
import { clerkMiddleware } from "@clerk/tanstack-react-start/server";

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

export const startInstance = createStart(() => ({ requestMiddleware: [csrfMiddleware, clerkMiddleware()] }));
`,
            description: "Add CSRF middleware before Clerk in requestMiddleware",
          },
          {
            path: "app/routes/__root.jsx",
            type: "modify",
            content: wrappedRoot("{ children }"),
            description: "Add ClerkProvider import and wrap body contents",
          },
          ...authRoutes("app/routes", "jsx"),
          ENV_ACTION,
        ],
        postInstructions: [],
      });
    }),
  );

  it.effect("an installed Start too old for CSRF asks for an upgrade and the root by hand", () =>
    Effect.gen(function* () {
      expect(
        yield* plan(makeCtx({ deps: { "@tanstack/react-start": "catalog:" } }), {
          "node_modules/@tanstack/react-start/package.json": JSON.stringify({
            name: "@tanstack/react-start",
            version: "1.160.0",
          }),
        }),
      ).toEqual({
        actions: [
          {
            type: "skip",
            path: "src/start.ts",
            skipReason: "Needs @tanstack/react-start ^1.168.10 for CSRF middleware",
          },
          ...authRoutes("src/routes", "tsx"),
          ENV_ACTION,
        ],
        postInstructions: [
          "Upgrade @tanstack/react-start to ^1.168.10 and @tanstack/react-router to ^1.170.7 before adding CSRF middleware",
          'Then create src/start.ts that registers createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" }) and clerkMiddleware() in requestMiddleware, in that order',
          "Wrap your root route with <ClerkProvider> from @clerk/tanstack-react-start",
        ],
      });
    }),
  );
});

it.effect("uses app routes when an app tree is detected", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "app/start.tsx": `import { createStart } from "@tanstack/react-start";

export const start = createStart(() => {
  return {};
});
`,
    });

    expect(result.actions.some((action) => action.path === "app/routes/sign-in.$.tsx")).toBe(true);
    expect(result.actions.some((action) => action.path === "app/routes/sign-up.$.tsx")).toBe(true);
    expect(result.actions.some((action) => action.path === "src/routes/sign-in.$.tsx")).toBe(false);
  }),
);

it.effect("creates src/start.ts with clerkMiddleware when no start file exists", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx());

    const serverAction = result.actions.find((action) => action.path === "src/start.ts");
    expect(serverAction).toBeDefined();
    expect(serverAction?.type).toBe("create");
    if (serverAction?.type === "create") {
      expect(serverAction.content).toContain("clerkMiddleware");
      expect(serverAction.content).toContain("@clerk/tanstack-react-start/server");
      expect(serverAction.content).toContain("requestMiddleware");
      expect(serverAction.content).toContain("createCsrfMiddleware");
      expect(serverAction.content).toContain('ctx.handlerType === "serverFn"');
      expect(serverAction.content).toContain(`createStart(() => {
  return {
    requestMiddleware: [csrfMiddleware, clerkMiddleware()],
  };
});`);
    }
  }),
);

it.effect("asks for an upgrade instead of creating start.ts for an older Start app", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ deps: { "@tanstack/react-start": "^1.168.0" } }));

    const serverAction = result.actions.find((action) => action.path === "src/start.ts");
    expect(serverAction?.type).toBe("skip");
    expect(result.postInstructions).toContain(
      "Upgrade @tanstack/react-start to ^1.168.10 and @tanstack/react-router to ^1.170.7 before adding CSRF middleware",
    );
    expect(result.postInstructions.some((msg) => msg.includes("create src/start.ts"))).toBe(true);
  }),
);

it.effect.each(["latest", "catalog:", "workspace:*", "*"])(
  "asks to confirm the Start version instead of creating start.ts for %s",
  (specifier) =>
    Effect.gen(function* () {
      const result = yield* plan(makeCtx({ deps: { "@tanstack/react-start": specifier } }));

      expect(result.actions.find((action) => action.path === "src/start.ts")?.type).toBe("skip");
      expect(
        result.postInstructions.some((msg) =>
          msg.startsWith(`Could not confirm @tanstack/react-start (${specifier})`),
        ),
      ).toBe(true);
    }),
);

it.effect("uses the installed Start version over the declared specifier", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx({ deps: { "@tanstack/react-start": "catalog:" } }), {
      "node_modules/@tanstack/react-start/package.json": JSON.stringify({
        name: "@tanstack/react-start",
        version: "1.170.0",
      }),
    });

    expect(result.actions.find((action) => action.path === "src/start.ts")?.type).toBe("create");
  }),
);

it.effect("adds Clerk after existing CSRF middleware in an expression-body start callback", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { createStart, createCsrfMiddleware } from "@tanstack/react-start";
import { ClerkProvider } from "@clerk/tanstack-react-start";

const csrfMiddleware = createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" });
export const startInstance = createStart(() => ({
  requestMiddleware: [csrfMiddleware],
}));
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("modify");
    if (action?.type !== "modify") throw new Error("Expected modify action");
    expect(action.content).toContain("requestMiddleware: [csrfMiddleware, clerkMiddleware()]");
    expect(action.content.match(/requestMiddleware:/g)).toHaveLength(1);
    expect(action.content).toContain(
      'import { clerkMiddleware } from "@clerk/tanstack-react-start/server"',
    );
  }),
);

it.effect("does not duplicate Clerk middleware held in a variable", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
import { createCsrfMiddleware, createStart } from "@tanstack/react-start";

const csrfMiddleware = createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" });
const clerk = clerkMiddleware();
export const startInstance = createStart(() => ({ requestMiddleware: [csrfMiddleware, clerk] }));
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("skip");
    if (action?.type !== "skip") throw new Error("Expected skip action");
    expect(action.skipReason).toBe("Already has Clerk middleware");
  }),
);

it.effect("adds CSRF before a callback-local Clerk middleware variable", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
import { createStart } from "@tanstack/react-start";

export const startInstance = createStart(() => {
  const clerk = clerkMiddleware();
  return { requestMiddleware: [clerk] };
});
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("modify");
    if (action?.type !== "modify") throw new Error("Expected modify action");
    expect(action.content).toContain("requestMiddleware: [csrfMiddleware, clerk]");
    expect(action.content.match(/clerkMiddleware\(\)/g)).toHaveLength(1);
  }),
);

const CSRF_SETUP = `import { createCsrfMiddleware, createStart } from "@tanstack/react-start";
const csrfMiddleware = createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" });
`;

it.effect.each([
  [
    "an aliased import",
    `import { clerkMiddleware as clerk } from "@clerk/tanstack-react-start/server";
${CSRF_SETUP}export const startInstance = createStart(() => ({ requestMiddleware: [csrfMiddleware, clerk()] }));
`,
  ],
  [
    "a variable from an aliased import",
    `import { clerkMiddleware as clerk } from "@clerk/tanstack-react-start/server";
${CSRF_SETUP}const auth = clerk();
export const startInstance = createStart(() => ({ requestMiddleware: [csrfMiddleware, auth] }));
`,
  ],
  [
    "a let binding",
    `import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
${CSRF_SETUP}let auth = clerkMiddleware();
export const startInstance = createStart(() => ({ requestMiddleware: [csrfMiddleware, auth] }));
`,
  ],
  [
    "an exported binding",
    `import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
${CSRF_SETUP}export const auth = clerkMiddleware();
export const startInstance = createStart(() => ({ requestMiddleware: [csrfMiddleware, auth] }));
`,
  ],
] as const)("does not duplicate Clerk middleware registered through %s", ([, source]) =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": source,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("skip");
    if (action?.type !== "skip") throw new Error("Expected skip action");
    expect(action.skipReason).toBe("Already has Clerk middleware");
  }),
);

it.effect("registers Clerk under its aliased import name", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { clerkMiddleware as clerk } from "@clerk/tanstack-react-start/server";
${CSRF_SETUP}export const startInstance = createStart(() => ({ requestMiddleware: [csrfMiddleware] }));
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("modify");
    if (action?.type !== "modify") throw new Error("Expected modify action");
    expect(action.content).toContain("requestMiddleware: [csrfMiddleware, clerk()]");
    expect(action.content).not.toContain("clerkMiddleware()");
    expect(action.content.match(/@clerk\/tanstack-react-start\/server/g)).toHaveLength(1);
  }),
);

it.effect("resolves a middleware variable to its nearest declaration", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
${CSRF_SETUP}const auth = clerkMiddleware();
export const startInstance = createStart(() => {
  let auth = customMiddleware;
  return { requestMiddleware: [csrfMiddleware, auth] };
});
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("modify");
    if (action?.type !== "modify") throw new Error("Expected modify action");
    expect(action.content).toContain(
      "requestMiddleware: [csrfMiddleware, auth, clerkMiddleware()]",
    );
  }),
);

it.effect("preserves an existing requestMiddleware array in a block-body callback", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { createStart, createCsrfMiddleware } from "@tanstack/react-start";
const csrfMiddleware = createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" });
export const startInstance = createStart(() => {
  return { requestMiddleware: [csrfMiddleware, customMiddleware] };
});
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("modify");
    if (action?.type !== "modify") throw new Error("Expected modify action");
    expect(action.content).toContain(
      "requestMiddleware: [csrfMiddleware, customMiddleware, clerkMiddleware()]",
    );
    expect(action.content.match(/requestMiddleware:/g)).toHaveLength(1);
  }),
);

it.effect("adds a requestMiddleware property when the existing config has none", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { createStart } from "@tanstack/react-start";
export const startInstance = createStart(() => ({ defaultSsr: false }));
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("modify");
    if (action?.type !== "modify") throw new Error("Expected modify action");
    expect(action.content).toContain("requestMiddleware: [csrfMiddleware, clerkMiddleware()]");
    expect(action.content).toContain("createCsrfMiddleware");
    expect(action.content).toContain("defaultSsr: false");
  }),
);

it.effect("reports unsupported start config without writing an unused import", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { createStart } from "@tanstack/react-start";
export const startInstance = createStart(getConfig);
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("skip");
    if (action?.type !== "skip") throw new Error("Expected skip action");
    expect(action.skipReason).toContain("add clerkMiddleware() manually");
    expect(result.postInstructions).toContain(
      "Add clerkMiddleware() from @clerk/tanstack-react-start/server to requestMiddleware in src/start.ts, after any CSRF middleware",
    );
  }),
);

it.effect("does not replace a requestMiddleware value it cannot safely extend", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { createStart } from "@tanstack/react-start";
export const startInstance = createStart(() => ({ requestMiddleware: customMiddleware }));
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("skip");
    if (action?.type !== "skip") throw new Error("Expected skip action");
    expect(action.skipReason).toContain("add clerkMiddleware() manually");
  }),
);

it.effect(
  "asks for manual setup when an existing config has duplicate requestMiddleware keys",
  () =>
    Effect.gen(function* () {
      const result = yield* plan(makeCtx(), {
        "src/start.ts": `import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
import { createStart } from "@tanstack/react-start";
export const startInstance = createStart(() => {
  return {
    requestMiddleware: [clerkMiddleware()],
    requestMiddleware: [csrfMiddleware],
  };
});
`,
      });
      const action = result.actions.find((item) => item.path === "src/start.ts");
      expect(action?.type).toBe("skip");
      expect(result.postInstructions.some((msg) => msg.includes("clerkMiddleware()"))).toBe(true);
    }),
);

it.effect("adds CSRF before Clerk in an old Clerk-only start config", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
import { createStart } from "@tanstack/react-start";

export const startInstance = createStart(() => {
  return {
    requestMiddleware: [clerkMiddleware()],
  };
});
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("modify");
    if (action?.type !== "modify") throw new Error("Expected modify action");
    expect(action.content).toContain("requestMiddleware: [csrfMiddleware, clerkMiddleware()]");
    expect(action.content).toMatch(
      /import \{[^}]*createCsrfMiddleware[^}]*\} from "@tanstack\/react-start"/,
    );
    expect(action.content).toContain('ctx.handlerType === "serverFn"');
    expect(action.content.match(/clerkMiddleware\(\)/g)).toHaveLength(1);
    expect(result.postInstructions.some((msg) => msg.includes("CSRF"))).toBe(false);

    const rerun = yield* plan(makeCtx(), {
      "src/start.ts": action.content,
    });
    expect(rerun.actions.find((item) => item.path === "src/start.ts")?.type).toBe("skip");
    expect(rerun.postInstructions.some((msg) => msg.includes("CSRF"))).toBe(false);
  }),
);

it.effect("asks for an upgrade before adding CSRF to an older Start app", () =>
  Effect.gen(function* () {
    const original = `import { createStart } from "@tanstack/react-start";
import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
export const startInstance = createStart(() => ({ requestMiddleware: [clerkMiddleware()] }));
`;

    const result = yield* plan(makeCtx({ deps: { "@tanstack/react-start": "^1.167.17" } }), {
      "src/start.ts": original,
    });
    expect(result.actions.find((item) => item.path === "src/start.ts")?.type).toBe("skip");
    expect(
      result.postInstructions.some((msg) => msg.includes("Upgrade @tanstack/react-start")),
    ).toBe(true);
    expect(result.postInstructions.some((msg) => msg.includes("createCsrfMiddleware"))).toBe(true);
  }),
);

it.effect("keeps registered Clerk middleware when the Start version can't be confirmed", () =>
  Effect.gen(function* () {
    const original = `import { createStart } from "@tanstack/react-start";
import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
export const startInstance = createStart(() => ({ requestMiddleware: [clerkMiddleware()] }));
`;

    const result = yield* plan(makeCtx({ deps: { "@tanstack/react-start": "workspace:*" } }), {
      "src/start.ts": original,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("skip");
    if (action?.type !== "skip") throw new Error("Expected skip action");
    expect(action.skipReason).toBe("Could not safely add CSRF middleware automatically");
    expect(result.postInstructions.some((msg) => msg.startsWith("Add clerkMiddleware()"))).toBe(
      false,
    );
    expect(result.postInstructions.some((msg) => msg.startsWith("Could not confirm"))).toBe(true);
  }),
);

it.effect("matches the existing file's quotes and semicolons when adding CSRF", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { createStart } from '@tanstack/react-start'
import { clerkMiddleware } from '@clerk/tanstack-react-start/server'

export const startInstance = createStart(() => {
  return {
    requestMiddleware: [clerkMiddleware()],
  }
})
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("modify");
    if (action?.type !== "modify") throw new Error("Expected modify action");
    expect(action.content)
      .toBe(`import { createCsrfMiddleware, createStart } from '@tanstack/react-start'
import { clerkMiddleware } from '@clerk/tanstack-react-start/server'

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === 'serverFn',
})

export const startInstance = createStart(() => {
  return {
    requestMiddleware: [csrfMiddleware, clerkMiddleware()],
  }
})
`);
  }),
);

it.effect("adds Clerk on its own line in a multi-line middleware array", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { createCsrfMiddleware, createStart } from '@tanstack/react-start'
import { authkitMiddleware } from '@workos/authkit-tanstack-react-start'

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === 'serverFn',
})

export const startInstance = createStart(() => ({
  requestMiddleware: [
    csrfMiddleware,
    authkitMiddleware(),
  ],
}))
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("modify");
    if (action?.type !== "modify") throw new Error("Expected modify action");
    expect(action.content).toContain(`  requestMiddleware: [
    csrfMiddleware,
    authkitMiddleware(),
    clerkMiddleware(),
  ],`);
    expect(action.content).toContain(
      "import { clerkMiddleware } from '@clerk/tanstack-react-start/server'\n",
    );
  }),
);

it.effect("only merges the CSRF import into an import from @tanstack/react-start itself", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { getRequest } from "@tanstack/react-start/server";
import { createStart } from "@tanstack/react-start";
import { clerkMiddleware } from "@clerk/tanstack-react-start/server";

export const startInstance = createStart(() => ({ requestMiddleware: [clerkMiddleware()] }));
`,
    });
    const action = result.actions.find((item) => item.path === "src/start.ts");
    expect(action?.type).toBe("modify");
    if (action?.type !== "modify") throw new Error("Expected modify action");
    expect(action.content).toContain('import { getRequest } from "@tanstack/react-start/server";');
    expect(action.content).toContain(
      'import { createCsrfMiddleware, createStart } from "@tanstack/react-start";',
    );
  }),
);

it.effect("asks for manual CSRF setup when existing middleware is not Clerk-only", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { createStart } from "@tanstack/react-start";
import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
export const startInstance = createStart(() => ({
  requestMiddleware: [customMiddleware, clerkMiddleware()],
}));
`,
    });
    expect(result.actions.find((item) => item.path === "src/start.ts")?.type).toBe("skip");
    expect(result.postInstructions.some((msg) => msg.includes("createCsrfMiddleware"))).toBe(true);
  }),
);

it.effect("leaves custom middleware without known CSRF for manual setup", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { createStart } from "@tanstack/react-start";
export const startInstance = createStart(() => ({
  requestMiddleware: [customMiddleware],
}));
`,
    });
    expect(result.actions.find((item) => item.path === "src/start.ts")?.type).toBe("skip");
    expect(result.postInstructions.some((msg) => msg.includes("Add clerkMiddleware()"))).toBe(true);
    expect(result.postInstructions.some((msg) => msg.includes("createCsrfMiddleware"))).toBe(true);
  }),
);

it.effect("leaves an existing registered CSRF middleware in place", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/start.ts": `import { createStart, createCsrfMiddleware } from "@tanstack/react-start";
import { clerkMiddleware } from "@clerk/tanstack-react-start/server";
const csrfMiddleware = createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" });
export const startInstance = createStart(() => ({
  requestMiddleware: [csrfMiddleware, clerkMiddleware()],
}));
`,
    });
    expect(result.actions.find((item) => item.path === "src/start.ts")?.type).toBe("skip");
    expect(result.postInstructions.some((msg) => msg.includes("CSRF"))).toBe(false);
  }),
);

it.effect("creates app/start.ts when no start file exists and app base dir is detected", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "app/routes/__root.tsx": "export default function Root() {}",
    });

    const serverAction = result.actions.find((action) => action.path === "app/start.ts");
    expect(serverAction).toBeDefined();
    expect(serverAction?.type).toBe("create");
    if (serverAction?.type === "create") {
      expect(serverAction.content).toContain("clerkMiddleware");
      expect(serverAction.content).toContain("requestMiddleware");
    }
  }),
);

it.effect("does not emit a post-instruction to add middleware when start file is missing", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx());

    expect(
      result.postInstructions.some((msg) => msg.toLowerCase().includes("requestmiddleware")),
    ).toBe(false);
  }),
);

it.effect("places auth routes inside {-$locale} when locale dir detected", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/routes/{-$locale}/index.tsx": "export default function() {}",
    });

    expect(
      result.actions.some((action) => action.path === "src/routes/{-$locale}/sign-in.$.tsx"),
    ).toBe(true);
    expect(
      result.actions.some((action) => action.path === "src/routes/{-$locale}/sign-up.$.tsx"),
    ).toBe(true);
  }),
);

it.effect("prefers start file in baseDir over other directories", () =>
  Effect.gen(function* () {
    // Both src/start.ts and app/routes/__root.tsx exist.
    // baseDir resolves to "app" from __root.tsx, so app/start.ts should be
    // patched (or created), not src/start.ts.
    const result = yield* plan(makeCtx(), {
      "app/routes/__root.tsx": "export default function Root() {}",
      "src/start.ts": `import { createStart } from "@tanstack/react-start";
export const start = createStart(() => { return {}; });
`,
    });

    // Should create app/start.ts, not modify src/start.ts
    const appStart = result.actions.find((a) => a.path === "app/start.ts");
    const srcStart = result.actions.find((a) => a.path === "src/start.ts");
    expect(appStart).toBeDefined();
    expect(appStart?.type).toBe("create");
    expect(srcStart).toBeUndefined();
  }),
);

it.effect("adds auth header in root during bootstrap", () =>
  Effect.gen(function* () {
    const result = yield* plan(
      makeCtx({
        isBootstrap: true,
        deps: { "@tanstack/react-start": "1.0.0", tailwindcss: "4.0.0" },
      }),
      {
        "src/routes/__root.tsx": `import { createRootRoute } from "@tanstack/react-router";

export const Route = createRootRoute({
  shellComponent: RootDocument,
});

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
      </body>
    </html>
  );
}
`,
      },
    );
    const rootAction = result.actions.find((a) => a.path === "src/routes/__root.tsx");

    expect(rootAction?.type).toBe("modify");
    if (rootAction?.type !== "modify") throw new Error("Expected modify action");

    expect(rootAction.content).toContain('<Show when="signed-out">');
    expect(rootAction.content).toContain("<SignInButton />");
    expect(rootAction.content).toContain("<UserButton />");
    expect(rootAction.content).toContain(
      'className="flex h-16 items-center justify-end gap-4 border-b px-4"',
    );
    expect(rootAction.description).toContain("auth header");
  }),
);

it.effect("does not add auth header for non-bootstrap init", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/routes/__root.tsx": `import { createRootRoute } from "@tanstack/react-router";

export const Route = createRootRoute({
  shellComponent: RootDocument,
});

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
      </body>
    </html>
  );
}
`,
    });
    const rootAction = result.actions.find((a) => a.path === "src/routes/__root.tsx");

    expect(rootAction?.type).toBe("modify");
    if (rootAction?.type !== "modify") throw new Error("Expected modify action");

    expect(rootAction.content).toContain("ClerkProvider");
    expect(rootAction.content).not.toContain("<Show");
    expect(rootAction.content).not.toContain("<SignInButton");
  }),
);

it.effect("does not use locale dir when none detected", () =>
  Effect.gen(function* () {
    const result = yield* plan(makeCtx(), {
      "src/routes/index.tsx": "export default function() {}",
    });

    expect(result.actions.some((action) => action.path === "src/routes/sign-in.$.tsx")).toBe(true);
    expect(result.actions.some((action) => action.path === "src/routes/sign-up.$.tsx")).toBe(true);
  }),
);

it.effect(
  "falls back to the declared specifier when the installed package.json can't be read",
  () =>
    Effect.gen(function* () {
      const result = yield* plan(makeCtx({ deps: { "@tanstack/react-start": "^1.168.0" } }), {
        "node_modules/@tanstack/react-start/package.json": JSON.stringify({ version: "1.170.0" }),
      });
      const unreadable = yield* planInProject(
        tanstackStart.scaffold(makeCtx({ deps: { "@tanstack/react-start": "^1.168.0" } })),
        {
          "node_modules/@tanstack/react-start/package.json": JSON.stringify({ version: "1.170.0" }),
        },
        { unreadable: ["node_modules/@tanstack/react-start/package.json"] },
      );

      expect(result.actions.find((action) => action.path === "src/start.ts")?.type).toBe("create");
      expect(unreadable.actions.find((action) => action.path === "src/start.ts")?.type).toBe(
        "skip",
      );
    }),
);

it.effect.each(["src/start.ts", "src/routes/__root.tsx"])(
  "an unreadable %s fails the plan with the file's error",
  (path) =>
    Effect.gen(function* () {
      const exit = yield* runInProject(
        tanstackStart.scaffold(makeCtx()),
        { "src/start.ts": START_FILE, "src/routes/__root.tsx": ROOT_TSX },
        { unreadable: [path] },
      );

      expect(failureOf(exit)).toMatchObject({
        _tag: "ProjectFileError",
        path: `${PROJECT}/${path}`,
      });
    }),
);

// `clerk init` in a TanStack Start project held in memory, over the real
// service graph.
describe("clerk init in an in-memory TanStack Start project", () => {
  const PACKAGE_JSON = JSON.stringify({
    name: "web",
    dependencies: { "@tanstack/react-start": "^1.168.10", react: "19.0.0" },
  });
  const DETECTED = [
    "",
    "Detected TanStack Start",
    "",
    "Installing @clerk/tanstack-react-start for TanStack Start...",
    "",
  ];

  /** A fresh in-memory project to run `clerk init` in, with `log.*` output captured. */
  const setup = Effect.gen(function* () {
    const captured = yield* captureLog;
    const world = makeInitWorld();
    return {
      captured,
      world,
      run: (options: InitOptions = {}, scenario: InitScenario = {}) =>
        runInit(world, options, { mode: "agent", onPath: ["npm"], ...scenario }),
      err: () => Bun.stripANSI(captured.err),
    };
  });

  it.effect(
    "an agent's run adds the start file, provider, and routes and writes accountless keys",
    () =>
      Effect.gen(function* () {
        const { captured, world, run, err } = yield* setup;
        world.write({
          "package.json": PACKAGE_JSON,
          "tsconfig.json": "{}",
          "src/routes/__root.tsx": ROOT_TSX,
        });

        const result = yield* run();

        expect(result.error).toBeUndefined();
        expect(world.read("src/start.ts")).toBe(START_FILE);
        expect(world.read("src/routes/__root.tsx")).toBe(
          wrappedRoot("{ children }: { children: React.ReactNode }"),
        );
        expect(world.read("src/routes/sign-in.$.tsx")).toBe(authRoute("sign-in"));
        expect(world.read("src/routes/sign-up.$.tsx")).toBe(authRoute("sign-up"));
        expect(world.read(".env.local")).toBe(
          `${ROUTE_VARS}\n# Clerk\nVITE_CLERK_PUBLISHABLE_KEY=${ACCOUNTLESS_APP.publishable_key}\nCLERK_SECRET_KEY=${ACCOUNTLESS_APP.secret_key}\n`,
        );
        expect(captured.out).toBe("");
        expect(err()).toBe(
          [
            ...DETECTED,
            "clerk init will make the following changes:",
            "",
            "  CREATE  src/start.ts",
            "  MODIFY  src/routes/__root.tsx — Add ClerkProvider import and wrap body contents",
            "  CREATE  src/routes/sign-in.$.tsx",
            "  CREATE  src/routes/sign-up.$.tsx",
            "  MODIFY  .env.local — Add sign-in/sign-up route env vars",
            "",
            "",
            "✓ Clerk has been set up in your project",
            "",
            "  + src/start.ts",
            "  ~ src/routes/__root.tsx",
            "  + src/routes/sign-in.$.tsx",
            "  + src/routes/sign-up.$.tsx",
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
          "npm install --ignore-scripts @clerk/tanstack-react-start",
        ]);
        expect(result.stage).toBe("done");
      }),
  );

  it.effect("a root route that can't be read fails at the scaffold stage", () =>
    Effect.gen(function* () {
      const { world, run, err } = yield* setup;
      world.write({ "package.json": PACKAGE_JSON, "src/routes/__root.tsx": ROOT_TSX });
      const root = `${PROJECT}/src/routes/__root.tsx`;

      const result = yield* run({}, { unreadable: [root] });

      expect(result.error).toEqual({
        kind: "unexpected",
        message: `PermissionDenied: FileSystem.readFileString (${root})`,
      });
      expect(err()).toBe(DETECTED.slice(0, -1).join("\n"));
      expect(result.stage).toBe("scaffold");
    }),
  );
});
