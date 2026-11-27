import { Effect } from "effect";
import { parseModule } from "magicast";
import {
  addBootstrapHeader,
  authFileSpecs,
  hasTailwindStyles,
  insertAfterLastImport,
  jsxAuthPageContent,
  jsxExt,
  parseMajorVersion,
  printModule,
  safeAddImport,
  SIGN_ROUTE_ENV_VARS,
} from "./templates.js";
import {
  findFirstDirMatch,
  findFirstFile,
  readProjectFile,
  scaffoldAuthFiles,
  scaffoldConfigFile,
  scaffoldEnvVars,
} from "./helpers.js";
import type { FrameworkScaffold, FileAction, ProjectContext, ScaffoldPlan } from "./types.js";

type RootScaffoldResult = {
  action: FileAction | null;
  needsManualLoaderMerge: boolean;
};

type RoutesScaffoldResult = {
  action: FileAction | null;
  /** True when the routes file exists but couldn't be parsed — user must wire manually. */
  needsManualRouteWire: boolean;
};

function addServerImport(source: string, imported: "clerkMiddleware" | "rootAuthLoader"): string {
  if (source.includes(imported)) return source;
  return safeAddImport(source, "@clerk/react-router/server", imported);
}

function addServerImports(source: string, includeRootAuthLoader: boolean): string {
  const withMiddleware = addServerImport(source, "clerkMiddleware");
  return includeRootAuthLoader ? addServerImport(withMiddleware, "rootAuthLoader") : withMiddleware;
}

function addClientImport(source: string, imported: string): string {
  if (source.includes(imported)) return source;
  return safeAddImport(source, "react-router", imported);
}

function hasLoaderExport(source: string): boolean {
  return source.includes("export const loader");
}

function addMiddlewareExport(source: string): string {
  if (source.includes("export const middleware")) return source;
  return insertAfterLastImport(source, "\nexport const middleware = [clerkMiddleware()];\n");
}

function addLoaderExport(source: string, typescript: boolean): string {
  if (hasLoaderExport(source)) return source;

  const middlewareIdx = source.indexOf("export const middleware");
  if (middlewareIdx === -1) return source;

  const lineEnd = source.indexOf("\n", middlewareIdx);
  if (lineEnd === -1) return source;

  const argsParam = typescript ? "(args: Parameters<typeof rootAuthLoader>[0])" : "(args)";
  return (
    source.slice(0, lineEnd + 1) +
    `\nexport const loader = ${argsParam} => rootAuthLoader(args);\n` +
    source.slice(lineEnd + 1)
  );
}

function addLoaderDataBinding(source: string): { content: string; hasLoaderData: boolean } {
  if (source.includes("loaderData }: Route.ComponentProps")) {
    return { content: source, hasLoaderData: true };
  }

  if (source.includes("const loaderData = useLoaderData<typeof loader>()")) {
    return { content: source, hasLoaderData: true };
  }

  const withImport = addClientImport(source, "useLoaderData");
  const updated = withImport.replace(
    /(export\s+default\s+function\s+\w+\([^)]*\)\s*\{)/,
    "$1\n  const loaderData = useLoaderData<typeof loader>();",
  );

  return {
    content: updated,
    hasLoaderData: updated !== withImport,
  };
}

function describeRootAction(options: {
  hasLoaderData: boolean;
  needsManualLoaderMerge: boolean;
  isBootstrap: boolean;
}): string {
  const suffix = options.isBootstrap ? ", and auth header" : "";

  if (options.needsManualLoaderMerge) {
    return `Add ClerkProvider and clerkMiddleware (manual rootAuthLoader merge still required)${suffix}`;
  }

  if (options.hasLoaderData) {
    return `Add ClerkProvider, clerkMiddleware, rootAuthLoader, and loaderData wiring${suffix}`;
  }

  return `Add ClerkProvider, clerkMiddleware, and rootAuthLoader (manual loaderData wiring may be needed)${suffix}`;
}

