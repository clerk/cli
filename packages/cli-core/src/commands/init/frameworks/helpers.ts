/**
 * The scaffolder helpers that read the project through the platform
 * FileSystem: file and directory checks, candidate lookups, project file
 * reads, and the shared env, config, auth-page, and Next.js middleware
 * planning. The pure helpers and text transformations live in `templates.ts`
 * and `transformations.ts`.
 */

import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { mergeEnvVars, parseEnvFile, serializeEnvFile } from "../../../lib/dotenv.js";
import { asProjectFileError, type ProjectFileError } from "../../../lib/errors.js";
import { isPathType } from "../../../lib/project-files.js";
import {
  type AuthFileSpec,
  type AuthKind,
  type AuthSurface,
  authComponentName,
  composeWithExistingMiddleware,
  composeWithI18nMiddleware,
  detectI18nMiddlewareImport,
  detectI18nMiddlewareLib,
  hasClerkImport,
  hasMiddlewareConfigExport,
  type I18nMiddlewareLib,
  nextjsI18nMiddlewareContent,
  nextjsMiddlewareContent,
  resolveNextjsMiddlewareBasename,
  scriptExt,
  srcPrefix,
} from "./templates.js";
import type { FileAction, ProjectContext } from "./types.js";

const isType = (path: string, type: FileSystem.File.Type) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => isPathType(fs, path, type));

/** Whether `path` is a file; a directory or a path that can't be checked is not. */
export const fileExists = (path: string) => isType(path, "File");

/** Whether `path` is a directory. */
export const dirExists = (path: string) => isType(path, "Directory");

/** Find the first existing file from a list of candidates relative to cwd. */
export const findFirstFile = Effect.fn("scaffold.findFirstFile")(function* (
  cwd: string,
  candidates: string[],
) {
  for (const candidate of candidates) {
    if (yield* fileExists(join(cwd, candidate))) return candidate;
  }
  return null;
});

/**
 * The first entry of `dir` (relative to cwd) that `matcher` maps to a value,
 * `null` when there is none or the directory can't be read.
 */
export const findFirstDirMatch = <T>(
  cwd: string,
  dir: string,
  matcher: (entry: string) => T | null,
) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readDirectory(join(cwd, dir))).pipe(
    Effect.map((entries) => {
      for (const entry of entries) {
        const match = matcher(entry);
        if (match !== null) return match;
      }
      return null;
    }),
    Effect.orElseSucceed(() => null),
  );

/**
 * The contents of `path` (relative to cwd). A failed read fails with the
 * system error, as the global handler reports it.
 */
export const readProjectFile = (cwd: string, path: string) => {
  const fullPath = join(cwd, path);
  return Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(fullPath)).pipe(
    asProjectFileError(fullPath),
  );
};

/**
 * Create a scaffold action that merges env vars into the project's env file.
 * Skips if all vars are already present.
 */
export const scaffoldEnvVars = Effect.fn("scaffold.scaffoldEnvVars")(function* (
  ctx: ProjectContext,
  vars: Record<string, string>,
) {
  const existing = (yield* fileExists(join(ctx.cwd, ctx.envFile)))
    ? yield* readProjectFile(ctx.cwd, ctx.envFile)
    : "";

  const lines = parseEnvFile(existing);

  const allPresent = Object.keys(vars).every((key) =>
    lines.some((l) => l.type === "entry" && l.key === key),
  );
  if (allPresent) {
    return {
      type: "skip",
      path: ctx.envFile,
      skipReason: "Sign-in/sign-up route vars already set",
    } satisfies FileAction;
  }

  const merged = mergeEnvVars(lines, vars);
  return {
    path: ctx.envFile,
    type: "modify",
    content: serializeEnvFile(merged),
    description: "Add sign-in/sign-up route env vars",
  } satisfies FileAction;
});

/**
 * Generic helper for scaffolding a framework config file.
 * Handles the common find → check → modify → return pattern used by Astro, Nuxt, and React Router.
 * The generic preserves the return type: when missingAction is a FileAction, the return is FileAction;
 * when missingAction is null, the return is FileAction | null.
 */
export const scaffoldConfigFile = Effect.fn("scaffold.scaffoldConfigFile")(function* <
  TMissing extends FileAction | null,
>(
  cwd: string,
  options: {
    candidates: string[];
    existsCheck: string;
    modify: (content: string) => string;
    description: string;
    existingSkipReason: string;
    missingAction: TMissing;
  },
): Effect.fn.Return<FileAction | TMissing, ProjectFileError, FileSystem.FileSystem> {
  const configPath = yield* findFirstFile(cwd, options.candidates);
  if (!configPath) return options.missingAction;

  const content = yield* readProjectFile(cwd, configPath);
  if (content.includes(options.existsCheck)) {
    return { type: "skip", path: configPath, skipReason: options.existingSkipReason };
  }

  return {
    path: configPath,
    type: "modify",
    content: options.modify(content),
    description: options.description,
  };
});

/** Look up an existing auth file that serves the same route at a different path. */
type FindExistingAuthFile = (
  kind: AuthKind,
) => Effect.Effect<string | null, never, FileSystem.FileSystem>;

/**
 * Generic helper for scaffolding an auth page (sign-in or sign-up).
 * Handles the common create-or-skip pattern used by every framework scaffolder.
 * `findExisting` lets a framework skip when the route already exists elsewhere.
 */
