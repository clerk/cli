import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import {
  addSuspenseImport,
  authFileSpecs,
  type AuthKind,
  hasTailwindStyles,
  injectHeaderInProvider,
  jsxAuthPageContent,
  jsxExt,
  safeAddImport,
  SIGN_ROUTE_ENV_VARS,
  srcPrefix,
  wrapBodyWithProvider,
} from "./templates.js";
import {
  dirExists,
  fileExists,
  findFirstFile,
  readProjectFile,
  scaffoldAuthFiles,
  scaffoldEnvVars,
  scaffoldNextjsMiddleware,
} from "./helpers.js";
import { enrichNextjsContext } from "./nextjs-context.js";
import type { FrameworkScaffold, FileAction, ProjectContext, ScaffoldPlan } from "./types.js";

// Place the Suspense import after the Clerk and Next.js imports, before local and CSS imports.
function precedesSuspenseImport(specifier: string): boolean {
  return specifier === "@clerk/nextjs" || specifier === "next" || specifier.startsWith("next/");
}

const scaffoldLayout = Effect.fn("nextjsApp.scaffoldLayout")(function* (ctx: ProjectContext) {
  const base = srcPrefix(ctx);
  const jsx = jsxExt(ctx);
  const expectedPath = ctx.layoutPath ?? `${base}app/layout.${jsx}`;

  if (!ctx.layoutPath) {
    return {
      type: "skip",
      path: expectedPath,
      skipReason: "Layout file not found",
    } satisfies FileAction;
  }

  const layoutPath = ctx.layoutPath;
  if (!(yield* fileExists(join(ctx.cwd, layoutPath)))) {
    return {
      type: "skip",
      path: layoutPath,
      skipReason: "Layout file not found",
    } satisfies FileAction;
  }

  const content = yield* readProjectFile(ctx.cwd, layoutPath);

  if (content.includes("ClerkProvider")) {
    return {
      type: "skip",
      path: layoutPath,
      skipReason: "Already has ClerkProvider",
    } satisfies FileAction;
  }

  let newContent = safeAddImport(content, "@clerk/nextjs", "ClerkProvider");

  // TODO: Consider using AST (e.g. ts-morph) for JSX manipulation to enforce
  // modifying the default export. Magicast does not support JSX/TSX.
  const hasBody = newContent.includes("<body");

  if (hasBody) {
    newContent = wrapBodyWithProvider(newContent, "ClerkProvider");
  }

  if (ctx.isBootstrap && hasBody) {
    newContent = safeAddImport(newContent, "@clerk/nextjs", "Show");
    newContent = safeAddImport(newContent, "@clerk/nextjs", "SignInButton");
    newContent = safeAddImport(newContent, "@clerk/nextjs", "SignUpButton");
    newContent = safeAddImport(newContent, "@clerk/nextjs", "UserButton");
    newContent = addSuspenseImport(newContent, precedesSuspenseImport);
    newContent = injectHeaderInProvider(newContent, hasTailwindStyles(ctx), { suspense: true });
  }

  return {
    path: layoutPath,
    type: "modify",
    content: newContent,
    description: hasBody
      ? ctx.isBootstrap
        ? "Add ClerkProvider, wrap body contents, and add auth header"
        : "Add ClerkProvider import and wrap body contents"
      : "Add ClerkProvider import (manual wrapping needed)",
  } satisfies FileAction;
});

function authPagePath(ctx: ProjectContext, kind: AuthKind): string {
  const localeSegment = ctx.i18nLocaleDir ? `${ctx.i18nLocaleDir}/` : "";
  return `${srcPrefix(ctx)}app/${localeSegment}${kind}/[[...${kind}]]/page.${jsxExt(ctx)}`;
}

const PAGE_EXTENSIONS = ["tsx", "jsx", "ts", "js"] as const;
const OPTIONAL_CATCH_ALL = /^\[\[\.\.\.[^\]]+\]\]$/;

function isRouteGroup(segment: string): boolean {
  return segment.startsWith("(") && segment.endsWith(")");
}

