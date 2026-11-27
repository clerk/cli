import { Effect } from "effect";
import {
  addBootstrapHeader,
  hasTailwindStyles,
  jsxExt,
  safeAddImport,
  scriptExt,
  srcPrefix,
} from "./templates.js";
import { findFirstFile, readProjectFile } from "./helpers.js";
import type { FrameworkScaffold, FileAction, ProjectContext, ScaffoldPlan } from "./types.js";

function findEntryFile(ctx: ProjectContext) {
  const base = srcPrefix(ctx);
  const jsx = jsxExt(ctx);
  const ext = scriptExt(ctx);
  return findFirstFile(ctx.cwd, [`${base}main.${jsx}`, `${base}main.${ext}`]);
}

function wrapWithClerkProvider(content: string): string {
  if (content.includes("<StrictMode>")) {
    let result = content.replace(
      /(<StrictMode>)(\s*)/,
      '$1$2<ClerkProvider afterSignOutUrl="/">\n',
    );
    return result.replace(/(\s*)(<\/StrictMode>)/, "\n</ClerkProvider>$1$2");
  }

  if (content.includes("<App")) {
    return content.replace(
      /(<App\s*\/>)/,
      '<ClerkProvider afterSignOutUrl="/">\n      $1\n    </ClerkProvider>',
    );
  }

  return content;
}

const scaffoldEntry = Effect.fn("react.scaffoldEntry")(function* (ctx: ProjectContext) {
  const entryPath = yield* findEntryFile(ctx);
  if (!entryPath) return null;

  const content = yield* readProjectFile(ctx.cwd, entryPath);

  if (content.includes("ClerkProvider")) {
    return {
      type: "skip",
      path: entryPath,
      skipReason: "Already has ClerkProvider",
    } satisfies FileAction;
  }

  const imported = safeAddImport(content, "@clerk/react", "ClerkProvider");
  let newContent = wrapWithClerkProvider(imported);

  if (ctx.isBootstrap) {
    newContent = addBootstrapHeader(newContent, "@clerk/react", hasTailwindStyles(ctx));
  }

  const description = ctx.isBootstrap
    ? "Add ClerkProvider, wrap app root, and add auth header"
    : "Add ClerkProvider import and wrap app root";

  return { path: entryPath, type: "modify", content: newContent, description } satisfies FileAction;
});

export const reactVite: FrameworkScaffold = {
  name: "React (Vite)",
  dep: "react",
  minMajorVersion: 18,

  matches: (ctx) => ctx.framework.dep === "react",

  scaffold: Effect.fn("react.scaffold")(function* (ctx: ProjectContext) {
    const actions: FileAction[] = [];
    const postInstructions: string[] = [];

    const entryAction = yield* scaffoldEntry(ctx);
    if (entryAction) {
      actions.push(entryAction);
    } else {
      postInstructions.push(
        `Wrap your app root with <ClerkProvider> from @clerk/react in your entry file (e.g., main.tsx). See: https://clerk.com/docs/react/getting-started/quickstart`,
      );
    }

    postInstructions.push(
      `Ensure ${ctx.framework.envVar} is set in your ${ctx.envFile} (pulled via \`clerk env pull\`)`,
    );

    return { actions, postInstructions } satisfies ScaffoldPlan;
  }),
};