function wrapOutletWithProvider(source: string, hasLoaderData: boolean): string {
  if (!source.includes("<Outlet") || source.includes("<ClerkProvider")) return source;

  const providerProps = hasLoaderData ? " loaderData={loaderData}" : "";
  return source.replace(
    /(<Outlet\s*\/>)/,
    `<ClerkProvider${providerProps}>\n        $1\n      </ClerkProvider>`,
  );
}

/**
 * Detect an i18n optional locale segment in existing React Router route files.
 * React Router uses `($locale).` or `($lang).` prefix for optional locale params.
 */
function matchLocalePrefix(entry: string): string | null {
  const match = entry.match(/^(\(\$(?:locale|lang)\))\./);
  return match?.[1] ?? null;
}

function detectLocalePrefix(cwd: string) {
  return findFirstDirMatch(cwd, "app/routes", matchLocalePrefix);
}

function authRoutePath(
  ctx: ProjectContext,
  kind: "sign-in" | "sign-up",
  localePrefix: string | null,
): string {
  const prefix = localePrefix ? `${localePrefix}.` : "";
  return `app/routes/${prefix}${kind}.${jsxExt(ctx)}`;
}

function scaffoldAuthRoutes(ctx: ProjectContext, localePrefix: string | null) {
  const tailwind = hasTailwindStyles(ctx);
  return scaffoldAuthFiles(
    ctx.cwd,
    authFileSpecs({
      path: (kind) => authRoutePath(ctx, kind, localePrefix),
      content: (kind) => jsxAuthPageContent(kind, "@clerk/react-router", tailwind),
      surface: "route",
    }),
  );
}

const scaffoldRoot = Effect.fn("reactRouter.scaffoldRoot")(function* (ctx: ProjectContext) {
  const rootPath = yield* findFirstFile(ctx.cwd, ["app/root.tsx", "app/root.jsx"]);
  if (!rootPath) {
    return { action: null, needsManualLoaderMerge: false } satisfies RootScaffoldResult;
  }

  const content = yield* readProjectFile(ctx.cwd, rootPath);

  if (content.includes("ClerkProvider")) {
    return {
      action: { type: "skip", path: rootPath, skipReason: "Already has ClerkProvider" },
      needsManualLoaderMerge: false,
    } satisfies RootScaffoldResult;
  }

  const hasExistingLoader = hasLoaderExport(content);
  const needsManualLoaderMerge = hasExistingLoader && !content.includes("rootAuthLoader");

  let result = addServerImports(content, !needsManualLoaderMerge);
  result = safeAddImport(result, "@clerk/react-router", "ClerkProvider");
  result = addMiddlewareExport(result);
  result = hasExistingLoader ? result : addLoaderExport(result, ctx.typescript);
  const loaderDataResult = needsManualLoaderMerge
    ? { content: result, hasLoaderData: false }
    : addLoaderDataBinding(result);
  result = wrapOutletWithProvider(loaderDataResult.content, loaderDataResult.hasLoaderData);

  if (ctx.isBootstrap) {
    result = addBootstrapHeader(result, "@clerk/react-router", hasTailwindStyles(ctx));
  }

  return {
    action: {
      path: rootPath,
      type: "modify",
      content: result,
      description: describeRootAction({
        hasLoaderData: loaderDataResult.hasLoaderData,
        needsManualLoaderMerge,
        isBootstrap: Boolean(ctx.isBootstrap),
      }),
    },
    needsManualLoaderMerge,
  } satisfies RootScaffoldResult;
});

/**
 * Enable the `future.v8_middleware` flag in react-router.config.
 * React Router v7 requires this opt-in flag to activate the middleware API
 * that clerkMiddleware() depends on. It becomes the default in v8.
 */
function enableV8Middleware(content: string): string {
  try {
    const mod = parseModule(content);
    const defaultExport = mod.exports.default;
    if (!defaultExport || typeof defaultExport !== "object") return content;

    if (!defaultExport.future) defaultExport.future = {};
    defaultExport.future.v8_middleware = true;
    return printModule(mod, content);
  } catch {
    if (content.includes("future:")) {
      return content.replace(/(future:\s*\{)/, "$1\n    v8_middleware: true,");
    }
    return content.replace(
      /(}\s*satisfies\s*Config)/,
      "  future: {\n    v8_middleware: true,\n  },\n$1",
    );
  }
}

