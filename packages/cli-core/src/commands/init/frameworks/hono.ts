import { findMatchingDelimiter, maskCommentsAndStrings } from "./source-scan.js";
import { scaffoldServerFramework, type ServerFrameworkConfig } from "./node-server.js";
import type { FrameworkScaffold } from "./types.js";

const HONO_DOCS_URL = "https://clerk.com/docs/hono/getting-started/quickstart";

const HONO_CONFIG: ServerFrameworkConfig = {
  clerkPackage: "@clerk/hono",
  clerkImport: "clerkMiddleware",
  // Matches `new Hono()` and `new Hono<{ Bindings: Bindings }>()`.
  creationPattern:
    /(?:const|let|var)\s+(\w+)(?:\s*:\s*[\w$.]+(?:<[^>]*>)?)?\s*=\s*new\s+Hono(?:\s*<[^>]*>)?\s*\(/,
  appInstancePattern: /\bnew\s+\w*Hono\b/,
  frameworkPackage: "hono",
  preferAppCreationFile: true,
  skipChainedCreation: true,
  allowBasePathChain: true,
  attachStatement: (appVar) => `${appVar}.use("*", clerkMiddleware());`,
  commonJsAttachStatement: (appVar) =>
    `${appVar}.use("*", require("@clerk/hono").clerkMiddleware());`,
  description: "Add clerkMiddleware() to Hono app",
  docsUrl: HONO_DOCS_URL,
  manualWiring:
    "Check whether Clerk middleware is registered before your routes; add `app.use('*', clerkMiddleware())` from @clerk/hono only if it is missing.",
  isAlreadyConfigured: (content) => {
    const masked = maskCommentsAndStrings(content);
    const useArgs: string[] = [];
    for (const match of masked.matchAll(/\.use\s*\(/g)) {
      const open = match.index + match[0].length - 1;
      const end = findMatchingDelimiter(masked, open, "(", ")");
      if (end) useArgs.push(masked.slice(open + 1, end - 1));
    }
    const hasClerkMiddleware =
      /import\s*\{[^}]*\bclerkMiddleware\b[^}]*\}\s*from\s*["']@clerk\/hono["']/.test(content) ||
      /require\s*\(\s*["']@clerk\/hono["']\s*\)\.clerkMiddleware/.test(content) ||
      /\{[^}]*\bclerkMiddleware\b[^}]*\}\s*=\s*require\s*\(\s*["']@clerk\/hono["']\s*\)/.test(
        content,
      );
    if (hasClerkMiddleware && useArgs.some((args) => /\bclerkMiddleware\s*\(/.test(args)))
      return true;
    // `clerkMiddleware()` may be registered through a variable or an alias.
    const mayRegisterClerk = /\bclerkMiddleware\s*(?:\(|:|as\b)/.test(masked);
    return mayRegisterClerk || useArgs.some((args) => /auth|clerk/i.test(args)) ? "manual" : false;
  },
  postInstructions: (ctx, wired) => [
    ...(wired ? [] : [`${HONO_CONFIG.manualWiring} See: ${HONO_DOCS_URL}`]),
    `Set ${ctx.framework.envVar} and CLERK_SECRET_KEY in ${ctx.envFile} (pulled via \`clerk env pull\`). Bun loads the file automatically.`,
    `On Node.js, load the file in your \`dev\` script, e.g. \`tsx watch --env-file=${ctx.envFile} src/index.ts\`. Without it, every request returns a 500.`,
    "On Cloudflare Workers, Wrangler loads the file when there's no `.dev.vars`. If your project has a `cloudflare.config.ts`, also declare both keys in its `env` with `bindings.secret()`. Add both keys as Worker secrets before you deploy.",
    `Protect routes with \`getAuth(c)\` and access the Backend API client through \`c.get('clerk')\`: ${HONO_DOCS_URL}`,
  ],
};

export const hono: FrameworkScaffold = {
  name: "Hono",
  dep: "hono",
  matches: (ctx) => ctx.framework.dep === "hono",
  scaffold: async (ctx) => scaffoldServerFramework(ctx, HONO_CONFIG),
};
