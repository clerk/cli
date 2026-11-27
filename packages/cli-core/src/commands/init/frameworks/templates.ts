/**
 * Pure helpers shared by the framework scaffolders and their tests: version
 * parsing, path and extension choices, auth page and middleware content, and
 * the sign-in/sign-up env vars. Re-exports the text transformations from
 * `transformations.ts`. Helpers that read the project live in `helpers.ts`.
 */
import type { ProjectContext } from "./types.js";
import { indentBlock } from "./transformations.js";

// Re-export text transformations so existing imports from templates.ts keep working.
export {
  hasClerkImport,
  indentBlock,
  safeAddImport,
  printModule,
  insertAfterLastImport,
  addSuspenseImport,
  wrapBodyWithProvider,
  injectHeaderInProvider,
  addBootstrapHeader,
  headerHtmlBlock,
} from "./transformations.js";

export type AuthKind = "sign-in" | "sign-up";
export type AuthSurface = "page" | "route";
const AUTH_KINDS = ["sign-in", "sign-up"] as const satisfies readonly AuthKind[];

/** Clerk SDK packages that export JSX auth components (SignIn, SignUp). */
type JsxClerkPackage = "@clerk/nextjs" | "@clerk/react-router";
export type AuthFileSpec = {
  path: string;
  content: string;
  kind: AuthKind;
  surface: AuthSurface;
};
type AuthWrapperMarkup = {
  tailwind: string;
  plain: string;
};

const HTML_AUTH_WRAPPER: AuthWrapperMarkup = {
  tailwind: `<div class="flex min-h-screen items-center justify-center">`,
  plain: `<div style="display:flex;min-height:100vh;align-items:center;justify-content:center">`,
};

const JSX_AUTH_WRAPPER: AuthWrapperMarkup = {
  tailwind: `<div className="flex min-h-screen items-center justify-center">`,
  plain: `<div style={{ display: "flex", minHeight: "100vh", alignItems: "center", justifyContent: "center" }}>`,
};

/**
 * Parse the major version from a semver-like string.
 * Handles: "15.0.0", "^15.0.0", "~15.0.0", ">=15", etc.
 * Returns null for non-numeric versions like "latest", "canary", "*".
 */
export function parseMajorVersion(version: string): number | null {
  const match = version.match(/(\d+)/);
  return match ? parseInt(match[1]!, 10) : null;
}

export function srcPrefix(ctx: Pick<ProjectContext, "srcDir">): string {
  return ctx.srcDir ? "src/" : "";
}

export function scriptExt(ctx: Pick<ProjectContext, "typescript">): "ts" | "js" {
  return ctx.typescript ? "ts" : "js";
}

export function jsxExt(ctx: Pick<ProjectContext, "typescript">): "tsx" | "jsx" {
  return ctx.typescript ? "tsx" : "jsx";
}

export function hasTailwindStyles(ctx: Pick<ProjectContext, "deps">): boolean {
  return Boolean(ctx.deps["tailwindcss"]);
}

function authWrapper(markup: AuthWrapperMarkup, tailwind: boolean): string {
  if (tailwind) return markup.tailwind;
  return markup.plain;
}

function renderCenteredAuthComponent(
  element: string,
  markup: AuthWrapperMarkup,
  tailwind: boolean,
): string {
  const wrapper = authWrapper(markup, tailwind);
  return `${wrapper}
${indentBlock(element, "  ")}
</div>`;
}

export function htmlAuthComponentMarkup(component: string, tailwind: boolean): string {
  return renderCenteredAuthComponent(`<${component} />`, HTML_AUTH_WRAPPER, tailwind);
}

export function jsxAuthComponentMarkup(
  component: string,
  tailwind: boolean,
  suspense = false,
): string {
  const element = suspense
    ? `<Suspense>
  <${component} />
</Suspense>`
    : `<${component} />`;
  return renderCenteredAuthComponent(element, JSX_AUTH_WRAPPER, tailwind);
}

function buildAuthFileSpec(
  kind: AuthKind,
  options: {
    path: (kind: AuthKind) => string;
    content: (kind: AuthKind) => string;
    surface: AuthSurface;
  },
): AuthFileSpec {
  return {
    path: options.path(kind),
    content: options.content(kind),
    kind,
    surface: options.surface,
  };
}

export function authFileSpecs(options: {
  path: (kind: AuthKind) => string;
  content: (kind: AuthKind) => string;
  surface: AuthSurface;
}): readonly AuthFileSpec[] {
  return AUTH_KINDS.map((kind) => buildAuthFileSpec(kind, options));
}

/** Resolve the middleware basename from a Next.js version string. >=16 uses proxy, <=15 uses middleware. */
export function resolveNextjsMiddlewareBasename(
  nextVersion: string | undefined,
): "proxy" | "middleware" {
  if (!nextVersion) return "proxy";
  const major = parseMajorVersion(nextVersion);
  if (major === null) return "proxy";
  return major >= 16 ? "proxy" : "middleware";
}