/**
 * Ensure `route` is included in the import from `@react-router/dev/routes`.
 * Handles the common pattern: `import { ..., index } from "@react-router/dev/routes"`.
 */
function ensureRouteImported(source: string): string {
  // Check whether `route` is already a named import from the routes package.
  const importMatch = source.match(
    /import\s*\{([^}]*)\}\s*from\s*["']@react-router\/dev\/routes["']/,
  );
  if (!importMatch || /\broute\b/.test(importMatch[1]!)) return source;

  return source.replace(
    /(\bimport\s*\{[^}]*)(\}\s*from\s*["']@react-router\/dev\/routes["'])/,
    (_, imports, rest) => `${imports.trimEnd()}, route${rest}`,
  );
}

/**
 * Build the two route() call strings for sign-in and sign-up,
 * accounting for an optional locale prefix and the project's JS/TS extension.
 */
function buildRouteEntries(
  ctx: ProjectContext,
  localePrefix: string | null,
): { signIn: string; signUp: string } {
  const ext = jsxExt(ctx);
  const prefix = localePrefix ? `${localePrefix}/` : "";
  const signInFile = localePrefix
    ? `routes/${localePrefix}.sign-in.${ext}`
    : `routes/sign-in.${ext}`;
  const signUpFile = localePrefix
    ? `routes/${localePrefix}.sign-up.${ext}`
    : `routes/sign-up.${ext}`;

  return {
    signIn: `route("${prefix}sign-in/*", "${signInFile}")`,
    signUp: `route("${prefix}sign-up/*", "${signUpFile}")`,
  };
}

/**
 * Check whether a route() call for the given URL path already exists in source.
 * Matches any quote style and is file-extension-agnostic.
 */
function hasRouteForPath(source: string, urlPath: string): boolean {
  const escaped = urlPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`route\\s*\\(\\s*["'\`]${escaped}["'\`]`).test(source);
}

/**
 * Inject sign-in/sign-up route() calls into `app/routes.ts`.
 *
 * Only injects routes that are not already present (checked by URL path,
 * not by file reference — so the check is extension-agnostic and idempotent).
 *
 * Strategy (in order):
 *  1. Try to find the canonical `export default [...] satisfies RouteConfig` pattern
 *     and append entries inside the array literal.
 *  2. If not found, attempt a simpler append before the closing `]` of any default export array.
 *  3. Return null (unmodified) when neither strategy can safely apply.
 */
function injectRouteEntries(
  source: string,
  ctx: ProjectContext,
  localePrefix: string | null,
): string | null {
  const prefix = localePrefix ? `${localePrefix}/` : "";
  const signInPath = `${prefix}sign-in/*`;
  const signUpPath = `${prefix}sign-up/*`;

  const hasSignIn = hasRouteForPath(source, signInPath);
  const hasSignUp = hasRouteForPath(source, signUpPath);

  if (hasSignIn && hasSignUp) return source;

  const { signIn, signUp } = buildRouteEntries(ctx, localePrefix);
  const missing = [!hasSignIn && signIn, !hasSignUp && signUp].filter(
    (e): e is string => e !== false,
  );
  const newEntries = missing.join(",\n  ");

  // Strategy 1: canonical create-react-router pattern.
  const canonicalPattern = /export default \[([^\]]*)\]\s*satisfies\s*RouteConfig\s*;/s;
  const canonical = source.match(canonicalPattern);
  if (canonical) {
    const innerContent = canonical[1]!.trimEnd();
    const separator = innerContent.length > 0 && !innerContent.endsWith(",") ? "," : "";
    const newInner = `${innerContent}${separator}\n  ${newEntries},\n`;
    return source.replace(canonicalPattern, `export default [${newInner}] satisfies RouteConfig;`);
  }

  // Strategy 2: any `export default [...]` array (no satisfies).
  const simplePattern = /(export\s+default\s+\[)([\s\S]*?)(\]\s*;)/;
  const simple = source.match(simplePattern);
  if (simple) {
    const innerContent = simple[2]!.trimEnd();
    const separator = innerContent.length > 0 && !innerContent.endsWith(",") ? "," : "";
    const newInner = `${innerContent}${separator}\n  ${newEntries},\n`;
    return source.replace(simplePattern, `$1${newInner}$3`);
  }

  return null;
}

