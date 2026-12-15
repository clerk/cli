import { maskCommentsAndStrings } from "./source-scan.js";
import { scaffoldServerFramework, type ServerFrameworkConfig } from "./node-server.js";
import type { FrameworkScaffold } from "./types.js";

const HONO_DOCS_URL = "https://clerk.com/docs/hono/getting-started/quickstart";

const HONO_CONFIG: ServerFrameworkConfig = {
  clerkPackage: "@clerk/hono",
  clerkImport: "clerkMiddleware",
  // Matches `new Hono()` and `new Hono<{ Bindings: Bindings }>()`.
  creationPattern:
    /(?:const|let|var)\s+(\w+)(?:\s*:\s*[\w$.]+(?:<[^>]*>)?)?\s*=\s*new\s+Hono(?:\s*<[^>]*>)?\s*\(/,
  frameworkPackage: "hono",
  preferAppCreationFile: true,
  skipChainedCreation: true,
  attachStatement: (appVar) => `${appVar}.use("*", clerkMiddleware());`,
  commonJsAttachStatement: (appVar) =>
    `${appVar}.use("*", require("@clerk/hono").clerkMiddleware());`,
  description: "Add clerkMiddleware() to Hono app",
  docsUrl: HONO_DOCS_URL,
  manualWiring:
    "Add `app.use('*', clerkMiddleware())` from @clerk/hono after creating your Hono app and before registering routes.",
  isAlreadyConfigured: (content) => {
    const masked = maskCommentsAndStrings(content);
    const inlineRegistration =
      /\b\w+\.use\s*\(\s*["'][^"']*["']\s*,\s*require\s*\(\s*(["'])@clerk\/hono\1\s*\)\.clerkMiddleware\s*\(/g;
    return (
      content.includes("@clerk/hono") &&
      (/\b\w+\.use\s*\([^)]*\bclerkMiddleware\s*\(/.test(masked) ||
        [...content.matchAll(inlineRegistration)].some(
          (match) => masked[match.index] === content[match.index],
        ))
    );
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
