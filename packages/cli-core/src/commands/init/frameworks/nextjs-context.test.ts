import { expect, test } from "bun:test";
import { PROJECT, planInProject } from "../../../test/lib/scaffold-platform.ts";
import { enrichNextjsContext } from "./nextjs-context.ts";
import type { ProjectContext } from "./types.ts";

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
    typescript: true,
    srcDir: false,
    packageManager: "npm",
    existingClerk: false,
    deps: { next: "15.0.0" },
    envFile: ".env.local",
    ...overrides,
  };
}

/** The context for `overrides` once enriched over a project holding `files`. */
async function enrich(overrides: Partial<ProjectContext>, files: Record<string, string>) {
  const ctx = makeCtx(overrides);
  await planInProject(enrichNextjsContext(ctx), files);
  return ctx;
}

const LAYOUT = "<html><body>{children}</body></html>";

test("an app/ layout is an App Router project with that layout", async () => {
  const ctx = await enrich({}, { "app/layout.tsx": LAYOUT });

  expect(ctx.variant).toBe("app-router");
  expect(ctx.layoutPath).toBe("app/layout.tsx");
  expect(ctx.middlewareBasename).toBe("middleware");
  expect(ctx.i18nLocaleDir).toBeUndefined();
});

test("a pages/ _app is a Pages Router project with that _app", async () => {
  const ctx = await enrich(
    { deps: { next: "12.0.0" } },
    { "pages/_app.tsx": "export default function App() {}" },
  );

  expect(ctx.variant).toBe("pages-router");
  expect(ctx.layoutPath).toBe("pages/_app.tsx");
});

test("defaults to app-router when neither app/ nor pages/ exists", async () => {
  const ctx = await enrich({}, {});

  expect(ctx.variant).toBe("app-router");
  expect(ctx.layoutPath).toBeNull();
});

test("finds the layout under src/ when the project uses it", async () => {
  const ctx = await enrich({ srcDir: true }, { "src/app/layout.tsx": LAYOUT });

  expect(ctx.variant).toBe("app-router");
  expect(ctx.layoutPath).toBe("src/app/layout.tsx");
});

test("finds a .jsx layout in a JavaScript project", async () => {
  const ctx = await enrich({ typescript: false }, { "app/layout.jsx": LAYOUT });

  expect(ctx.layoutPath).toBe("app/layout.jsx");
});

test.each([
  ["16.0.0", "proxy"],
  ["15.1.0", "middleware"],
  ["^14.2.0", "middleware"],
  ["^16.0.0", "proxy"],
] as [string, "proxy" | "middleware"][])("Next.js %s uses %s.ts", async (version, basename) => {
  const ctx = await enrich({ deps: { next: version } }, { "app/page.tsx": "" });

  expect(ctx.middlewareBasename).toBe(basename);
});

test.each([
  ["15.0.0", "proxy"],
  ["16.0.0", "middleware"],
] as [string, "proxy" | "middleware"][])(
  "an existing file wins over Next.js %s's convention (%s.ts)",
  async (version, basename) => {
    const ctx = await enrich(
      { deps: { next: version } },
      { "app/page.tsx": "", [`${basename}.ts`]: "export default function() {}" },
    );

    expect(ctx.middlewareBasename).toBe(basename);
  },
);

test.each(["[locale]", "[lang]"])("detects the %s directory for i18n", async (dirName) => {
  const ctx = await enrich(
    {},
    { "app/layout.tsx": LAYOUT, [`app/${dirName}/layout.tsx`]: "<NextIntlClientProvider>" },
  );

  expect(ctx.variant).toBe("app-router");
  expect(ctx.i18nLocaleDir).toBe(dirName);
});

test("detects the i18n locale dir under src/", async () => {
  const ctx = await enrich(
    { srcDir: true },
    {
      "src/app/layout.tsx": LAYOUT,
      "src/app/[locale]/layout.tsx": "<NextIntlClientProvider>",
    },
  );

  expect(ctx.i18nLocaleDir).toBe("[locale]");
});

test("a [locale] directory without a layout isn't an i18n root", async () => {
  // No layout inside [locale] — could be a non-i18n dynamic route
  const ctx = await enrich({}, { "app/layout.tsx": LAYOUT, "app/[locale]/page.tsx": "" });

  expect(ctx.i18nLocaleDir).toBeUndefined();
});

test("does not set i18nLocaleDir for Pages Router", async () => {
  const ctx = await enrich({}, { "pages/_app.tsx": "export default function App() {}" });

  expect(ctx.variant).toBe("pages-router");
  expect(ctx.i18nLocaleDir).toBeUndefined();
});