const scaffoldRoutes = Effect.fn("reactRouter.scaffoldRoutes")(function* (
  ctx: ProjectContext,
  localePrefix: string | null,
) {
  const routesPath = yield* findFirstFile(ctx.cwd, ["app/routes.ts", "app/routes.js"]);
  if (!routesPath) {
    return { action: null, needsManualRouteWire: false } satisfies RoutesScaffoldResult;
  }

  const content = yield* readProjectFile(ctx.cwd, routesPath);

  const updated = injectRouteEntries(content, ctx, localePrefix);
  if (updated === null) {
    return { action: null, needsManualRouteWire: true } satisfies RoutesScaffoldResult;
  }

  if (updated === content) {
    return {
      action: { type: "skip", path: routesPath, skipReason: "Routes already wired" },
      needsManualRouteWire: false,
    } satisfies RoutesScaffoldResult;
  }

  const withImport = ensureRouteImported(updated);
  return {
    action: {
      path: routesPath,
      type: "modify",
      content: withImport,
      description: "Wire sign-in and sign-up routes into app/routes.ts",
    },
    needsManualRouteWire: false,
  } satisfies RoutesScaffoldResult;
});

function shouldEnableV8MiddlewareFlag(ctx: ProjectContext): boolean {
  const major = parseMajorVersion(ctx.deps["react-router"] ?? "");
  return major !== null && major < 8;
}

function scaffoldConfig(ctx: ProjectContext) {
  if (!shouldEnableV8MiddlewareFlag(ctx)) return Effect.succeed(null);

  return scaffoldConfigFile(ctx.cwd, {
    candidates: ["react-router.config.ts", "react-router.config.js"],
    existsCheck: "v8_middleware",
    modify: enableV8Middleware,
    description: "Enable v8_middleware future flag for Clerk middleware",
    existingSkipReason: "Already has v8_middleware flag",
    missingAction: null,
  });
}

type ViteScaffoldResult = {
  action: FileAction | null;
  /** True when the noExternal entry is needed but couldn't be applied — user must wire manually. */
  needsManualViteWire: boolean;
};

/**
 * Add `ssr.noExternal: ["@clerk/react-router"]` to the vite config.
 * React Router v8 ships development/production conditional exports; `react-router dev`
 * externalizes @clerk/react-router for SSR, so it resolves react-router's production
 * build while app code gets the development build — two Router contexts, and every
 * SSR render throws "useNavigate() may be used only in the context of a <Router>".
 * https://github.com/remix-run/react-router/issues/15232
 */
function addClerkNoExternal(content: string): string {
  try {
    const mod = parseModule(content);
    const defaultExport = mod.exports.default;
    if (!defaultExport || typeof defaultExport !== "object") return content;

    // `export default defineConfig({...})` proxies the call expression; property writes on it
    // throw, so operate on the call's first argument (the config object) instead.
    const config = defaultExport.$type === "function-call" ? defaultExport.$args[0] : defaultExport;
    if (!config || typeof config !== "object") return content;

    if (!config.ssr) config.ssr = {};
    if (config.ssr.noExternal === undefined) config.ssr.noExternal = [];
    // boolean/string/regex noExternal: leave it and let the caller emit the manual instruction
    if (!Array.isArray(config.ssr.noExternal)) return content;

    if (!config.ssr.noExternal.includes("@clerk/react-router")) {
      config.ssr.noExternal.push("@clerk/react-router");
    }
    return printModule(mod, content);
  } catch {
    return content;
  }
}