// ─── i18n Middleware Library Detection ────────────────────────────

/**
 * Known Next.js i18n libraries that use middleware.
 * Listed in priority order — the first match in deps wins.
 *
 * Libraries from https://nextjs.org/docs/app/guides/internationalization:
 * next-intl, next-international, next-i18n-router, paraglide-next, next-intlayer
 */
export type I18nMiddlewareLib = {
  dep: string;
  importFrom: string;
  varName: string;
};

const I18N_MIDDLEWARE_LIBS: readonly I18nMiddlewareLib[] = [
  { dep: "next-intl", importFrom: "next-intl/middleware", varName: "intlMiddleware" },
  {
    dep: "next-international",
    importFrom: "next-international/middleware",
    varName: "i18nMiddleware",
  },
  { dep: "next-i18n-router", importFrom: "next-i18n-router", varName: "i18nMiddleware" },
  {
    dep: "@inlang/paraglide-next",
    importFrom: "@inlang/paraglide-next",
    varName: "paraglideMiddleware",
  },
  { dep: "next-intlayer", importFrom: "next-intlayer/middleware", varName: "intlayerMiddleware" },
];

/** Detect which i18n middleware library is used based on project dependencies. */
export function detectI18nMiddlewareLib(deps: Record<string, string>): I18nMiddlewareLib | null {
  return I18N_MIDDLEWARE_LIBS.find((lib) => deps[lib.dep]) ?? null;
}

/** Check if middleware content imports from a known i18n middleware package. */
export function detectI18nMiddlewareImport(content: string): I18nMiddlewareLib | null {
  return I18N_MIDDLEWARE_LIBS.find((lib) => content.includes(lib.importFrom)) ?? null;
}

// ─── Middleware Content Generation ────────────────────────────────

/**
 * Next.js clerkMiddleware — bare, without middleware-level route protection.
 * Clerk deprecated createRouteMatcher-based protection in middleware; each
 * server-side resource should call `await auth.protect()` individually.
 * https://clerk.com/docs/guides/development/upgrading/upgrade-guides/migrate-from-create-route-matcher
 */
export function nextjsMiddlewareContent(): string {
  return `import { clerkMiddleware } from "@clerk/nextjs/server";

${nextjsMiddlewareHandler()}

${nextjsMiddlewareConfig()}
`;
}

/**
 * Generate composed Clerk + i18n middleware content.
 * When routingImport is provided (e.g., next-intl routing config found),
 * the middleware is fully configured. Otherwise, a placeholder setup is generated.
 */
export function nextjsI18nMiddlewareContent(
  lib: I18nMiddlewareLib,
  routingImport: string | null,
): string {
  const i18nImport = routingImport
    ? `import createMiddleware from "${lib.importFrom}";\n${routingImport}`
    : `import createMiddleware from "${lib.importFrom}";`;

  const setup = routingImport
    ? `const ${lib.varName} = createMiddleware(routing);`
    : `const ${lib.varName} = createMiddleware({\n  locales: ["en"],\n  defaultLocale: "en",\n});`;

  return `import { clerkMiddleware } from "@clerk/nextjs/server";
${i18nImport}

${setup}

${nextjsMiddlewareHandler(`${lib.varName}(request)`)}

${nextjsMiddlewareConfig()}
`;
}

function nextjsMiddlewareHandler(returnStatement = ""): string {
  if (!returnStatement) {
    return `export default clerkMiddleware();`;
  }

  return `export default clerkMiddleware(async (auth, request) => {
  return ${returnStatement};
});`;
}

function nextjsMiddlewareConfig(): string {
  return `export const config = {
  matcher: [
    "/((?!_next|[^?]*\\\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
  ],
};`;
}

export function authComponentName(kind: AuthKind): "SignIn" | "SignUp" {
  return kind === "sign-in" ? "SignIn" : "SignUp";
}

export const MISSING_PUBLISHABLE_KEY_ERROR = `Missing VITE_CLERK_PUBLISHABLE_KEY. Add your key to .env.local.\\nRun: 1) clerk auth login  2) clerk link  3) clerk env pull — then restart the dev server.`;

/**
 * Generate a JSX auth page component for a Clerk framework SDK that exports SignIn/SignUp.
 * `suspense` wraps the component in React's `<Suspense>`, which Next.js App Router needs
 * when Cache Components is enabled (the component reads the URL during prerendering).
 */
export function jsxAuthPageContent(
  kind: AuthKind,
  clerkPackage: JsxClerkPackage,
  tailwind: boolean,
  options: { suspense?: boolean } = {},
): string {
  const component = authComponentName(kind);
  const pageName = component === "SignIn" ? "SignInPage" : "SignUpPage";
  const suspense = options.suspense ?? false;
  const content = indentBlock(jsxAuthComponentMarkup(component, tailwind, suspense), "    ");
  const reactImport = suspense ? `\nimport { Suspense } from "react";` : "";

  return `import { ${component} } from "${clerkPackage}";${reactImport}

export default function ${pageName}() {
  return (
${content}
  );
}
`;
}