export const scaffoldAuthFile = Effect.fn("scaffold.scaffoldAuthFile")(function* (
  cwd: string,
  path: string,
  content: string,
  kind: AuthKind,
  surface: AuthSurface,
  findExisting?: FindExistingAuthFile,
) {
  const label = `${kind} ${surface}`;
  const capitalizedLabel = `${label[0]!.toUpperCase()}${label.slice(1)}`;

  if (yield* fileExists(join(cwd, path))) {
    return {
      type: "skip",
      path,
      skipReason: `${capitalizedLabel} already exists`,
    } satisfies FileAction;
  }

  const existingPath = findExisting ? yield* findExisting(kind) : null;
  if (existingPath) {
    return {
      type: "skip",
      path,
      skipReason: `${capitalizedLabel} already exists at ${existingPath}`,
    } satisfies FileAction;
  }

  const component = authComponentName(kind);
  return {
    path,
    type: "create",
    content,
    description: `Create ${label} with <${component} /> component`,
  } satisfies FileAction;
});

export const scaffoldAuthFiles = (
  cwd: string,
  specs: readonly AuthFileSpec[],
  options: { findExisting?: FindExistingAuthFile } = {},
) =>
  Effect.forEach(
    specs,
    (spec) =>
      scaffoldAuthFile(cwd, spec.path, spec.content, spec.kind, spec.surface, options.findExisting),
    { concurrency: "unbounded" },
  );

/**
 * Find a next-intl routing config file for importing in composed middleware.
 * Returns an import statement like `import { routing } from "./i18n/routing"` or null.
 */
const findI18nRoutingImport = Effect.fn("scaffold.findI18nRoutingImport")(function* (
  cwd: string,
  srcDir: boolean,
  lib: I18nMiddlewareLib,
) {
  if (lib.dep !== "next-intl") return null;

  const base = srcPrefix({ srcDir });
  const hasRoutingFile = yield* findFirstFile(cwd, [
    `${base}i18n/routing.ts`,
    `${base}i18n/routing.js`,
  ]);

  if (!hasRoutingFile) return null;

  // Middleware and routing are co-located under the same base (root or src/),
  // so the relative import path is always the same regardless of srcDir.
  return `import { routing } from "./i18n/routing";`;
});

/**
 * Scaffold Next.js middleware — shared between App Router and Pages Router.
 * Checks for existing middleware and returns skip/create/compose action accordingly.
 * When existing non-Clerk middleware is found, it composes rather than overwriting.
 * When an i18n library is detected, generates composed Clerk + i18n middleware.
 */
export const scaffoldNextjsMiddleware = Effect.fn("scaffold.scaffoldNextjsMiddleware")(
  function* (ctx: {
    cwd: string;
    srcDir: boolean;
    typescript: boolean;
    deps?: Record<string, string>;
    middlewareBasename?: "proxy" | "middleware";
  }) {
    const base = srcPrefix(ctx);
    const ext = scriptExt(ctx);
    const basename = ctx.middlewareBasename ?? resolveNextjsMiddlewareBasename(ctx.deps?.["next"]);
    const path = `${base}${basename}.${ext}`;

    if (!(yield* fileExists(join(ctx.cwd, path)))) {
      // Check for i18n library — generate composed middleware if detected
      const i18nLib = detectI18nMiddlewareLib(ctx.deps ?? {});
      if (i18nLib) {
        const routingImport = yield* findI18nRoutingImport(ctx.cwd, ctx.srcDir, i18nLib);
        return {
          path,
          type: "create",
          content: nextjsI18nMiddlewareContent(i18nLib, routingImport),
          description: `Create Clerk middleware composed with ${i18nLib.dep}`,
        } satisfies FileAction;
      }

      return {
        path,
        type: "create",
        content: nextjsMiddlewareContent(),
        description: "Create Clerk middleware",
      } satisfies FileAction;
    }

    const content = yield* readProjectFile(ctx.cwd, path);

    if (hasClerkImport(content)) {
      return {
        type: "skip",
        path,
        skipReason: "Already has Clerk middleware",
      } satisfies FileAction;
    }

    // Try i18n-specific composition first (handles expression exports like `export default createMiddleware(...)`)
    const i18nComposed = composeWithI18nMiddleware(content);
    if (i18nComposed) {
      return {
        path,
        type: "modify",
        content: i18nComposed,
        description: "Add clerkMiddleware composing with existing i18n middleware",
      } satisfies FileAction;
    }

    // For i18n middleware with function exports (user already composed their own middleware),
    // strip the config export first — Clerk's matcher replaces it — then use the general composer.
    const isI18nMiddleware = detectI18nMiddlewareImport(content) !== null;
    const contentForComposition =
      isI18nMiddleware && hasMiddlewareConfigExport(content)
        ? content.replace(/\n*export\s+const\s+config\s*=[\s\S]*$/, "")
        : content;

    // Fall through to general-purpose composition
    const composedContent = composeWithExistingMiddleware(contentForComposition);
    if (!composedContent) {
      return {
        type: "skip",
        path,
        skipReason: "Existing middleware uses an unsupported shape for automatic Clerk composition",
      } satisfies FileAction;
    }

    return {
      path,
      type: "modify",
      content: composedContent,
      description: isI18nMiddleware
        ? "Add clerkMiddleware wrapping existing i18n middleware"
        : "Add clerkMiddleware to existing middleware",
    } satisfies FileAction;
  },
);