const scaffoldViteConfig = Effect.fn("reactRouter.scaffoldViteConfig")(function* (
  ctx: ProjectContext,
) {
  // The dual-instance issue only exists in v8's conditional exports; v7 doesn't need this.
  if (shouldEnableV8MiddlewareFlag(ctx)) {
    return { action: null, needsManualViteWire: false } satisfies ViteScaffoldResult;
  }

  const configPath = yield* findFirstFile(ctx.cwd, [
    "vite.config.ts",
    "vite.config.js",
    "vite.config.mts",
    "vite.config.mjs",
  ]);
  if (!configPath) return { action: null, needsManualViteWire: true } satisfies ViteScaffoldResult;

  const content = yield* readProjectFile(ctx.cwd, configPath);
  if (content.includes("@clerk/react-router")) {
    return {
      action: {
        type: "skip",
        path: configPath,
        skipReason: "Already references @clerk/react-router in vite config",
      },
      needsManualViteWire: false,
    } satisfies ViteScaffoldResult;
  }

  const updated = addClerkNoExternal(content);
  if (updated === content) {
    return { action: null, needsManualViteWire: true } satisfies ViteScaffoldResult;
  }

  return {
    action: {
      path: configPath,
      type: "modify",
      content: updated,
      description: "Add @clerk/react-router to ssr.noExternal (React Router v8 dev SSR fix)",
    },
    needsManualViteWire: false,
  } satisfies ViteScaffoldResult;
});

export const reactRouter: FrameworkScaffold = {
  name: "React Router",
  dep: "react-router",
  minMajorVersion: 7,

  matches: (ctx) => ctx.framework.dep === "react-router",

  scaffold: Effect.fn("reactRouter.scaffold")(function* (ctx: ProjectContext) {
    const [configAction, viteResult, rootResult, localePrefix, envAction] = yield* Effect.all(
      [
        scaffoldConfig(ctx),
        scaffoldViteConfig(ctx),
        scaffoldRoot(ctx),
        detectLocalePrefix(ctx.cwd),
        scaffoldEnvVars(ctx, SIGN_ROUTE_ENV_VARS.vite),
      ],
      { concurrency: "unbounded" },
    );
    const [authActions, routesResult] = yield* Effect.all(
      [scaffoldAuthRoutes(ctx, localePrefix), scaffoldRoutes(ctx, localePrefix)],
      { concurrency: "unbounded" },
    );

    const rootAction = rootResult.action;
    const actions = [
      configAction,
      viteResult.action,
      rootAction,
      ...authActions,
      routesResult.action,
      envAction,
    ].filter((action): action is FileAction => action !== null);
    const postInstructions: string[] = [];

    if (!rootAction) {
      postInstructions.push(
        "Add ClerkProvider, clerkMiddleware(), and rootAuthLoader() to your app/root.tsx. See: https://clerk.com/docs/react-router/getting-started/quickstart",
      );
    }

    if (routesResult.needsManualRouteWire) {
      const ext = jsxExt(ctx);
      postInstructions.push(
        `Add sign-in and sign-up routes to app/routes.ts: route('sign-in/*', 'routes/sign-in.${ext}') and route('sign-up/*', 'routes/sign-up.${ext}')`,
      );
    }

    if (viteResult.needsManualViteWire) {
      postInstructions.push(
        "React Router v8 needs `ssr: { noExternal: ['@clerk/react-router'] }` in your vite config — without it, dev SSR fails with \"useNavigate() may be used only in the context of a <Router>\". See: https://github.com/remix-run/react-router/issues/15232",
      );
    }

    if (rootAction?.type === "modify" && rootResult.needsManualLoaderMerge) {
      postInstructions.push(
        "Update your existing app/root.tsx loader to import and call rootAuthLoader(args), then pass that loaderData to <ClerkProvider>.",
      );
    }

    return { actions, postInstructions } satisfies ScaffoldPlan;
  }),
};