/**
 * Compose Clerk middleware with existing non-Clerk middleware.
 * Renames the existing default export and wraps it inside clerkMiddleware.
 */
function renameDefaultMiddlewareExport(existing: string): string | null {
  const functionExportPattern = /export\s+default\s+(?:async\s+)?function(?:\s+\w+)?/;
  if (functionExportPattern.test(existing)) {
    return existing.replace(functionExportPattern, "async function middleware");
  }

  const arrowExportPattern = /export\s+default\s+(?:async\s+)?(\([^)]*\)\s*=>)/;
  if (arrowExportPattern.test(existing)) {
    return existing.replace(arrowExportPattern, "const middleware = async $1");
  }

  // Expression: export default someIdentifier or export default someCall(...)
  // Catches patterns like `export default wrapped` or `export default createMiddleware(routing)`
  if (/export\s+default\s+/.test(existing)) {
    // If already exporting a variable named `middleware`, just strip the export line
    if (/export\s+default\s+middleware\s*[;\n]/.test(existing)) {
      return existing.replace(/export\s+default\s+middleware\s*;?\s*\n?/, "");
    }
    return existing.replace(/export\s+default\s+/, "const middleware = ");
  }

  return null;
}

export function hasMiddlewareConfigExport(existing: string): boolean {
  return /export\s+const\s+config\s*=/.test(existing);
}

export function composeWithExistingMiddleware(existing: string): string | null {
  const clerkImport = `import { clerkMiddleware } from "@clerk/nextjs/server";\n`;
  const preamble = clerkImport + "\n";

  if (hasMiddlewareConfigExport(existing)) {
    return null;
  }

  if (!/export\s+default\s+/.test(existing)) {
    return `${preamble}${existing}\n${nextjsMiddlewareHandler()}\n\n${nextjsMiddlewareConfig()}\n`;
  }

  const content = renameDefaultMiddlewareExport(existing);
  if (!content) return null;

  return (
    preamble +
    content +
    `\n${nextjsMiddlewareHandler("middleware(request)")}\n\n${nextjsMiddlewareConfig()}\n`
  );
}

/**
 * Compose Clerk middleware with an existing i18n middleware.
 *
 * Only handles the common i18n pattern `export default createMiddleware(...)` —
 * a bare expression export. Function declarations and arrow functions are left
 * to the general-purpose composer (via `composeWithExistingMiddleware`) because
 * they typically represent user-customized middleware that already calls the
 * i18n middleware internally.
 *
 * Also strips the existing `export const config` since Clerk's matcher replaces it.
 */
export function composeWithI18nMiddleware(existing: string): string | null {
  const lib = detectI18nMiddlewareImport(existing);
  if (!lib) return null;

  // Only handle expression exports (e.g., `export default createMiddleware(routing)`).
  // Function declarations / arrow functions are handled by the general-purpose composer.
  if (/export\s+default\s+(?:async\s+)?function/.test(existing)) return null;
  if (/export\s+default\s+(?:async\s+)?\(/.test(existing)) return null;

  // Bail if the varName is already used (would create a duplicate declaration)
  if (existing.includes(`const ${lib.varName}`)) return null;

  const clerkImport = `import { clerkMiddleware } from "@clerk/nextjs/server";\n`;

  // Strip existing config export (Clerk's matcher replaces it)
  let content = existing.replace(/\n*export\s+const\s+config\s*=[\s\S]*$/, "");

  // Rename `export default <expression>` to `const <varName> = <expression>`
  content = content.replace(/export\s+default\s+/, `const ${lib.varName} = `);

  // Verify the rename succeeded — if export default is still present, bail
  if (/export\s+default\s+/.test(content)) return null;

  return (
    clerkImport +
    content +
    `\n\n${nextjsMiddlewareHandler(`${lib.varName}(request)`)}\n\n${nextjsMiddlewareConfig()}\n`
  );
}

/** Sign-in/sign-up route env vars per framework prefix. */
export const SIGN_ROUTE_ENV_VARS = {
  nextjs: {
    NEXT_PUBLIC_CLERK_SIGN_IN_URL: "/sign-in",
    NEXT_PUBLIC_CLERK_SIGN_UP_URL: "/sign-up",
    NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL: "/",
    NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL: "/",
  },
  vite: {
    VITE_CLERK_SIGN_IN_URL: "/sign-in",
    VITE_CLERK_SIGN_UP_URL: "/sign-up",
    VITE_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL: "/",
    VITE_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL: "/",
  },
  astro: {
    PUBLIC_CLERK_SIGN_IN_URL: "/sign-in",
    PUBLIC_CLERK_SIGN_UP_URL: "/sign-up",
  },
  nuxt: {
    NUXT_PUBLIC_CLERK_SIGN_IN_URL: "/sign-in",
    NUXT_PUBLIC_CLERK_SIGN_UP_URL: "/sign-up",
  },
} as const;
