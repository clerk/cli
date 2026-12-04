import { join } from "node:path";
import { Effect } from "effect";
import { resolveNextjsMiddlewareBasename, scriptExt, srcPrefix } from "./templates.js";
import { dirExists, fileExists, findFirstFile } from "./helpers.js";
import type { ProjectContext } from "./types.js";

/**
 * Determine the correct middleware filename for a Next.js project.
 * Next.js 16+ uses proxy.ts, ≤15 uses middleware.ts.
 *
 * Priority: existing file > version-based > default to proxy (latest convention).
 */
const detectMiddlewareBasename = Effect.fn("nextjs.detectMiddlewareBasename")(function* (
  cwd: string,
  srcDir: boolean,
  ext: string,
  nextVersion: string | undefined,
) {
  const base = srcPrefix({ srcDir });

  // Existing file takes precedence
  if (yield* fileExists(join(cwd, `${base}proxy.${ext}`))) return "proxy" as const;
  if (yield* fileExists(join(cwd, `${base}middleware.${ext}`))) return "middleware" as const;

  return resolveNextjsMiddlewareBasename(nextVersion);
});

function detectNextjsVariant(dirs: {
  srcDir: boolean;
  srcAppDir: boolean;
  srcPagesDir: boolean;
  rootAppDir: boolean;
  rootPagesDir: boolean;
}): NonNullable<ProjectContext["variant"]> {
  const appExists = dirs.srcDir ? dirs.srcAppDir : dirs.rootAppDir;
  if (appExists) return "app-router";

  const pagesExists = dirs.srcDir ? dirs.srcPagesDir : dirs.rootPagesDir;
  if (pagesExists) return "pages-router";

  return "app-router"; // Default for new Next.js projects
}

function detectLayoutPath(
  cwd: string,
  variant: ProjectContext["variant"],
  srcDir: boolean,
  ext: string,
) {
  const base = srcPrefix({ srcDir });

  if (variant === "pages-router") {
    return findFirstFile(cwd, [`${base}pages/_app.${ext}x`, `${base}pages/_app.${ext}`]);
  }
  return findFirstFile(cwd, [`${base}app/layout.${ext}x`, `${base}app/layout.${ext}`]);
}

/**
 * Common i18n locale directory names used by next-intl and similar libraries.
 * These are checked in order — "[locale]" is the most common convention.
 */
const I18N_DIR_NAMES = ["[locale]", "[lang]"] as const;

/**
 * Detect an i18n locale directory directly under the app folder.
 * Returns the directory name (e.g., "[locale]") if found, null otherwise.
 *
 * A directory qualifies when it matches a known i18n segment name AND
 * contains a layout file — confirming it's the routing root for localized pages,
 * not an unrelated dynamic route.
 */
const detectI18nLocaleDir = Effect.fn("nextjs.detectI18nLocaleDir")(function* (
  cwd: string,
  srcDir: boolean,
  ext: string,
) {
  const base = srcPrefix({ srcDir });

  for (const dirName of I18N_DIR_NAMES) {
    const hasLayout = yield* findFirstFile(cwd, [
      `${base}app/${dirName}/layout.${ext}x`,
      `${base}app/${dirName}/layout.${ext}`,
    ]);
    if (hasLayout) return dirName;
  }

  return null;
});

/**
 * Enrich a ProjectContext with Next.js-specific fields:
 * variant, layoutPath, middlewareBasename, i18nLocaleDir.
 */
export const enrichNextjsContext = Effect.fn("nextjs.enrichContext")(function* (
  ctx: ProjectContext,
) {
  const ext = scriptExt(ctx);

  const [srcAppDir, srcPagesDir, rootAppDir, rootPagesDir] = yield* Effect.all(
    [
      dirExists(join(ctx.cwd, "src/app")),
      dirExists(join(ctx.cwd, "src/pages")),
      dirExists(join(ctx.cwd, "app")),
      dirExists(join(ctx.cwd, "pages")),
    ],
    { concurrency: "unbounded" },
  );

  ctx.variant = detectNextjsVariant({
    srcDir: ctx.srcDir,
    srcAppDir,
    srcPagesDir,
    rootAppDir,
    rootPagesDir,
  });

  const [layoutPath, middlewareBasename, i18nLocaleDir] = yield* Effect.all(
    [
      detectLayoutPath(ctx.cwd, ctx.variant, ctx.srcDir, ext),
      detectMiddlewareBasename(ctx.cwd, ctx.srcDir, ext, ctx.deps[ctx.framework.dep]),
      ctx.variant === "app-router"
        ? detectI18nLocaleDir(ctx.cwd, ctx.srcDir, ext)
        : Effect.succeed(null),
    ],
    { concurrency: "unbounded" },
  );

  ctx.layoutPath = layoutPath;
  ctx.middlewareBasename = middlewareBasename;
  if (i18nLocaleDir) ctx.i18nLocaleDir = i18nLocaleDir;
});
