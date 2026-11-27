import { join } from "node:path";
import { Effect } from "effect";
import { fileExists } from "./helpers.js";
import { scaffoldServerFramework, type ServerFrameworkConfig } from "./node-server.js";
import type { FrameworkScaffold, FileAction, ProjectContext } from "./types.js";

const EXPRESS_CONFIG: ServerFrameworkConfig = {
  clerkPackage: "@clerk/express",
  clerkImport: "clerkMiddleware",
  // Matches `express()` and the inline-require form `require("express")()`,
  // with an optional type annotation (`const app: Express = express()`).
  creationPattern:
    /(?:const|let|var)\s+(\w+)(?:\s*:\s*[\w$.]+(?:<[^>]*>)?)?\s*=\s*(?:express|require\(\s*["']express["']\s*\))\s*\(\s*\)/,
  frameworkPackage: "express",
  attachStatement: (appVar) => `${appVar}.use(clerkMiddleware());`,
  description: "Add clerkMiddleware() to Express app",
  docsUrl: "https://clerk.com/docs/expressjs/getting-started/quickstart",
  manualWiring: "Add `app.use(clerkMiddleware())` from @clerk/express to your server entry file.",
};

const TYPES_REFERENCE_PATH = "types/globals.d.ts";
const TYPES_REFERENCE_CONTENT = `/// <reference types="@clerk/express/env" />\n`;

/** Register the Express request type augmentation (from the official quickstart). */
const scaffoldTypesReference = Effect.fn("express.scaffoldTypesReference")(function* (
  ctx: ProjectContext,
) {
  if (!ctx.typescript) return null;

  if (yield* fileExists(join(ctx.cwd, TYPES_REFERENCE_PATH))) {
    return {
      type: "skip",
      path: TYPES_REFERENCE_PATH,
      skipReason: "Type reference file already exists",
    } satisfies FileAction;
  }

  return {
    type: "create",
    path: TYPES_REFERENCE_PATH,
    content: TYPES_REFERENCE_CONTENT,
    description: "Add @clerk/express request type augmentation",
  } satisfies FileAction;
});

export const express: FrameworkScaffold = {
  name: "Express",
  dep: "express",

  matches: (ctx) => ctx.framework.dep === "express",

  scaffold: Effect.fn("express.scaffold")(function* (ctx: ProjectContext) {
    const [plan, typesAction] = yield* Effect.all(
      [scaffoldServerFramework(ctx, EXPRESS_CONFIG), scaffoldTypesReference(ctx)],
      { concurrency: "unbounded" },
    );

    if (typesAction) {
      plan.actions.push(typesAction);
      // A tsconfig scoped to `include: ["src"]` never loads the file, and the
      // failure is silent — `req.auth` stops type-checking with a file on disk
      // that looks like it should have fixed it.
      plan.postInstructions.push(
        `Make sure \`${TYPES_REFERENCE_PATH}\` is covered by your tsconfig \`include\` — otherwise the \`req.auth\` type augmentation won't apply`,
      );
    }

    return plan;
  }),
};