/** List the directories in `dir`, sorted so the scan is deterministic. A missing `dir` has none. */
const listDirs = (cwd: string, dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const names = yield* fs.readDirectory(join(cwd, dir));
    const dirs: string[] = [];
    for (const name of names) {
      if (yield* dirExists(join(cwd, dir, name))) dirs.push(name);
    }
    return dirs.toSorted();
  }).pipe(Effect.orElseSucceed((): string[] => []));

/** Find a page in an optional catch-all under `dir`, looking through any route groups in between. */
const findCatchAllPage = (
  cwd: string,
  dir: string,
): Effect.Effect<string | null, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const names = yield* listDirs(cwd, dir);

    for (const name of names.filter((n) => OPTIONAL_CATCH_ALL.test(n))) {
      const page = yield* findFirstFile(
        cwd,
        PAGE_EXTENSIONS.map((ext) => `${dir}/${name}/page.${ext}`),
      );
      if (page) return page;
    }

    for (const name of names.filter(isRouteGroup)) {
      const page = yield* findCatchAllPage(cwd, `${dir}/${name}`);
      if (page) return page;
    }

    return null;
  });

/**
 * Find an existing optional catch-all auth page that serves the same URL as `authPagePath`.
 * Route groups like `(marketing)` don't change the URL, so they may appear at any depth,
 * before or after the i18n locale segment, and between the auth segment and its catch-all.
 * The catch-all's parameter name doesn't change the URL either, so `sign-in/[[...rest]]`
 * counts too.
 */
const findExistingAuthPage = Effect.fn("nextjsApp.findExistingAuthPage")(function* (
  ctx: ProjectContext,
  kind: AuthKind,
) {
  const pending = [{ dir: `${srcPrefix(ctx)}app`, needsLocale: Boolean(ctx.i18nLocaleDir) }];

  while (pending.length > 0) {
    const { dir, needsLocale } = pending.shift()!;

    if (!needsLocale) {
      const page = yield* findCatchAllPage(ctx.cwd, `${dir}/${kind}`);
      if (page) return page;
    }

    for (const name of yield* listDirs(ctx.cwd, dir)) {
      if (isRouteGroup(name)) {
        pending.push({ dir: `${dir}/${name}`, needsLocale });
      } else if (needsLocale && name === ctx.i18nLocaleDir) {
        pending.push({ dir: `${dir}/${name}`, needsLocale: false });
      }
    }
  }

  return null;
});

function scaffoldAuthPages(ctx: ProjectContext) {
  const tailwind = hasTailwindStyles(ctx);
  return scaffoldAuthFiles(
    ctx.cwd,
    authFileSpecs({
      path: (kind) => authPagePath(ctx, kind),
      content: (kind) => jsxAuthPageContent(kind, "@clerk/nextjs", tailwind, { suspense: true }),
      surface: "page",
    }),
    { findExisting: (kind) => findExistingAuthPage(ctx, kind) },
  );
}

export const nextjsApp: FrameworkScaffold = {
  name: "Next.js (App Router)",
  dep: "next",
  variant: "app-router",
  minMajorVersion: 13,

  enrichContext: enrichNextjsContext,

  matches: (ctx) => ctx.framework.dep === "next" && ctx.variant !== "pages-router",

  scaffold: Effect.fn("nextjsApp.scaffold")(function* (ctx: ProjectContext) {
    const [middlewareAction, layoutAction, authActions, envAction] = yield* Effect.all(
      [
        scaffoldNextjsMiddleware(ctx),
        scaffoldLayout(ctx),
        scaffoldAuthPages(ctx),
        scaffoldEnvVars(ctx, SIGN_ROUTE_ENV_VARS.nextjs),
      ],
      { concurrency: "unbounded" },
    );

    return {
      actions: [middlewareAction, layoutAction, ...authActions, envAction],
      postInstructions: [
        "Routes are public by default — protect pages, Route Handlers, and Server Actions individually with `await auth.protect()`. See: https://clerk.com/docs/reference/nextjs/auth",
      ],
    } satisfies ScaffoldPlan;
  }),
};
