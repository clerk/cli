import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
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
const enrich = (overrides: Partial<ProjectContext>, files: Record<string, string>) => {
  const ctx = makeCtx(overrides);
  return planInProject(enrichNextjsContext(ctx), files).pipe(Effect.as(ctx));
};

const LAYOUT = "<html><body>{children}</body></html>";

it.effect("an app/ layout is an App Router project with that layout", () =>
  Effect.gen(function* () {
    const ctx = yield* enrich({}, { "app/layout.tsx": LAYOUT });

    expect(ctx.variant).toBe("app-router");
    expect(ctx.layoutPath).toBe("app/layout.tsx");
    expect(ctx.middlewareBasename).toBe("middleware");
    expect(ctx.i18nLocaleDir).toBeUndefined();
  }),
);

it.effect("a pages/ _app is a Pages Router project with that _app", () =>
  Effect.gen(function* () {
    const ctx = yield* enrich(
      { deps: { next: "12.0.0" } },
      { "pages/_app.tsx": "export default function App() {}" },
    );

    expect(ctx.variant).toBe("pages-router");
    expect(ctx.layoutPath).toBe("pages/_app.tsx");
  }),
);

it.effect("defaults to app-router when neither app/ nor pages/ exists", () =>
  Effect.gen(function* () {
    const ctx = yield* enrich({}, {});

    expect(ctx.variant).toBe("app-router");
    expect(ctx.layoutPath).toBeNull();
  }),
);

it.effect("finds the layout under src/ when the project uses it", () =>
  Effect.gen(function* () {
    const ctx = yield* enrich({ srcDir: true }, { "src/app/layout.tsx": LAYOUT });

    expect(ctx.variant).toBe("app-router");
    expect(ctx.layoutPath).toBe("src/app/layout.tsx");
  }),
);

it.effect("finds a .jsx layout in a JavaScript project", () =>
  Effect.gen(function* () {
    const ctx = yield* enrich({ typescript: false }, { "app/layout.jsx": LAYOUT });

    expect(ctx.layoutPath).toBe("app/layout.jsx");
  }),
);

it.effect.each([
  ["16.0.0", "proxy"],
  ["15.1.0", "middleware"],
  ["^14.2.0", "middleware"],
  ["^16.0.0", "proxy"],
] as [string, "proxy" | "middleware"][])("Next.js %s uses %s.ts", ([version, basename]) =>
  Effect.gen(function* () {
    const ctx = yield* enrich({ deps: { next: version } }, { "app/page.tsx": "" });

    expect(ctx.middlewareBasename).toBe(basename);
  }),
);

it.effect.each([
  ["15.0.0", "proxy"],
  ["16.0.0", "middleware"],
] as [string, "proxy" | "middleware"][])(
  "an existing file wins over Next.js %s's convention (%s.ts)",
  ([version, basename]) =>
    Effect.gen(function* () {
      const ctx = yield* enrich(
        { deps: { next: version } },
        { "app/page.tsx": "", [`${basename}.ts`]: "export default function() {}" },
      );

      expect(ctx.middlewareBasename).toBe(basename);
    }),
);

it.effect.each(["[locale]", "[lang]"])("detects the %s directory for i18n", (dirName) =>
  Effect.gen(function* () {
    const ctx = yield* enrich(
      {},
      { "app/layout.tsx": LAYOUT, [`app/${dirName}/layout.tsx`]: "<NextIntlClientProvider>" },
    );

    expect(ctx.variant).toBe("app-router");
    expect(ctx.i18nLocaleDir).toBe(dirName);
  }),
);

it.effect("detects the i18n locale dir under src/", () =>
  Effect.gen(function* () {
    const ctx = yield* enrich(
      { srcDir: true },
      {
        "src/app/layout.tsx": LAYOUT,
        "src/app/[locale]/layout.tsx": "<NextIntlClientProvider>",
      },
    );

    expect(ctx.i18nLocaleDir).toBe("[locale]");
  }),
);

it.effect("a [locale] directory without a layout isn't an i18n root", () =>
  Effect.gen(function* () {
    // No layout inside [locale] — could be a non-i18n dynamic route
    const ctx = yield* enrich({}, { "app/layout.tsx": LAYOUT, "app/[locale]/page.tsx": "" });

    expect(ctx.i18nLocaleDir).toBeUndefined();
  }),
);

it.effect("does not set i18nLocaleDir for Pages Router", () =>
  Effect.gen(function* () {
    const ctx = yield* enrich({}, { "pages/_app.tsx": "export default function App() {}" });

    expect(ctx.variant).toBe("pages-router");
    expect(ctx.i18nLocaleDir).toBeUndefined();
  }),
);
